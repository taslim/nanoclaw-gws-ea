/**
 * One conversation, one window, shown to the operator only after the principal agrees on a card. The operator's
 * command reads the conversation itself (`src/gws-ea/shared-conversation.ts`); this side only asks and records the
 * answer, and no agent is told what was asked for beyond the card's title.
 */
import { randomUUID } from 'node:crypto';

import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { SHARES_TABLE, type ShareReply, type ShareWindow } from '../../gws-ea/share-contract.js';
import { isRecord } from '../../gws-ea/validation.js';
import { formatLocalTime, formatLocalTimeWithZone } from '../../timezone.js';
import type { Session } from '../../types.js';
import { detachApproval, registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { registerApprovalResolvedHandler } from '../approvals/primitive.js';
import { reachesPrincipal } from '../approvals/principal-recipient.js';
import { NAME_LIMIT, quoted } from '../approvals/request-text.js';
import { safePrincipalClock } from '../gws-ea-browser/takeover-clock.js';
import { threadAddresses } from '../gws-ea-inbox/thread-map.js';
import { CHAT_CHANNEL_NAMES } from '../gws-ea-people/db.js';
import {
  assistantOwnAddresses,
  getGwsEaProfile,
  loadPrincipalRecognizer,
  principalApproverUserId,
} from '../gws-ea-profile/db.js';
import { resolveMainConversation } from '../gws-ea-profile/main-note.js';

export const SHARE_APPROVAL = 'gws_ea_share_conversation';

const DAY_MS = 24 * 60 * 60 * 1000;
const ANSWER_MS = 2 * DAY_MS;
const ACCESS_DAYS = 7;
const NAMED_ADDRESSES = 3;

interface ShareRow {
  readonly id: string;
  readonly state: 'asked' | 'granted' | 'declined' | 'expired';
  readonly approval_id: string | null;
  readonly answer_by: string;
  readonly access_ends_at: string | null;
}

registerApprovalHandler(
  SHARE_APPROVAL,
  {
    async bind(approval) {
      if (!(await reachesPrincipal(approval))) return false;
      const payload: unknown = JSON.parse(approval.payload);
      if (!isRecord(payload) || typeof payload.shareId !== 'string') return false;
      const bound = await getDb().run(
        `UPDATE ${SHARES_TABLE} SET approval_id = ? WHERE id = ? AND state = 'asked' AND approval_id IS NULL`,
        approval.approval_id,
        payload.shareId,
      );
      return bound.changes === 1;
    },
    async decide(approval, userId, choice) {
      if (userId !== approval.approver_user_id || !(await reachesPrincipal(approval))) return 'refused';
      const now = new Date();
      const granted = choice === 'approve';
      const decided = await getDb().run(
        `UPDATE ${SHARES_TABLE} SET state = ?, access_ends_at = ?
        WHERE approval_id = ? AND state = 'asked' AND answer_by > ?`,
        granted ? 'granted' : 'declined',
        granted ? new Date(now.getTime() + ACCESS_DAYS * DAY_MS).toISOString() : null,
        approval.approval_id,
        now.toISOString(),
      );
      return decided.changes === 1 ? 'accepted' : 'ignored';
    },
  },
  {
    // The operator asked, not main.
    rejectionNote: () => null,
  },
);

registerApprovalResolvedHandler(async ({ approval, outcome }) => {
  if (approval.action !== SHARE_APPROVAL || outcome === 'approve' || outcome === 'reject') return;
  await getDb().run(
    `UPDATE ${SHARES_TABLE} SET state = 'expired' WHERE approval_id = ? AND state = 'asked'`,
    approval.approval_id,
  );
});

/** The conversation as the principal knows it. They never see a session or an agent. */
async function conversationName(session: Session, main: Session): Promise<string> {
  if (session.id === main.id) return 'our own conversation';
  const db = getDb();
  const errand = (await db.hasTable('gws_ea_browser_errands'))
    ? await db.get<{ title: string }>(
        'SELECT title FROM gws_ea_browser_errands WHERE browser_session_id = ?',
        session.id,
      )
    : undefined;
  if (errand) return `the web errand ${quoted(errand.title, NAME_LIMIT)}`;
  const chat = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
  if (!chat) return 'a piece of work I did in the background';
  if (chat.channel_type === 'email') return emailThreadName(session.thread_id);
  const where = CHAT_CHANNEL_NAMES[chat.channel_type] ?? chat.channel_type;
  const kind = chat.is_group ? 'group chat' : 'direct chat';
  return chat.name ? `the ${kind} ${quoted(chat.name, NAME_LIMIT)} on ${where}` : `a ${kind} on ${where}`;
}

async function emailThreadName(threadKey: string | null): Promise<string> {
  const principal = await loadPrincipalRecognizer();
  const own = new Set(assistantOwnAddresses(await getGwsEaProfile()));
  const others = [
    ...new Set((threadKey === null ? [] : await threadAddresses(threadKey)).map(({ address }) => address)),
  ].filter((address) => !own.has(address) && !principal.has(address));
  if (others.length === 0) return 'an email thread';
  const named = others.slice(0, NAMED_ADDRESSES).map((address) => quoted(address, NAME_LIMIT));
  const rest = others.length - named.length;
  return `the email thread with ${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

/** The last request for this window, with an unanswered one past its deadline settled first. */
async function latestShare(sessionId: string, window: ShareWindow, now: string): Promise<ShareRow | undefined> {
  const db = getDb();
  await db.run(`UPDATE ${SHARES_TABLE} SET state = 'expired' WHERE state = 'asked' AND answer_by <= ?`, now);
  return db.get<ShareRow>(
    `SELECT id, state, approval_id, answer_by, access_ends_at FROM ${SHARES_TABLE}
      WHERE session_id = ? AND window_from = ? AND window_to = ? ORDER BY asked_at DESC, rowid DESC LIMIT 1`,
    sessionId,
    window.from,
    window.to,
  );
}

/** A host that stopped while posting leaves a request whose card may never have arrived. */
async function cardIsUp(share: ShareRow): Promise<boolean> {
  const card = share.approval_id === null ? undefined : await getPendingApproval(share.approval_id);
  return card?.status === 'pending' && card.platform_message_id !== null;
}

async function retire(share: ShareRow): Promise<void> {
  await getDb().transaction(async () => {
    await getDb().run(`UPDATE ${SHARES_TABLE} SET state = 'expired' WHERE id = ? AND state = 'asked'`, share.id);
    if (share.approval_id !== null) await detachApproval(share.approval_id);
  });
}

async function ask(session: Session, window: ShareWindow): Promise<ShareReply> {
  const approverUserId = await principalApproverUserId();
  const main = await resolveMainConversation();
  if (approverUserId === undefined || typeof main === 'string') return { state: 'unavailable', reason: 'no_principal' };
  const now = new Date();
  const shareId = `share-${randomUUID()}`;
  const answerBy = new Date(now.getTime() + ANSWER_MS).toISOString();
  const clock = await safePrincipalClock();
  const zone = clock(window.from);
  const span = `from ${formatLocalTime(window.from, zone)} to ${formatLocalTimeWithZone(window.to, zone)}`;
  const deadline = formatLocalTimeWithZone(answerBy, clock(answerBy));
  const question = [
    `To look into a problem, my operator asks to read ${await conversationName(session, main.session)}, ${span}.`,
    'They would see its messages, including what other people wrote, and the steps I took with what I asked for in each.',
    `If you agree, they can read it for ${ACCESS_DAYS} days. Nothing else is shared, and nothing is shared unless you answer by ${deadline}.`,
  ].join('\n');
  const db = getDb();
  await db.run(
    `INSERT INTO ${SHARES_TABLE} (id, session_id, window_from, window_to, state, asked_at, answer_by)
     VALUES (?, ?, ?, ?, 'asked', ?, ?)`,
    shareId,
    session.id,
    window.from,
    window.to,
    now.toISOString(),
    answerBy,
  );
  const approvalId = await requestApproval({
    session: main.session,
    agentName: 'Operator',
    action: SHARE_APPROVAL,
    payload: { shareId },
    title: 'Let my operator read a conversation?',
    question,
    approverUserId,
    expiresAt: answerBy,
  });
  if (approvalId !== null) return { state: 'asked', answer_by: answerBy, new_request: true };
  await db.run(`DELETE FROM ${SHARES_TABLE} WHERE id = ? AND state = 'asked'`, shareId);
  return { state: 'unavailable', reason: 'not_delivered' };
}

async function answerOrAsk(sessionId: string, window: ShareWindow): Promise<ShareReply> {
  const session = await getSession(sessionId);
  if (!session) return { state: 'unavailable', reason: 'no_session' };
  const now = new Date().toISOString();
  const share = await latestShare(sessionId, window, now);
  switch (share?.state) {
    case 'declined':
      return { state: 'declined' };
    case 'granted':
      if (share.access_ends_at !== null && share.access_ends_at > now) {
        return { state: 'granted', access_ends_at: share.access_ends_at };
      }
      break;
    case 'asked':
      if (await cardIsUp(share)) return { state: 'asked', answer_by: share.answer_by, new_request: false };
      await retire(share);
      break;
    case 'expired':
    case undefined:
      break;
  }
  return ask(session, window);
}

let last: Promise<unknown> = Promise.resolve();

/** One at a time, so a request whose card is still being posted is never mistaken for one whose card was lost. */
export function shareConversation(sessionId: string, window: ShareWindow): Promise<ShareReply> {
  const reply = last.then(() => answerOrAsk(sessionId, window));
  last = reply.catch(() => undefined);
  return reply;
}
