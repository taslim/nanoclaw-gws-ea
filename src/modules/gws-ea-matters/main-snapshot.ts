import { AnchoredDir } from '../../anchored-dir.js';
import { findConversationSessions, getActiveSessions } from '../../db/sessions.js';
import { sessionDir } from '../../session-manager.js';
import { getMainAgentGroupId } from '../gws-ea-profile/db.js';
import { getOpenCloseRun } from './close-runs.js';

/**
 * Put a file main's context hooks read in each of its conversations, and in the evening close while it runs.
 * An unchanged one goes only to the sessions that have none yet.
 */
export async function writeMainSnapshot(name: string, contents: () => string, unchanged: boolean): Promise<void> {
  const main = await getMainAgentGroupId();
  if (!main) return;
  let text: string | undefined;
  const sessions = await findConversationSessions(main);
  for (const session of await getActiveSessions())
    if (session.agent_group_id === main && (await getOpenCloseRun(session.id))) sessions.push(session);
  for (const session of sessions) {
    const dir = AnchoredDir.open(sessionDir(main, session.id), [], true);
    if (!dir) throw new Error('The conversation directory is unavailable');
    try {
      if (!unchanged || !dir.entries().includes(name)) dir.replaceFile(name, (text ??= contents()));
    } finally {
      dir.close();
    }
  }
}
