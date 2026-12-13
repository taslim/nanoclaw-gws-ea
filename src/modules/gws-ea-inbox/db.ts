/**
 * The inbox's own tables (migration.ts); the thread map has its own module
 * (thread-map.ts). Every timestamp is passed in as an ISO string; SQL never
 * reads the clock.
 */
import { getDb } from '../../db/connection.js';
import type { PrincipalRefusal } from './authentication.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface InboxState {
  /** The inbox's messaging group (`email:inbox`), wired to `external-email`. */
  readonly messaging_group_id: string | null;
  /** The principal's own email conversation (`email:principal`), wired to `main`. */
  readonly principal_messaging_group_id: string | null;
  readonly history_id: string | null;
  readonly health: 'healthy' | 'unhealthy';
  readonly health_reason: string | null;
  readonly health_since: string | null;
  readonly consecutive_failures: number;
  readonly unhealthy_notified_at: string | null;
  readonly last_success_at: string | null;
  readonly calendar_sync: 'unknown' | 'ok' | 'failing';
  readonly calendar_sync_reason: string | null;
}

export async function getInboxState(): Promise<InboxState> {
  const row = await getDb().get<InboxState>('SELECT * FROM gws_ea_inbox_state WHERE singleton = 1');
  if (!row) throw new Error('The inbox state row is missing');
  return row;
}

/** The email channel's two messaging groups, as the host stored them; null until it creates each, or without an inbox. */
export async function emailMessagingGroupIds(): Promise<{
  readonly inbox: string | null;
  readonly principal: string | null;
}> {
  if (!(await getDb().hasTable('gws_ea_inbox_state'))) return { inbox: null, principal: null };
  const state = await getInboxState();
  return { inbox: state.messaging_group_id, principal: state.principal_messaging_group_id };
}

export async function updateInboxState(updates: Partial<InboxState>): Promise<void> {
  const entries = Object.entries(updates).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return;
  const assignments = entries.map(([key]) => `${key} = @${key}`).join(', ');
  await getDb().run(
    `UPDATE gws_ea_inbox_state SET ${assignments} WHERE singleton = 1`,
    Object.fromEntries(entries.map(([key, value]) => [key, value])),
  );
}

// ---------------------------------------------------------------------------
// Messages seen
// ---------------------------------------------------------------------------

export async function isSettled(gmailMessageId: string): Promise<boolean> {
  const row = await getDb().get<{ settled_at: string | null }>(
    'SELECT settled_at FROM gws_ea_inbox_messages WHERE gmail_message_id = ?',
    gmailMessageId,
  );
  return row?.settled_at !== undefined && row.settled_at !== null;
}

/**
 * Ordinary messages routing has not settled: each failed an attempt, or an
 * update left it to route again. Oldest first.
 */
export async function unsettledMessages(): Promise<string[]> {
  const rows = await getDb().all<{ gmail_message_id: string }>(
    `SELECT gmail_message_id FROM gws_ea_inbox_messages
      WHERE settled_at IS NULL AND (outcome IS NULL OR outcome <> ?)
      ORDER BY first_seen_at, gmail_message_id`,
    'browser-sign-in',
  );
  return rows.map((row) => row.gmail_message_id);
}

/** Persist ownership before dispatch, so claim expiry or restart cannot turn credentials into ordinary mail. */
export async function reserveSignInMessage(gmailMessageId: string, at: string): Promise<void> {
  await getDb().run(
    `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
       VALUES (?, ?, 0, ?, NULL)
       ON CONFLICT (gmail_message_id) DO UPDATE SET outcome = excluded.outcome`,
    gmailMessageId,
    'browser-sign-in',
    at,
  );
}

export async function reservedSignInMailIds(): Promise<string[]> {
  const rows = await getDb().all<{ gmail_message_id: string }>(
    'SELECT gmail_message_id FROM gws_ea_inbox_messages WHERE outcome = ? AND settled_at IS NULL ORDER BY first_seen_at, gmail_message_id',
    'browser-sign-in',
  );
  return rows.map((row) => row.gmail_message_id);
}

export async function isReservedSignInMail(gmailMessageId: string): Promise<boolean> {
  const row = await getDb().get<{ outcome: string | null }>(
    'SELECT outcome FROM gws_ea_inbox_messages WHERE gmail_message_id = ?',
    gmailMessageId,
  );
  return row?.outcome === 'browser-sign-in';
}

