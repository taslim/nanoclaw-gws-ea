import { TIMEZONE } from '../../config.js';
import { loadTimeline, zoneAt } from '../gws-ea-whereabouts/timeline.js';
/**
 * `main`'s email to the principal: its reply in a thread only the principal
 * and the assistant can read, which ordinary delivery hands the adapter for
 * `email:principal`.
 *
 * It answers the latest message on the principal's side that the principal
 * wrote, which Gmail must still verify as theirs now. It goes to that
 * message's From address alone, never to its Reply-To, To, or Cc, nor to the
 * principal's other addresses, with any files `main` sent: the principal may
 * receive anything. A thread with no such message refuses it.
 *
 * The audience check resolves the same address (`principalRecipients`), so a
 * send clears the private-values check only because every recipient is one
 * of the principal's addresses. `main`'s `email_send` writes here too, by
 * thread key, so the same rules hold for it (outbound.ts).
 */
import type { OutboundMessage } from '../../channels/adapter.js';
import { OutboundRefusedError, type OutboundSend } from '../../delivery.js';
import { getGwsEaProfile, loadPrincipalRecognizer } from '../gws-ea-profile/db.js';
import { authenticateSender } from './authentication.js';
import { buildMime, encodeRaw, parseGmailMessage, type Mailbox, type ParsedMail } from './mime.js';
import { renderEmail } from './render.js';
import { activeInbox, assistantAddresses, type InboxRuntime } from './runtime.js';
import { assistantMailbox, emailWords, MAX_REFERENCES, sendExactlyOnce, sendKey } from './send.js';
import { threadMessages, visibleMessageIds } from './thread-map.js';

const REFUSED_BY = 'gws-ea-inbox:principal-thread';

interface Anchor {
  readonly mail: ParsedMail;
  readonly from: Mailbox;
}

/**
 * The latest message on the thread's principal side that is not the
 * assistant's own; undefined when there is none, or when it no longer
 * verifies as the principal's.
 */
async function principalAnchor(runtime: InboxRuntime, threadKey: string): Promise<Anchor | undefined> {
  await runtime.gmailAddress();
  const assistant = await assistantAddresses();
  const auth = { principalAddresses: await loadPrincipalRecognizer() };
  for (const message of (await threadMessages(threadKey, 'principal')).reverse()) {
    if (message.gmailMessageId === null) continue;
    const found = await runtime.gmail.getMessage(message.gmailMessageId, 'full');
    if (!found) continue;
    const mail = parseGmailMessage(found);
    if (mail.from !== undefined && assistant.has(mail.from.address)) continue;
    const verdict = authenticateSender(mail.headers, auth);
    return verdict.kind === 'principal' ? { mail, from: mail.from ?? { address: verdict.address } } : undefined;
  }
  return undefined;
}

/** `add_reaction`'s sends name an emoji and a message rather than words. */
function isReaction(content: unknown): boolean {
  return (
    typeof content === 'object' && content !== null && (content as { operation?: unknown }).operation === 'reaction'
  );
}

/** The audience check's recipients for a send on `email:principal`: the anchor's From address, or no one. */
export async function principalRecipients(send: OutboundSend): Promise<readonly string[]> {
  const runtime = activeInbox();
  if (!runtime || send.threadId === null) return [];
  const anchor = await principalAnchor(runtime, send.threadId);
  return anchor === undefined ? [] : [anchor.from.address];
}

/** The channel adapter's `deliver` for `email:principal`. */
export async function sendToPrincipal(
  runtime: InboxRuntime,
  threadKey: string | null,
  message: OutboundMessage,
): Promise<string> {
  // main reacts to say "got it" in chat; by email nothing need be sent, and a reply only to acknowledge is noise.
  if (isReaction(message.content)) {
    throw new OutboundRefusedError(
      REFUSED_BY,
      'email carries no reactions, and a closing thanks by email needs nothing sent.',
    );
  }
  if (threadKey === null) {
    throw new OutboundRefusedError(
      REFUSED_BY,
      'An email to the principal goes in one of their threads, and this named none.',
    );
  }
  const words = emailWords(message.content);
  if (words === undefined)
    throw new OutboundRefusedError(REFUSED_BY, 'An email to the principal carries words, as text.');
  return sendExactlyOnce(runtime, { threadKey, side: 'principal' }, sendKey(threadKey, words), async () => {
    const anchor = await principalAnchor(runtime, threadKey);
    if (anchor === undefined) {
      const principal = (await getGwsEaProfile()).principal_display_name ?? 'the principal';
      throw new OutboundRefusedError(
        REFUSED_BY,
        `there is no email from ${principal} in that thread for you to answer. (thread ${threadKey})`,
      );
    }
    const timeline = await loadTimeline();
    const sentAt = anchor.mail.receivedAt ?? runtime.now();
    const body = renderEmail({
      markdown: words.text,
      quote: {
        from: anchor.from,
        sentAt,
        timezone: zoneAt(timeline, sentAt.getTime()) ?? TIMEZONE,
        text: anchor.mail.text,
        html: anchor.mail.html,
      },
    });
    const from = await assistantMailbox(runtime);
    const visible = await visibleMessageIds(threadKey, 'principal');
    return {
      gmailThreadId: anchor.mail.threadId,
      async checkRecipients() {
        if (!(await loadPrincipalRecognizer()).has(anchor.from.address)) {
          throw new OutboundRefusedError(REFUSED_BY, 'The reply address no longer belongs to the principal.');
        }
      },
      raw: async (rfcMessageId) =>
        encodeRaw(
          buildMime({
            from,
            to: [anchor.from.address],
            cc: [],
            bcc: [],
            subject: anchor.mail.subject,
            messageId: rfcMessageId,
            ...(anchor.mail.rfcMessageId === undefined ? {} : { inReplyTo: anchor.mail.rfcMessageId }),
            references: visible.filter((id) => id !== rfcMessageId).slice(-MAX_REFERENCES),
            ...body,
            attachments: message.files ?? [],
            date: runtime.now(),
          }),
        ),
    };
  });
}
