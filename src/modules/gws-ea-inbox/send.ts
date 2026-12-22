/**
 * The exactly-once send of every email in a thread.
 *
 * A pending send holds a Message-ID allocated for it before Gmail is called,
 * on the thread's side of the send ledger (thread-map.ts). A retry of the
 * same send finds that record and asks Gmail whether it already holds the
 * message: under that Message-ID, or under X-Google-Original-Message-ID when
 * Gmail replaced it. It asks before the send is checked and built again, so
 * a check that would refuse it now never reports an email Gmail took as
 * unsent. The record goes only once Gmail is known not to have taken the
 * email, so one still pending may have gone out. Gmail errors back off a few
 * seconds within one attempt; anything longer goes back to the caller's own
 * retries.
 */
import { createHash, randomUUID } from 'node:crypto';

import { log } from '../../log.js';
import { getGwsEaProfile } from '../gws-ea-profile/db.js';
import { GoogleApiError, RECONCILIATION_HEADERS, type GmailApi, type GmailPost } from './gmail-api.js';
import { domainOf, headerValues, messageIdsOf, newMessageId, type Mailbox } from './mime.js';
import type { InboxRuntime } from './runtime.js';
import {
  deleteSends,
  findSend,
  getThread,
  insertPendingSend,
  recordRefusal,
  recordSent,
  type NewSend,
  type SendScope,
} from './thread-map.js';

const SEND_BACKOFF_MS: readonly number[] = [1_000, 3_000];
export const MAX_REFERENCES = 20;
/** Recently sent messages checked when Gmail search cannot find a pre-allocated ID. */
const RECENT_SENT_CHECKED = 10;
const FORWARD_REFUSED = 'Gmail refused this forward. Nothing was sent.';

export interface EmailWords {
  readonly text: string;
  /** The request's id: each request is its own send, whatever its words. */
  readonly request?: string;
}

export function emailWords(content: unknown): EmailWords | undefined {
  if (typeof content !== 'object' || content === null) return undefined;
  const { text, request } = content as { text?: unknown; request?: unknown };
  if (typeof text !== 'string' || (request !== undefined && typeof request !== 'string')) return undefined;
  return request === undefined ? { text } : { text, request };
}

/**
 * Two sends on one side of a thread are the same send when their words match
 * and, for `email_send`, so does the request.
 */
export function sendKey(threadKey: string, words: EmailWords): string {
  const hash = createHash('sha256').update(threadKey).update('\u0000').update(words.text);
  if (words.request !== undefined) hash.update('\u0000').update(words.request);
  return hash.digest('hex');
}

export async function assistantMailbox(runtime: InboxRuntime): Promise<Mailbox> {
  const profile = await getGwsEaProfile();
  return {
    address: await runtime.gmailAddress(),
    ...(profile.assistant_display_name ? { displayName: profile.assistant_display_name } : {}),
  };
}

/** As its Message-ID, or as X-Google-Original-Message-ID when Gmail replaced it. */
export function carriesMessageId(headers: readonly { name: string; value: string }[], rfcMessageId: string): boolean {
  return RECONCILIATION_HEADERS.some((name) =>
    headerValues(headers, name).some((value) => messageIdsOf(value).includes(rfcMessageId)),
  );
}

async function searchSent(
  gmail: GmailApi,
  rfcMessageId: string,
  gmailThreadId: string | null,
): Promise<{ readonly id: string; readonly threadId: string } | undefined> {
  if (gmailThreadId !== null) {
    const inThread = (await gmail.getThread(gmailThreadId)) ?? [];
    const found = inThread.find((message) => carriesMessageId(message.payload?.headers ?? [], rfcMessageId));
    if (found) return { id: found.id, threadId: found.threadId };
  }
  const bare = rfcMessageId.slice(1, -1);
  const candidates = [
    ...(await gmail.listMessages({ q: `rfc822msgid:${bare}`, maxResults: 5 })),
    ...(await gmail.listMessages({ labelIds: ['SENT'], maxResults: RECENT_SENT_CHECKED })),
  ];
  const checked = new Set<string>();
  for (const candidate of candidates) {
    if (checked.has(candidate.id)) continue;
    checked.add(candidate.id);
    const message = await gmail.getMessage(candidate.id, 'metadata');
    if (message && carriesMessageId(message.payload?.headers ?? [], rfcMessageId)) {
      return { id: message.id, threadId: message.threadId };
    }
  }
  return undefined;
}