export type RouteOutcome =
  | 'own'
  | 'browser-sign-in'
  | 'private-receipt'
  | 'calendar-unreadable'
  | 'calendar-not-principal'
  | 'calendar-own-change'
  | 'forged-calendar-notification'
  | 'workspace-unreadable'
  | 'forged-workspace-notification'
  | 'automated'
  | 'principal'
  | 'outside'
  | 'rate-limited'
  | 'gone'
  | 'not-in-inbox'
  | 'calendar-note'
  | 'workspace-note'
  | 'bounce-note'
  | 'set-aside';

const BOUNCE_ADMITTED_OUTCOME = 'bounce-admitted';
const BOUNCE_BATCH_PREFIX = 'bounce-batch:';

/** Its routing attempts end here. */
export async function settleMessage(gmailMessageId: string, outcome: RouteOutcome, at: string): Promise<void> {
  await getDb().run(
    `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
       VALUES (?, ?, 0, ?, ?)
       ON CONFLICT (gmail_message_id) DO UPDATE
          SET outcome = excluded.outcome, settled_at = excluded.settled_at, attempts = 0`,
    gmailMessageId,
    outcome,
    at,
    at,
  );
}

/** Settles a whole batch atomically so a transient error cannot leave a batch half-settled. */
export async function settleMessages(
  gmailMessageIds: readonly string[],
  outcome: RouteOutcome,
  at: string,
): Promise<void> {
  if (gmailMessageIds.length === 0) return;
  const db = getDb();
  await db.transaction(async () => {
    for (const gmailMessageId of gmailMessageIds) {
      await db.run(
        `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
           VALUES (?, ?, 0, ?, ?)
           ON CONFLICT (gmail_message_id) DO UPDATE
              SET outcome = excluded.outcome, settled_at = excluded.settled_at, attempts = 0`,
        gmailMessageId,
        outcome,
        at,
        at,
      );
    }
  });
}

/**
 * Freezes a durable batch key per unsettled bounce message before writing the
 * waking note, reusing any already-assigned key so partial settlement or
 * disappearing messages on retry still target the original note id.
 */
export async function assignBounceBatchKeys(
  gmailMessageIds: readonly string[],
  computeKey: (ids: readonly string[]) => string,
  at: string,
): Promise<ReadonlyMap<string, string>> {
  const db = getDb();
  return db.transaction(async () => {
    const assigned = new Map<string, string>();
    const unassigned: string[] = [];
    for (const id of gmailMessageIds) {
      const row = await db.get<{ outcome: string | null }>(
        'SELECT outcome FROM gws_ea_inbox_messages WHERE gmail_message_id = ?',
        id,
      );
      if (row?.outcome !== undefined && row.outcome !== null && row.outcome.startsWith(BOUNCE_BATCH_PREFIX)) {
        assigned.set(id, row.outcome.slice(BOUNCE_BATCH_PREFIX.length));
      } else {
        unassigned.push(id);
      }
    }
    if (unassigned.length > 0) {
      const key = computeKey(unassigned);
      const outcome = `${BOUNCE_BATCH_PREFIX}${key}`;
      for (const id of unassigned) {
        await db.run(
          `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
             VALUES (?, ?, 0, ?, NULL)
             ON CONFLICT (gmail_message_id) DO UPDATE SET outcome = excluded.outcome`,
          id,
          outcome,
          at,
        );
        assigned.set(id, key);
      }
    }
    return assigned;
  });
}

/** Remaining unsettled message IDs assigned to a frozen bounce batch key. */
export async function unsettledBounceBatchMembers(key: string): Promise<string[]> {
  const rows = await getDb().all<{ gmail_message_id: string }>(
    'SELECT gmail_message_id FROM gws_ea_inbox_messages WHERE settled_at IS NULL AND outcome = ?',
    `${BOUNCE_BATCH_PREFIX}${key}`,
  );
  return rows.map((row) => row.gmail_message_id);
}

export async function recordFailedAttempt(gmailMessageId: string, at: string): Promise<number> {
  const db = getDb();
  await db.run(
    `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
       VALUES (?, NULL, 1, ?, NULL)
       ON CONFLICT (gmail_message_id) DO UPDATE SET attempts = gws_ea_inbox_messages.attempts + 1`,
    gmailMessageId,
    at,
  );
  const row = await db.get<{ attempts: number }>(
    'SELECT attempts FROM gws_ea_inbox_messages WHERE gmail_message_id = ?',
    gmailMessageId,
  );
  return row?.attempts ?? 1;
}

export async function pruneSettledMessages(before: string): Promise<void> {
  await getDb().run('DELETE FROM gws_ea_inbox_messages WHERE settled_at IS NOT NULL AND settled_at < ?', before);
}

// ---------------------------------------------------------------------------
// Per-sender rate
// ---------------------------------------------------------------------------

