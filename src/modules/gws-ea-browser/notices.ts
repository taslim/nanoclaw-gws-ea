import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { isMainAgentGroup } from './access.js';

/** Browser continuations are host chat turns; system rows are reserved for tool answers. */
export function writeBrowserNotice(
  session: Session,
  id: string,
  eventJson: string,
  options: { readonly trigger?: boolean } = {},
): Promise<void> {
  return writeSessionMessage(session.agent_group_id, session.id, {
    id,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    trigger: options.trigger ?? true,
    content: JSON.stringify({ text: eventJson, sender: 'system', senderId: 'system' }),
  });
}

/** A browser errand: its job thread, the browser session working it, and the agent group that delegated it. */
export interface BrowserErrand {
  readonly job: string;
  readonly session: Session;
  readonly source: string;
}

export type DelegatorNotice = 'written' | 'already-written' | 'no-main' | 'no-principal' | 'no-delegating-session';

/**
 * Tell the agent that delegated a browser errand `text` now, once per `id`, and wake it: main in its shared
 * conversation, naming the job so its open matter comes with it; any other delegator in the session it delegated
 * from. No other agent hears of it.
 */
export async function tellDelegator(
  errand: BrowserErrand,
  note: { readonly id: string; readonly timestamp: string; readonly text: string },
): Promise<DelegatorNotice> {
  const { isDuplicateNote, writeNoteForMain } = await import('../gws-ea-profile/main-note.js');
  if (await isMainAgentGroup(errand.source)) {
    return writeNoteForMain({ ...note, wake: true, pieces: [{ kind: 'job', reference: errand.job }] });
  }
  const delegatedFrom = await withExistingMailboxSession(errand.session.agent_group_id, errand.session.id, (mailbox) =>
    mailbox.getMostRecentPeerSourceSessionId(errand.source),
  );
  const session = delegatedFrom ? await getSession(delegatedFrom) : undefined;
  if (session?.agent_group_id !== errand.source || session.status !== 'active') return 'no-delegating-session';
  try {
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: note.id,
      kind: 'chat',
      timestamp: note.timestamp,
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({ text: note.text, sender: 'system', senderId: 'system' }),
    });
  } catch (error) {
    if (!isDuplicateNote(error)) throw error;
    return 'already-written';
  }
  const fresh = await getSession(session.id);
  if (fresh) await requestWake(fresh, 'inbound-message');
  return 'written';
}