/** The email may have gone, and nothing proves it did or did not. The send stays pending, which is how a replay finds it. */
export class SendUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super('Whether the email went could not be confirmed', { cause });
    this.name = 'SendUnconfirmedError';
  }
}

const asUnconfirmed = (cause: unknown): SendUnconfirmedError =>
  cause instanceof SendUnconfirmedError ? cause : new SendUnconfirmedError(cause);

/** Gmail answered that it did not take the email. A timeout it reports itself says nothing either way. */
function refusedByGmail(error: unknown): error is GoogleApiError {
  return error instanceof GoogleApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** The email as Gmail holds it, if it does; throws `SendUnconfirmedError` when Gmail cannot be asked. */
async function findSent(...search: Parameters<typeof searchSent>): ReturnType<typeof searchSent> {
  return searchSent(...search).catch((cause: unknown) => {
    throw new SendUnconfirmedError(cause);
  });
}

/**
 * Retry Gmail's own failures briefly. Check Sent after an ambiguous POST
 * and stop immediately if Gmail already holds the email. Each attempt needs
 * fresh authorization for the exact recipients on the prepared message.
 */
async function sendWithBackoff(
  runtime: InboxRuntime,
  prepared: PreparedSend,
  rfcMessageId: string,
): Promise<{ readonly id: string; readonly threadId: string }> {
  const { gmailThreadId } = prepared;
  const raw = await prepared.raw(rfcMessageId);
  // Sent can lag behind what Gmail took, so not finding the email there never clears this.
  let mayHaveGone = false;
  for (let attempt = 0; ; attempt += 1) {
    let post: GmailPost;
    try {
      post = await runtime.gmail.prepareSend();
      await prepared.checkRecipients();
    } catch (error) {
      throw mayHaveGone ? asUnconfirmed(error) : error;
    }
    try {
      return await post({ raw, ...(gmailThreadId === null ? {} : { threadId: gmailThreadId }) });
    } catch (error) {
      if (!refusedByGmail(error)) mayHaveGone = true;
      if (error instanceof GoogleApiError && !error.retryable) throw mayHaveGone ? asUnconfirmed(error) : error;
      const delay = SEND_BACKOFF_MS[attempt];
      log.warn('Gmail may not have taken an email; checking for it', {
        ...(error instanceof GoogleApiError ? { status: error.status } : {}),
        attempt,
      });
      if (delay !== undefined) await runtime.sleep(delay);
      const found = await findSent(runtime.gmail, rfcMessageId, gmailThreadId);
      if (found) return found;
      if (!(error instanceof GoogleApiError) || delay === undefined) throw mayHaveGone ? asUnconfirmed(error) : error;
    }
  }
}

/**
 * Gmail may replace the Message-ID a send carried; replies answer the one
 * Gmail holds, which comes first. Empty when Gmail cannot be read back now.
 */
async function readBackMessageIds(gmail: GmailApi, gmailMessageId: string): Promise<string[]> {
  const copy = await gmail.getMessage(gmailMessageId, 'metadata').catch((error: unknown) => {
    log.warn('Could not read back a sent email to learn its Message-ID', { error });
    return undefined;
  });
  return RECONCILIATION_HEADERS.flatMap((name) =>
    headerValues(copy?.payload?.headers ?? [], name).flatMap((value) => messageIdsOf(value)),
  );
}

async function completeSend(
  runtime: InboxRuntime,
  send: NewSend,
  sent: { readonly id: string; readonly threadId: string },
  at: string,
): Promise<string> {
  const [held] = await readBackMessageIds(runtime.gmail, sent.id);
  await recordSent(
    send,
    { gmailMessageId: sent.id, gmailThreadId: sent.threadId, rfcMessageId: held ?? send.rfcMessageId },
    at,
  ).catch((cause: unknown) => {
    throw new SendUnconfirmedError(cause);
  });
  log.info('Email sent', { threadKey: send.scope.threadKey, side: send.scope.side, gmailMessageId: sent.id });
  return sent.id;
}

export interface PreparedSend {
  readonly gmailThreadId: string | null;
  checkRecipients(): Promise<void>;
  raw(rfcMessageId: string): Promise<string>;
}

/**
 * Returns Gmail's id for the email. `prepare` checks and builds it, and runs
 * only when Gmail does not already hold this send. Any error but
 * `SendUnconfirmedError` means nothing was sent.
 */
export async function sendExactlyOnce(
  runtime: InboxRuntime,
  scope: SendScope,
  key: string,
  prepare: () => Promise<PreparedSend>,
): Promise<string> {
  const existing = await findSend(scope, key);
  // Gmail took this send, but its delivery was never recorded: answer from the record.
  if (existing?.state === 'sent') return existing.gmailMessageId;
  if (existing?.state === 'refused') throw new Error(FORWARD_REFUSED);
  if (existing !== undefined) return resumeSend(runtime, existing, prepare);
  const prepared = await prepare();
  const at = runtime.now().toISOString();
  const send: NewSend = {
    id: randomUUID(),
    scope,
    contentHash: key,
    rfcMessageId: newMessageId(domainOf(await runtime.gmailAddress())),
  };
  await insertPendingSend(send, at);
  let sent: Awaited<ReturnType<typeof sendWithBackoff>>;
  try {
    sent = await sendWithBackoff(runtime, prepared, send.rfcMessageId);
  } catch (error) {
    if (!(error instanceof SendUnconfirmedError)) await deleteSends(scope, key, 'pending');
    throw error;
  }
  return completeSend(runtime, send, sent, at);
}

/** A send an earlier attempt left pending may have gone, so whatever stops it now, it is never reported as unsent. */
async function resumeSend(runtime: InboxRuntime, send: NewSend, prepare: () => Promise<PreparedSend>): Promise<string> {
  const gmailThreadId = (await getThread(send.scope.threadKey))?.gmailThreadId ?? null;
  const at = runtime.now().toISOString();
  try {
    const sent =
      (await findSent(runtime.gmail, send.rfcMessageId, gmailThreadId)) ??
      (await sendWithBackoff(runtime, await prepare(), send.rfcMessageId));
    return await completeSend(runtime, send, sent, at);
  } catch (error) {
    throw asUnconfirmed(error);
  }
}

/**
 * A forward starts its own thread. Only the caller that created that thread
 * and pending send may POST. Sent search can lag acceptance, so a replay
 * can confirm delivery but can never infer non-delivery from a missing hit.
 */
export async function sendForwardOnce(
  runtime: InboxRuntime,
  scope: SendScope,
  contentHash: string,
  prepare: (messageId: string) => Promise<{
    raw: string;
    claim: (send: NewSend, at: string) => Promise<boolean>;
  }>,
): Promise<void> {
  const uncertain = 'Could not confirm whether Gmail sent this forward. Check Sent before trying again.';
  function unconfirmed(cause?: unknown): never {
    throw new Error(uncertain, { cause });
  }
  async function reconcile(): Promise<void> {
    // A request has one dedicated thread. A change to the principal's addresses
    // after the send must not hide its receipt on the originally claimed side.
    const existing =
      (await findSend(scope, contentHash)) ??
      (await findSend(
        { threadKey: scope.threadKey, side: scope.side === 'principal' ? 'outside' : 'principal' },
        contentHash,
      ));
    if (!existing) throw new Error('This request already belongs to a different forward.');
    if (existing.state === 'sent') return;
    if (existing.state === 'refused') throw new Error(FORWARD_REFUSED);
    const found = await findSent(runtime.gmail, existing.rfcMessageId, null).catch(unconfirmed);
    if (!found) unconfirmed();
    await completeSend(runtime, existing, found, runtime.now().toISOString()).catch(unconfirmed);
  }
  if (await getThread(scope.threadKey)) return reconcile();
  const send: NewSend = {
    id: randomUUID(),
    scope,
    contentHash,
    rfcMessageId: newMessageId(domainOf(await runtime.gmailAddress())),
  };
  const prepared = await prepare(send.rfcMessageId);
  const post = await runtime.gmail.prepareSend();
  const at = runtime.now().toISOString();
  if (!(await prepared.claim(send, at))) return reconcile();
  // Any failure after acceptance, including one saving the receipt, leaves a
  // recoverable pending send. Don't tell the caller to send a second copy.
  const sent = await post({ raw: prepared.raw }).catch(async (error: unknown) => {
    if (refusedByGmail(error) && !error.retryable) {
      await recordRefusal(send.id, runtime.now().toISOString());
      throw new Error(FORWARD_REFUSED, { cause: error });
    }
    await runtime.sleep(SEND_BACKOFF_MS[0]);
    return undefined;
  });
  if (sent) await completeSend(runtime, send, sent, at).catch(unconfirmed);
  else await reconcile();
}
