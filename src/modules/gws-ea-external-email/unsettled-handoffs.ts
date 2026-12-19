/**
 * A handoff main made that ended in silence: external-email's turn on it is over, with no email sent and no account
 * left. main hears nothing then, so the host records it for the operator.
 */
import { findSession } from '../../db/sessions.js';
import { recordOutcome } from '../../diagnostics/recorder.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { emailMessagingGroupIds } from '../gws-ea-inbox/db.js';
import { closeHandoff, openHandoffs, type OpenHandoff } from '../gws-ea-inbox/thread-handoffs.js';

async function turnOver(session: Session, messageId: string): Promise<boolean> {
  const status = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => {
    mailbox.syncProcessingAcks();
    return mailbox.getInboundRecords({ status: 'completed' }).some((message) => message.id === messageId);
  });
  return status === true;
}

async function check(handoff: OpenHandoff, session: Session): Promise<void> {
  if (!(await turnOver(session, handoff.messageId))) return;
  if (await closeHandoff(handoff))
    recordOutcome({ area: 'email-handoff', code: 'handoff_unsettled', session: session.id });
}

/** `session` is external-email's, its container just stopped. */
export async function checkThreadHandoff(session: Session): Promise<void> {
  if (session.thread_id === null) return;
  for (const handoff of await openHandoffs(session.thread_id)) await check(handoff, session);
}

/** For the turns that ended while the host was not there to see their container stop. */
export async function checkAllHandoffs(): Promise<void> {
  const { inbox } = await emailMessagingGroupIds();
  if (inbox === null) return;
  for (const handoff of await openHandoffs()) {
    const session = await findSession(inbox, handoff.threadKey);
    if (session) await check(handoff, session);
  }
}