export async function countSenderMessage(sender: string, windowStart: string): Promise<number> {
  const db = getDb();
  await db.run(
    `INSERT INTO gws_ea_inbox_sender_counts (sender, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (sender, window_start) DO UPDATE SET count = gws_ea_inbox_sender_counts.count + 1`,
    sender,
    windowStart,
  );
  const row = await db.get<{ count: number }>(
    'SELECT count FROM gws_ea_inbox_sender_counts WHERE sender = ? AND window_start = ?',
    sender,
    windowStart,
  );
  return row?.count ?? 1;
}

/**
 * Atomically checks and reserves all applicable bounce rate-limit quotas for
 * one Gmail message. Returns the first blocking quota key (incrementing no
 * counters) when any key is already at or above `limit`, or undefined when
 * admitted. Re-running on an already-admitted message consumes no extra quota.
 */
export async function admitBounceRateLimit(input: {
  readonly gmailMessageId: string;
  readonly keys: readonly string[];
  readonly windowStart: string;
  readonly at: string;
  readonly limit: number;
}): Promise<string | undefined> {
  const db = getDb();
  return db.transaction(async () => {
    const existing = await db.get<{ outcome: string | null }>(
      'SELECT outcome FROM gws_ea_inbox_messages WHERE gmail_message_id = ?',
      input.gmailMessageId,
    );
    if (
      existing?.outcome === BOUNCE_ADMITTED_OUTCOME ||
      (existing?.outcome !== undefined && existing.outcome !== null && existing.outcome.startsWith(BOUNCE_BATCH_PREFIX))
    ) {
      return undefined;
    }
    for (const key of input.keys) {
      const row = await db.get<{ count: number }>(
        'SELECT count FROM gws_ea_inbox_sender_counts WHERE sender = ? AND window_start = ?',
        key,
        input.windowStart,
      );
      if ((row?.count ?? 0) >= input.limit) return key;
    }
    for (const key of input.keys) {
      await db.run(
        `INSERT INTO gws_ea_inbox_sender_counts (sender, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (sender, window_start) DO UPDATE SET count = gws_ea_inbox_sender_counts.count + 1`,
        key,
        input.windowStart,
      );
    }
    await db.run(
      `INSERT INTO gws_ea_inbox_messages (gmail_message_id, outcome, attempts, first_seen_at, settled_at)
         VALUES (?, ?, 0, ?, NULL)
         ON CONFLICT (gmail_message_id) DO UPDATE SET outcome = excluded.outcome`,
      input.gmailMessageId,
      BOUNCE_ADMITTED_OUTCOME,
      input.at,
    );
    return undefined;
  });
}

export async function pruneSenderCounts(before: string): Promise<void> {
  await getDb().run('DELETE FROM gws_ea_inbox_sender_counts WHERE window_start < ?', before);
}

// ---------------------------------------------------------------------------
// The principal's calendars
// ---------------------------------------------------------------------------

export async function listPrincipalCalendars(): Promise<string[]> {
  const rows = await getDb().all<{ calendar_id: string }>('SELECT calendar_id FROM gws_ea_inbox_calendars');
  return rows.map((row) => row.calendar_id);
}

