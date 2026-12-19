/**
 * GWS-EA's inbox: the assistant's Gmail as an `email` channel with two
 * messaging groups, and Google Calendar's mail as calendar news.
 *
 * - Inbound mail is routed per message to the part allowed to write to its
 *   readers (route-mail.ts): a conversation only the principal and the
 *   assistant can read is `main`'s (`email:principal`); one with anyone else
 *   on it is `external-email`'s, a session per thread (`email:inbox`).
 * - `main`'s replies leave through ordinary delivery to the principal alone,
 *   which the audience check resolves to the same address
 *   (principal-reply.ts), or through `email_send` at any time.
 *   `external-email` writes only with `email_send`, and only to the thread's
 *   addresses (outbound.ts, recipients.ts).
 * - Only main may use `email_forward` to send one selected message in a
 *   fresh conversation with explicit recipients (forward.ts).
 * - Mail is the principal's only when Gmail verified that the domain of one
 *   of their addresses sent it (authentication.ts). Mail in their name that
 *   Gmail could not verify is outside mail, and the principal hears of it
 *   once for each address and reason.
 * - Google Docs' and Drive's activity mail becomes one note for `main` per
 *   poll, read from Drive with the host's own Drive token
 *   (gws-ea-workspace/notices.ts).
 */
import fs from 'node:fs';

