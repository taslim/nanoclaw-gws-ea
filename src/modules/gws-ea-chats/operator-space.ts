/**
 * The space gws-ea posts the operator's alerts in. The assistant belongs to it
 * only so gws-ea can post as it, so nothing said there is the assistant's to
 * read: the marker is tested before anything else in the space is fetched.
 */
import { getDb } from '../../db/connection.js';
import { OPERATOR_SPACE_DESCRIPTION } from '../../gws-ea/alerts/marker.js';
import type { ChatHydrator } from '../gws-ea-chat/hydrate.js';

/** `gone`: Google no longer has the space, or no longer lets the assistant read it. */
export type ChatSpaceStanding = 'ordinary' | 'operator' | 'gone';

/**
 * Remembered from first sight, so a later edit of the description changes
 * nothing. Throws when Google cannot answer, so the event is delivered again.
 */
export async function chatSpaceStanding(hydrator: ChatHydrator, space: string): Promise<ChatSpaceStanding> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_operator_spaces'))) return 'ordinary';
  if (await db.get('SELECT 1 FROM gws_ea_operator_spaces WHERE space = ?', space)) return 'operator';
  if (await db.get("SELECT 1 FROM messaging_groups WHERE channel_type = 'gchat' AND platform_id = ?", `gchat:${space}`))
    return 'ordinary';
  const read = await hydrator.space(space);
  if (read === undefined) return 'gone';
  if (read.description !== OPERATOR_SPACE_DESCRIPTION) return 'ordinary';
  await db.run(
    'INSERT INTO gws_ea_operator_spaces (space, recorded_at) VALUES (?, ?) ON CONFLICT (space) DO NOTHING',
    space,
    new Date().toISOString(),
  );
  return 'operator';
}
