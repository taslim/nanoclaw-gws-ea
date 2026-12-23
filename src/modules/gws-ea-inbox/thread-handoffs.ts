/**
 * What the host itself knows of the outside email in a thread, to set beside what the agent working it says: when
 * one last went out, and whether main's latest handoff came to a sent email or an account.
 */
import { getDb } from '../../db/connection.js';
import type { ModuleMigration } from '../../db/migrations/index.js';

export const gwsEaInboxThreadHandoffsMigration: ModuleMigration = {
  version: 12,
  name: 'module:gws-ea-inbox:thread-handoffs',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_thread_handoffs (
        thread_key TEXT PRIMARY KEY REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        handed_at  TEXT NOT NULL,
        state      TEXT NOT NULL CHECK (state IN ('open', 'settled', 'unsettled'))
      );
    `);
  },
};

/** main's latest handoff in a thread. */
export interface OpenHandoff {
  readonly threadKey: string;
  readonly messageId: string;
}

/** Takes the place of the thread's last handoff; a replayed request keeps the one it made. */
export async function openHandoff(threadKey: string, messageId: string, at: string): Promise<void> {
  await getDb().run(
    `INSERT INTO gws_ea_thread_handoffs (thread_key, message_id, handed_at, state) VALUES (?, ?, ?, 'open')
     ON CONFLICT (thread_key) DO UPDATE
       SET message_id = excluded.message_id, handed_at = excluded.handed_at, state = 'open'
       WHERE gws_ea_thread_handoffs.message_id <> excluded.message_id`,
    threadKey,
    messageId,
    at,
  );
}

/** Whether this request's handoff is already recorded on the thread. */
export async function hasRecordedHandoff(threadKey: string, messageId: string): Promise<boolean> {
  const row = await getDb().get(
    'SELECT 1 AS present FROM gws_ea_thread_handoffs WHERE thread_key = ? AND message_id = ?',
    threadKey,
    messageId,
  );
  return row !== undefined;
}

export async function openHandoffs(threadKey?: string): Promise<OpenHandoff[]> {
  const rows = await getDb().all<{ thread_key: string; message_id: string }>(
    `SELECT thread_key, message_id FROM gws_ea_thread_handoffs
      WHERE state = 'open'${threadKey === undefined ? '' : ' AND thread_key = ?'} ORDER BY handed_at`,
    ...(threadKey === undefined ? [] : [threadKey]),
  );
  return rows.map((row) => ({ threadKey: row.thread_key, messageId: row.message_id }));
}

/** Closes a handoff whose turn is over. True only for the one call that finds it came to nothing. */
export async function closeHandoff({ threadKey, messageId }: OpenHandoff): Promise<boolean> {
  const db = getDb();
  return db.transaction(async () => {
    const { sentSinceHandoff } = await outsideSends(threadKey);
    const told = await db.get(
      `SELECT 1 FROM gws_ea_threads t JOIN gws_ea_thread_handoffs h ON h.thread_key = t.thread_key
        WHERE t.thread_key = ? AND t.account_at >= h.handed_at`,
      threadKey,
    );
    const state = sentSinceHandoff || told ? 'settled' : 'unsettled';
    const { changes } = await db.run(
      "UPDATE gws_ea_thread_handoffs SET state = ? WHERE thread_key = ? AND message_id = ? AND state = 'open'",
      state,
      threadKey,
      messageId,
    );
    return changes === 1 && state === 'unsettled';
  });
}

export interface OutsideSends {
  /** When the host last sent an outside email in the thread. */
  readonly last?: { readonly at: string; readonly confirmed: boolean };
  /** Counted from main's latest handoff, or from the thread's start when there was none. */
  readonly sentSinceHandoff: boolean;
  readonly handedOver: boolean;
}

/**
 * A send Gmail never confirmed may have gone out, so it counts. A recorded message counts too: a send's own row goes
 * once delivery has recorded it.
 */
export async function outsideSends(threadKey: string): Promise<OutsideSends> {
  const db = getDb();
  const last = await db.get<{ at: string; confirmed: number }>(
    `SELECT created_at AS at, state = 'sent' AS confirmed FROM gws_ea_thread_sends
      WHERE thread_key = ? AND side = 'outside' AND state IN ('pending', 'sent')
     UNION ALL
     SELECT recorded_at, 1 FROM gws_ea_thread_messages
      WHERE thread_key = ? AND side = 'outside' AND origin = 'sent'
     ORDER BY 1 DESC, 2 DESC LIMIT 1`,
    threadKey,
    threadKey,
  );
  const handoff = await db.get<{ handed_at: string }>(
    'SELECT handed_at FROM gws_ea_thread_handoffs WHERE thread_key = ?',
    threadKey,
  );
  return {
    ...(last && { last: { at: last.at, confirmed: last.confirmed === 1 } }),
    sentSinceHandoff: last !== undefined && (handoff === undefined || last.at >= handoff.handed_at),
    handedOver: handoff !== undefined,
  };
}

/** The host's record in words for main; `when` gives a time as the reader should see it. */
export function outsideSendsWords(sends: OutsideSends, when: (at: string) => string): string {
  const { last } = sends;
  const unconfirmed = last?.confirmed === false ? ', and Gmail never confirmed it' : '';
  if (sends.sentSinceHandoff && last) return `The host last sent an outside email here ${when(last.at)}${unconfirmed}.`;
  if (!last) return 'The host has sent no outside email in this thread.';
  return `The host has sent no outside email here since your latest handoff; the last went out ${when(last.at)}${unconfirmed}.`;
}