export async function replacePrincipalCalendars(calendarIds: readonly string[], at: string): Promise<void> {
  const db = getDb();
  await db.transaction(async () => {
    const kept = new Set(calendarIds);
    for (const existing of await listPrincipalCalendars()) {
      if (!kept.has(existing)) await db.run('DELETE FROM gws_ea_inbox_calendars WHERE calendar_id = ?', existing);
    }
    for (const id of calendarIds) {
      await db.run(
        'INSERT INTO gws_ea_inbox_calendars (calendar_id, applied_at) VALUES (?, ?) ON CONFLICT (calendar_id) DO NOTHING',
        id,
        at,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Each principal address's calendar
// ---------------------------------------------------------------------------

/**
 * What the assistant can do with a principal address's main calendar, by
 * Google's access role for it in the assistant's calendar list: book on it
 * (`owner`, `writer`, or `writerWithoutPrivateAccess`), read its events
 * (`reader`), see only when it is busy (`freeBusyReader`), or nothing,
 * because it is not shared with the assistant, not in its list, or shared
 * with a role the host does not know.
 */
export type CalendarAccess = 'bookable' | 'readable' | 'free-busy' | 'none';

export interface CalendarAccessRecord {
  /** The address as the principal listed it. */
  readonly address: string;
  /** Google's id for the calendar while it is in the assistant's list; null while it is not. */
  readonly calendarId: string | null;
  readonly access: CalendarAccess;
  /** Whether the host put the calendar in the list: only then does it take it out. */
  readonly hostAdded: boolean;
  /** When Google last answered for it. */
  readonly checkedAt: string;
  readonly changedAt: string;
  /** The access main is taken to know: the first reading and every rise, and a drop once main is told of it. */
  readonly toldAccess: CalendarAccess;
}

interface CalendarAccessRow {
  readonly address: string;
  readonly calendar_id: string | null;
  readonly access: CalendarAccess;
  readonly host_added: number;
  readonly checked_at: string;
  readonly changed_at: string;
  readonly told_access: CalendarAccess;
}

export async function listCalendarAccess(): Promise<CalendarAccessRecord[]> {
  const rows = await getDb().all<CalendarAccessRow>('SELECT * FROM gws_ea_inbox_calendar_access ORDER BY address');
  return rows.map((row) => ({
    address: row.address,
    calendarId: row.calendar_id,
    access: row.access,
    hostAdded: row.host_added === 1,
    checkedAt: row.checked_at,
    changedAt: row.changed_at,
    toldAccess: row.told_access,
  }));
}

/**
 * What the assistant can do with the calendar `calendarId`, as the calendar
 * poll last recorded it for the principal address it belongs to; undefined
 * when no address's record names it, as for a secondary calendar, or one no
 * longer in the assistant's list.
 */
export async function calendarAccessOf(calendarId: string): Promise<CalendarAccess | undefined> {
  if (!(await getDb().hasTable('gws_ea_inbox_calendar_access'))) return undefined;
  const row = await getDb().get<{ access: CalendarAccess }>(
    'SELECT access FROM gws_ea_inbox_calendar_access WHERE lower(calendar_id) = ? LIMIT 1',
    calendarId.toLowerCase(),
  );
  return row?.access;
}

export async function recordCalendarAccess(record: CalendarAccessRecord): Promise<void> {
  await getDb().run(
    `INSERT INTO gws_ea_inbox_calendar_access
       (address, calendar_id, access, host_added, checked_at, changed_at, told_access)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (address) DO UPDATE
          SET calendar_id = excluded.calendar_id, access = excluded.access, host_added = excluded.host_added,
              checked_at = excluded.checked_at, changed_at = excluded.changed_at, told_access = excluded.told_access`,
    record.address,
    record.calendarId,
    record.access,
    record.hostAdded ? 1 : 0,
    record.checkedAt,
    record.changedAt,
    record.toldAccess,
  );
}

/** Main was told that `address`'s calendar access dropped to `access`. */
export async function recordToldCalendarAccess(address: string, access: CalendarAccess): Promise<void> {
  await getDb().run('UPDATE gws_ea_inbox_calendar_access SET told_access = ? WHERE address = ?', access, address);
}

export async function deleteCalendarAccess(address: string): Promise<void> {
  await getDb().run('DELETE FROM gws_ea_inbox_calendar_access WHERE address = ?', address);
}

export interface AddressCalendarAccess {
  readonly address: string;
  /** `unchecked` until the calendar poll first reads it. */
  readonly access: CalendarAccess | 'unchecked';
  /** When Google last answered for it; null while unchecked. */
  readonly checkedAt: string | null;
}

/**
 * As the calendar poll last read it, from the store alone, never Google, so
 * every reader sees the same facts. Without the inbox's tables, every address
 * is unchecked.
 */
export async function principalCalendarAccess(listed: readonly string[]): Promise<AddressCalendarAccess[]> {
  const records = (await getDb().hasTable('gws_ea_inbox_calendar_access')) ? await listCalendarAccess() : [];
  const byAddress = new Map(records.map((record) => [record.address, record]));
  return listed.map((address) => {
    const record = byAddress.get(address);
    return record === undefined
      ? { address, access: 'unchecked', checkedAt: null }
      : { address, access: record.access, checkedAt: record.checkedAt };
  });
}

// ---------------------------------------------------------------------------
// Unsigned mail in the principal's name
// ---------------------------------------------------------------------------

/**
 * Record that the principal is told of unsigned mail from `address`, as they
 * listed it, for `reason`. True when the record is new and they are to be
 * told; false when they already were.
 */
export async function recordUnsignedNotice(address: string, reason: PrincipalRefusal, at: string): Promise<boolean> {
  const result = await getDb().run(
    `INSERT INTO gws_ea_inbox_unsigned_notices (address, reason, notified_at) VALUES (?, ?, ?)
       ON CONFLICT (address, reason) DO NOTHING`,
    address,
    reason,
    at,
  );
  return result.changes > 0;
}

/** Gmail verified mail from `address`, as listed: the next failure from it is told again. */
export async function clearUnsignedNotices(address: string): Promise<void> {
  await getDb().run('DELETE FROM gws_ea_inbox_unsigned_notices WHERE address = ?', address);
}