import { registerChannelAdapter } from '../../channels/channel-registry.js';
import { register } from '../../cli/registry.js';
import { isContainerRunning, killContainer } from '../../container-runner.js';
import { getDb } from '../../db/connection.js';
import { registerMigration } from '../../db/migrations/index.js';
import { deleteSession, getSessionsByAgentGroup, updateSession } from '../../db/sessions.js';
import {
  registerDeliveryAction,
  registerDeliveryFailedHook,
  registerOutboundGuard,
  registerPostDeliveryHook,
} from '../../delivery.js';
import { readEnvFile } from '../../env.js';
import { onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import type { OutboundMessage } from '../../mailbox/index.js';
import { destroySessionMailbox, sessionDir } from '../../session-manager.js';
import { getExternalEmailAgentGroupId } from '../gws-ea-external-email/index.js';
import { getInboxHealth } from './health.js';
import { hostGoogleAccessToken } from '../gws-ea-google/index.js';
import { GOOGLE_GRANT_FILE_ENV } from '../gws-ea-google/grant.js';
import { identityMatchKey } from '../../gws-ea/validation.js';
import { registerPersonForgetHook } from '../gws-ea-people/index.js';
import { registerRecipientResolver } from '../gws-ea-privacy/index.js';
import { getMainAgentGroupId, syncPrincipalMembers } from '../gws-ea-profile/db.js';
import { createDriveApi } from '../gws-ea-workspace/drive-api.js';
import { registerRoleGrantPolicy } from '../permissions/db/user-roles.js';
import { HOLD_UNTIL_RELEASED, registerInboundDelay } from '../../router.js';
import { createInbox, EMAIL_CHANNEL_DEFAULTS, type Inbox } from './adapter.js';
import { createCalendarListApi } from './calendar-notifications.js';
import { createGmailApi } from './gmail-api.js';
import {
  gwsEaInboxCalendarAccessMigration,
  gwsEaInboxDropThreadHoldsMigration,
  gwsEaInboxEmailChannelMigration,
  gwsEaInboxMessageOriginMigration,
  gwsEaInboxRefusedSendsMigration,
  gwsEaInboxMigration,
  gwsEaInboxRelativeFilePathsMigration,
  gwsEaInboxThreadAccountsMigration,
  gwsEaInboxThreadPlacementMigration,
  gwsEaInboxUnsignedNoticesMigration,
} from './migration.js';
import { EMAIL_FORWARD_ACTION, EMAIL_FORWARD_GUARD, emailForwardHandler } from './forward.js';
import {
  EMAIL_SEND_ACTION,
  EMAIL_SEND_GUARD,
  emailSendHandler,
  judgeOutsideEmail,
  OUTSIDE_EMAIL_GUARD_ID,
} from './outbound.js';
import { inboundPace } from './pace.js';
import { principalRecipients } from './principal-reply.js';
import { EMAIL_CHANNEL_TYPE, PRINCIPAL_PLATFORM_ID } from './runtime.js';
import { emailWords, sendKey } from './send.js';
import {
  clearThreadAccounts,
  deleteSends,
  deleteThreadAddresses,
  threadsWithAddresses,
  type SendScope,
} from './thread-map.js';
import { ensureInbox, ensurePrincipalConversation } from './wiring-policy.js';
import { threadAuthenticationMigration } from './thread-authentication-migration.js';
import { signInWindowsMigration } from './sign-in-windows.js';
import { gwsEaInboxThreadHandoffsMigration } from './thread-handoffs.js';
import '../gws-ea-whereabouts/index.js';

registerMigration(gwsEaInboxMigration);
registerMigration(gwsEaInboxEmailChannelMigration);
registerMigration(gwsEaInboxDropThreadHoldsMigration);
registerMigration(gwsEaInboxRelativeFilePathsMigration);
registerMigration(gwsEaInboxUnsignedNoticesMigration);
registerMigration(gwsEaInboxCalendarAccessMigration);
registerMigration(gwsEaInboxThreadAccountsMigration);
registerMigration(gwsEaInboxThreadPlacementMigration);
registerMigration(threadAuthenticationMigration);
registerMigration(gwsEaInboxMessageOriginMigration);
registerMigration(signInWindowsMigration);
registerMigration(gwsEaInboxRefusedSendsMigration);
registerMigration(gwsEaInboxThreadHandoffsMigration);

let live: Inbox | undefined;

function grantFile(): string | undefined {
  return process.env[GOOGLE_GRANT_FILE_ENV] || readEnvFile([GOOGLE_GRANT_FILE_ENV])[GOOGLE_GRANT_FILE_ENV];
}

registerChannelAdapter(EMAIL_CHANNEL_TYPE, {
  // Only a GWS-EA instance, which has the assistant's Google sign-in, has an inbox.
  factory: () => {
    if (!grantFile()) return null;
    live = createInbox({
      gmail: createGmailApi({ token: () => hostGoogleAccessToken('gmail') }),
      calendar: createCalendarListApi({ token: () => hostGoogleAccessToken('calendar-host') }),
      drive: createDriveApi({ token: () => hostGoogleAccessToken('drive-host') }),
    });
    return live.adapter;
  },
  defaults: EMAIL_CHANNEL_DEFAULTS,
});

// Email to the principal is theirs when it goes only to their address. The
// privacy guard leaves email to the inbox's outside threads to `sendToOutside`,
// which checks it as it is built; any other email address reaches no one.
registerRecipientResolver(EMAIL_CHANNEL_TYPE, (send) =>
  send.platformId === PRINCIPAL_PLATFORM_ID ? principalRecipients(send) : [],
);

registerDeliveryAction(EMAIL_FORWARD_ACTION, emailForwardHandler, EMAIL_FORWARD_GUARD);
registerDeliveryAction(EMAIL_SEND_ACTION, emailSendHandler, EMAIL_SEND_GUARD);
registerOutboundGuard(OUTSIDE_EMAIL_GUARD_ID, judgeOutsideEmail);

// A mail sender is only as trustworthy as the domain behind it, so no email
// identity may hold a privilege: commands and approvals stay with chat users
// the channel itself authenticates.
registerRoleGrantPolicy('gws-ea-inbox:no-email-privilege', (grant) =>
  grant.user_id.startsWith(`${EMAIL_CHANNEL_TYPE}:`) ? 'an email identity never holds owner or admin' : undefined,
);

// An outside thread is worked at a human pace: what reaches its session waits for the thread's next turn.
// Before that, its mail waits, held, until main places the thread and hands it over: a hold wins over a time,
// as the router resolves them.
registerInboundDelay(async (_event, session) => {
  const pace = await inboundPace(session);
  if (pace === undefined) return null;
  return pace.held ? HOLD_UNTIL_RELEASED : pace.deadline;
});

/** The send record of a row the channel sent: `main`'s reply to the principal, the only email an agent's row sends. */
function replySend(msg: OutboundMessage): { readonly scope: SendScope; readonly key: string } | undefined {
  if (msg.channelType !== EMAIL_CHANNEL_TYPE || msg.platformId !== PRINCIPAL_PLATFORM_ID || msg.threadId === null) {
    return undefined;
  }
  /* eslint-disable no-catch-all/no-catch-all -- a row the inbox could never have sent has no send record */
  let content: unknown;
  try {
    content = JSON.parse(msg.content);
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const words = emailWords(content);
  return words === undefined
    ? undefined
    : { scope: { threadKey: msg.threadId, side: 'principal' }, key: sendKey(msg.threadId, words) };
}

async function forgetSend(msg: OutboundMessage, state: 'pending' | 'sent'): Promise<void> {
  const send = replySend(msg);
  if (send !== undefined) await deleteSends(send.scope, send.key, state);
}

// Delivery recorded the email: its send record has done its job.
registerPostDeliveryHook((msg) => forgetSend(msg, 'sent'));

// Delivery gave up on the email: the same words sent later are a new send.
registerDeliveryFailedHook(async (failed) => {
  for (const msg of failed) await forgetSend(msg, 'pending');
});

const PURGE_STOP_TIMEOUT_MS = 30_000;

async function stopRunningContainer(sessionId: string): Promise<void> {
  if (!isContainerRunning(sessionId)) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for container ${sessionId} to stop before purge.`));
    }, PURGE_STOP_TIMEOUT_MS);
    killContainer(sessionId, 'person-forget-purge', done);
    if (!isContainerRunning(sessionId)) done();
  });
}

/**
 * Mark the session closed first so no new wake starts a container, wait for any
 * running container to exit, then remove its mailbox and session directory.
 */
async function purgeSession(sessionId: string, agentGroupId: string): Promise<void> {
  await updateSession(sessionId, { status: 'closed' });
  await stopRunningContainer(sessionId);
  await destroySessionMailbox(agentGroupId, sessionId);
  fs.rmSync(sessionDir(agentGroupId, sessionId), { recursive: true, force: true });
  await deleteSession(sessionId);
}

async function purgeThreadSessions(threadKeys: readonly string[]): Promise<void> {
  const externalEmail = await getExternalEmailAgentGroupId();
  const threads = new Set(threadKeys);
  if (externalEmail !== null) {
    for (const session of await getSessionsByAgentGroup(externalEmail)) {
      if (session.thread_id !== null && threads.has(session.thread_id)) await purgeSession(session.id, externalEmail);
    }
  }
}

// A forgotten person leaves nothing of theirs on the threads they were on, in this order: those threads'
// external-email sessions, then together the accounts on those threads, which may tell of them, the person's
// addresses on every thread, by which those threads are known, and their hourly counts.
registerPersonForgetHook('gws-ea-inbox:purge', async ({ handles }) => {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_threads'))) return;
  const forgotten = new Set(
    handles.filter((handle) => handle.toLowerCase().startsWith('email:')).map((handle) => identityMatchKey(handle)),
  );
  if (forgotten.size === 0) return;
  const isForgotten = (address: string) => forgotten.has(identityMatchKey(`email:${address}`));
  const { threadKeys, addresses } = await threadsWithAddresses(isForgotten);
  await purgeThreadSessions(threadKeys);
  await db.transaction(async () => {
    await clearThreadAccounts(threadKeys);
    await deleteThreadAddresses(addresses);
    const purgedThreads = new Set(threadKeys);
    for (const row of await db.all<{ sender: string }>('SELECT DISTINCT sender FROM gws_ea_inbox_sender_counts')) {
      const address = row.sender.startsWith('bounce-sender:') ? row.sender.slice('bounce-sender:'.length) : row.sender;
      const purgedBounceThread =
        row.sender.startsWith('bounce:') && purgedThreads.has(row.sender.slice('bounce:'.length));
      if (purgedBounceThread || isForgotten(address)) {
        await db.run('DELETE FROM gws_ea_inbox_sender_counts WHERE sender = ?', row.sender);
      }
    }
  });
});

register({
  name: 'gws-ea-inbox-health',
  description: "Report the inbox's health and its calendar notifications.",
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    const unknown = Object.keys(raw);
    if (unknown.length > 0) throw new Error(`Unknown inbox field: --${unknown[0]}`);
    return undefined;
  },
  handler: async () => getInboxHealth(),
});

// ---------------------------------------------------------------------------
// Host start
// ---------------------------------------------------------------------------

onHostStart(async ({ signal }) => {
  if (!(await getDb().hasTable('gws_ea_inbox_state'))) return;
  const externalEmail = await getExternalEmailAgentGroupId();
  if (externalEmail === null) return;
  await ensureInbox(externalEmail);
  const main = await getMainAgentGroupId();
  if (main !== null) await ensurePrincipalConversation(main);
  await syncPrincipalMembers();
  const inbox = live;
  if (!inbox?.adapter.isConnected()) {
    log.warn('The inbox is not polling: its channel did not start');
    return;
  }
  // Started, not awaited: host startup never waits on Gmail.
  void inbox.run(signal);
});

export { createInbox, EMAIL_CHANNEL_DEFAULTS, type Inbox, type InboxDeps } from './adapter.js';
export {
  recordOwnCalendarChange,
  type CalendarListApi,
  type CalendarListEntry,
  type CalendarNotification,
} from './calendar-notifications.js';
export {
  GoogleApiError,
  type GmailApi,
  type GmailHistoryRecord,
  type GmailMessage,
  type GmailMessagePart,
  type GmailMessageRef,
} from './gmail-api.js';
export { getInboxHealth, type InboxHealth } from './health.js';
export { EMAIL_FORWARD_ACTION } from './forward.js';
export { EMAIL_SEND_ACTION } from './outbound.js';
export { EMAIL_CHANNEL_TYPE, INBOX_PLATFORM_ID, PRINCIPAL_PLATFORM_ID } from './runtime.js';
export { ensureInbox, ensurePrincipalConversation, getInboxMessagingGroupId } from './wiring-policy.js';
