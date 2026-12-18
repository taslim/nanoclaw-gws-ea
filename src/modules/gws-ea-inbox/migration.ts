import path from 'node:path';

import type { ModuleMigration } from '../../db/migrations/index.js';

/*
 * Both live assistants applied an earlier form of `create-inbox` and
 * `email-channel`, along with the meetings store's three migrations, which
 * built an earlier release's threads and meetings and then moved them into
 * the thread map (testing/earlier-chain.ts). The runner skips a name already
 * applied and ignores one it no longer registers, so each body below builds
 * only today's tables, for a fresh install. migration.test.ts checks that a
 * fresh install has the schema of an install updated from that chain.
 */

/**
 * The inbox's own state. No mail body is stored: a message is kept by its
 * Gmail id and read again when it is routed.
 *
 * - `gws_ea_inbox_state`: the wiring and destination policies pin both email
 *   messaging groups by the ids stored here.
 * - `gws_ea_inbox_messages`: each Gmail message seen, with its routing outcome
 *   once settled and its failed attempts until then, so a message routes once.
 * - `gws_ea_inbox_sender_counts`: messages per sender per hour.
 * - `gws_ea_inbox_calendars`: the principal's calendars in the assistant's
 *   calendar list, free/busy only or not.
 */
export const gwsEaInboxMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-inbox:create-inbox',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_inbox_state (
        singleton                     INTEGER PRIMARY KEY CHECK (singleton = 1),
        messaging_group_id            TEXT REFERENCES messaging_groups(id) ON DELETE SET NULL,
        history_id                    TEXT,
        health                        TEXT NOT NULL CHECK (health IN ('healthy', 'unhealthy')),
        health_reason                 TEXT,
        health_since                  TEXT,
        consecutive_failures          INTEGER NOT NULL CHECK (consecutive_failures >= 0),
        unhealthy_notified_at         TEXT,
        last_success_at               TEXT,
        calendar_sync                 TEXT NOT NULL CHECK (calendar_sync IN ('unknown', 'ok', 'failing')),
        calendar_sync_reason          TEXT,
        principal_messaging_group_id  TEXT REFERENCES messaging_groups(id) ON DELETE SET NULL
      );
      INSERT INTO gws_ea_inbox_state (singleton, health, consecutive_failures, calendar_sync)
        VALUES (1, 'healthy', 0, 'unknown');

      CREATE TABLE gws_ea_inbox_messages (
        gmail_message_id  TEXT PRIMARY KEY,
        outcome           TEXT,
        attempts          INTEGER NOT NULL CHECK (attempts >= 0),
        first_seen_at     TEXT NOT NULL,
        settled_at        TEXT
      );

      CREATE TABLE gws_ea_inbox_sender_counts (
        sender        TEXT NOT NULL,
        window_start  TEXT NOT NULL,
        count         INTEGER NOT NULL CHECK (count >= 0),
        PRIMARY KEY (sender, window_start)
      );

      CREATE TABLE gws_ea_inbox_calendars (
        calendar_id  TEXT PRIMARY KEY,
        applied_at   TEXT NOT NULL
      );
    `);
  },
};

/**
 * The thread map: every table keyed to an email thread.
 *
 * - `gws_ea_threads`: each thread's stable `mail-…` key and its Gmail thread,
 *   which a thread `main` hands over gains on its first send, and the
 *   calendar its bookings go on when `main` named one.
 * - `gws_ea_thread_messages`: each message in the thread, in the order the
 *   thread learned of it, with its side (`principal` when only the principal
 *   and the assistant can read it, `outside` otherwise), its Gmail id, and
 *   its Message-ID. A message known only by its Message-ID has no Gmail id.
 * - `gws_ea_thread_addresses`: each address the thread's messages carried,
 *   each one an outside sender wrote in their own words, and each one `main`
 *   named, recorded once for each way it came.
 * - `gws_ea_thread_files`: each file `main` handed over for the thread, by
 *   its SHA-256, with its name and the host's staged copy, by its place in
 *   the data directory.
 * - `gws_ea_thread_sends`: a send between allocating its Message-ID and
 *   delivery recording it, per thread and side, so a retry finds what Gmail
 *   may already hold.
 * - `gws_ea_thread_bookings`: each event the thread booked, which it alone
 *   may move or cancel.
 */
export const gwsEaInboxEmailChannelMigration: ModuleMigration = {
  version: 2,
  name: 'module:gws-ea-inbox:email-channel',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_threads (
        thread_key       TEXT PRIMARY KEY CHECK (thread_key LIKE 'mail-%'),
        gmail_thread_id  TEXT UNIQUE CHECK (gmail_thread_id <> ''),
        booking_calendar_id  TEXT CHECK (booking_calendar_id <> ''),
        created_at       TEXT NOT NULL
      );

      CREATE TABLE gws_ea_thread_messages (
        thread_key        TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        position          INTEGER NOT NULL CHECK (position > 0),
        side              TEXT NOT NULL CHECK (side IN ('principal', 'outside')),
        gmail_message_id  TEXT UNIQUE CHECK (gmail_message_id <> ''),
        rfc_message_id    TEXT CHECK (rfc_message_id <> ''),
        recorded_at       TEXT NOT NULL,
        PRIMARY KEY (thread_key, position),
        CHECK (gmail_message_id IS NOT NULL OR rfc_message_id IS NOT NULL)
      );
      CREATE INDEX idx_gws_ea_thread_messages_rfc ON gws_ea_thread_messages (rfc_message_id);

      CREATE TABLE gws_ea_thread_addresses (
        thread_key   TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        address      TEXT NOT NULL CHECK (address <> '' AND address = lower(address)),
        source       TEXT NOT NULL CHECK (source IN ('message', 'written', 'main')),
        recorded_at  TEXT NOT NULL,
        PRIMARY KEY (thread_key, address, source)
      );

      CREATE TABLE gws_ea_thread_files (
        thread_key  TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        sha256      TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 = lower(sha256)),
        file_name   TEXT NOT NULL CHECK (file_name <> ''),
        host_path   TEXT NOT NULL CHECK (host_path <> ''),
        handed_at   TEXT NOT NULL,
        PRIMARY KEY (thread_key, sha256)
      );

      CREATE TABLE gws_ea_thread_sends (
        id                TEXT PRIMARY KEY,
        thread_key        TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        side              TEXT NOT NULL CHECK (side IN ('principal', 'outside')),
        content_hash      TEXT NOT NULL,
        rfc_message_id    TEXT NOT NULL UNIQUE,
        state             TEXT NOT NULL CHECK (state IN ('pending', 'sent')),
        gmail_message_id  TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        CHECK ((state = 'sent') = (gmail_message_id IS NOT NULL))
      );
      CREATE INDEX idx_gws_ea_thread_sends_content ON gws_ea_thread_sends (thread_key, side, content_hash);

      CREATE TABLE gws_ea_thread_bookings (
        thread_key   TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        calendar_id  TEXT NOT NULL CHECK (calendar_id <> ''),
        event_id     TEXT NOT NULL CHECK (event_id <> ''),
        booked_at    TEXT NOT NULL,
        PRIMARY KEY (calendar_id, event_id)
      );
      CREATE INDEX idx_gws_ea_thread_bookings_thread ON gws_ea_thread_bookings (thread_key);
    `);
  },
};

/**
 * Offering a time no longer reserves it, so the holds the earlier chain's
 * `email-channel` recorded per thread go. A fresh install never had them.
 */
export const gwsEaInboxDropThreadHoldsMigration: ModuleMigration = {
  version: 3,
  name: 'module:gws-ea-inbox:drop-thread-holds',
  async up(db) {
    await db.exec('DROP TABLE IF EXISTS gws_ea_thread_holds');
  },
};

/** Where an earlier release's absolute path to a handed file entered its data directory. */
const EARLIER_DATA_DIR = '/data/';
const EARLIER_SESSIONS = `${EARLIER_DATA_DIR}v2-sessions/`;

/**
 * A handed file's copy is recorded by its place in the data directory
 * (thread-map.ts). Earlier releases recorded its absolute path, through the
 * checkout they ran from, which the move to release folders leaves behind:
 * each such path keeps its part from its last `v2-sessions/` on. Any other
 * path stays as it was.
 */
export const gwsEaInboxRelativeFilePathsMigration: ModuleMigration = {
  version: 4,
  name: 'module:gws-ea-inbox:relative-file-paths',
  async up(db) {
    const files = await db.all<{ thread_key: string; sha256: string; host_path: string }>(
      'SELECT thread_key, sha256, host_path FROM gws_ea_thread_files',
    );
    for (const file of files) {
      const at = file.host_path.lastIndexOf(EARLIER_SESSIONS);
      if (!path.isAbsolute(file.host_path) || at === -1) continue;
      await db.run(
        'UPDATE gws_ea_thread_files SET host_path = ? WHERE thread_key = ? AND sha256 = ?',
        file.host_path.slice(at + EARLIER_DATA_DIR.length),
        file.thread_key,
        file.sha256,
      );
    }
  },
};

/**
 * Unsigned mail in the principal's name: one row for each listed address and
 * reason the principal was told of, written before they are told and removed
 * when Gmail next verifies mail from that address. Each failure is told once,
 * and a new one after verified mail is told again.
 */
export const gwsEaInboxUnsignedNoticesMigration: ModuleMigration = {
  version: 5,
  name: 'module:gws-ea-inbox:unsigned-notices',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_inbox_unsigned_notices (
        address      TEXT NOT NULL CHECK (address <> '' AND address = lower(address)),
        reason       TEXT NOT NULL CHECK (reason <> ''),
        notified_at  TEXT NOT NULL,
        PRIMARY KEY (address, reason)
      );
    `);
  },
};

/**
 * What the assistant can do with each principal address's main calendar, as
 * the calendar poll last read it from Google: one row per listed address,
 * written by the poll alone, from its first reading until the address is
 * removed. `told_access` stays above a drop until main is told of it.
 */
export const gwsEaInboxCalendarAccessMigration: ModuleMigration = {
  version: 6,
  name: 'module:gws-ea-inbox:calendar-access',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_inbox_calendar_access (
        address      TEXT PRIMARY KEY CHECK (address <> '' AND address = lower(address)),
        calendar_id  TEXT CHECK (calendar_id <> ''),
        access       TEXT NOT NULL CHECK (access IN ('bookable', 'readable', 'free-busy', 'none')),
        host_added   INTEGER NOT NULL CHECK (host_added IN (0, 1)),
        checked_at   TEXT NOT NULL,
        changed_at   TEXT NOT NULL,
        told_access  TEXT NOT NULL CHECK (told_access IN ('bookable', 'readable', 'free-busy', 'none')),
        CHECK (host_added = 0 OR calendar_id IS NOT NULL)
      );
    `);
  },
};

/**
 * The account the agent working a thread last left on it, with when it left
 * it. Each account replaces the one before, and a thread has none until its
 * agent leaves one.
 */
export const gwsEaInboxThreadAccountsMigration: ModuleMigration = {
  version: 7,
  name: 'module:gws-ea-inbox:thread-accounts',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_threads ADD COLUMN account TEXT CHECK (account <> '');
      ALTER TABLE gws_ea_threads ADD COLUMN account_at TEXT CHECK ((account IS NULL) = (account_at IS NULL));
    `);
  },
};

/**
 * Where `main` placed each thread, and whether it handed the thread over to
 * `external-email`, which reads the thread's mail only once it has; until
 * then each email waits, held.
 *
 * - `placement`: `unplaced` until main places it, in an open matter
 *   (`matter`), or `nowhere`, which is also where a thread is left once its
 *   matter closes. A thread is never handed over before main places it.
 * - `released`: main handed it over. A thread main starts is placed and
 *   handed over as it begins, and every thread an earlier release had was
 *   already external-email's.
 * - `placement_note`: the note that last asked main to place it, so the host
 *   asks again only once main has read that one.
 */
export const gwsEaInboxThreadPlacementMigration: ModuleMigration = {
  version: 8,
  name: 'module:gws-ea-inbox:thread-placement',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_threads ADD COLUMN placement TEXT NOT NULL DEFAULT 'unplaced'
        CHECK (placement IN ('unplaced', 'matter', 'nowhere'));
      ALTER TABLE gws_ea_threads ADD COLUMN released INTEGER NOT NULL DEFAULT 0
        CHECK (released IN (0, 1) AND (released = 0 OR placement <> 'unplaced'));
      ALTER TABLE gws_ea_threads ADD COLUMN placement_note TEXT CHECK (placement_note <> '');
      UPDATE gws_ea_threads SET placement = 'nowhere', released = 1;
    `);
  },
};

/**
 * Whether a recorded thread message arrived from outside or was sent by the
 * assistant. Lets the bridge tell whether the assistant's latest outbound
 * email on a thread is still awaiting a reply.
 */
export const gwsEaInboxMessageOriginMigration: ModuleMigration = {
  version: 9,
  name: 'module:gws-ea-inbox:message-origin',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_thread_messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'received'
        CHECK (origin IN ('received', 'sent'));
      UPDATE gws_ea_thread_messages
         SET origin = 'sent'
       WHERE EXISTS (
         SELECT 1 FROM gws_ea_thread_sends s
          WHERE s.thread_key = gws_ea_thread_messages.thread_key
            AND s.side = gws_ea_thread_messages.side
            AND s.state = 'sent'
            AND (
              (gws_ea_thread_messages.gmail_message_id IS NOT NULL AND s.gmail_message_id = gws_ea_thread_messages.gmail_message_id)
              OR (gws_ea_thread_messages.rfc_message_id IS NOT NULL AND s.rfc_message_id = gws_ea_thread_messages.rfc_message_id)
            )
       );
    `);
  },
};

/** A refused forward still owns its request. Extend the state constraint without losing pending or sent mail. */
export const gwsEaInboxRefusedSendsMigration: ModuleMigration = {
  version: 11,
  name: 'module:gws-ea-inbox:refused-sends',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_thread_sends_new (
        id                TEXT PRIMARY KEY,
        thread_key        TEXT NOT NULL REFERENCES gws_ea_threads(thread_key) ON DELETE CASCADE,
        side              TEXT NOT NULL CHECK (side IN ('principal', 'outside')),
        content_hash      TEXT NOT NULL,
        rfc_message_id    TEXT NOT NULL UNIQUE,
        state             TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'refused')),
        gmail_message_id  TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        CHECK ((state = 'sent') = (gmail_message_id IS NOT NULL))
      );
      INSERT INTO gws_ea_thread_sends_new
        SELECT id, thread_key, side, content_hash, rfc_message_id, state, gmail_message_id, created_at, updated_at
        FROM gws_ea_thread_sends;
      DROP TABLE gws_ea_thread_sends;
      ALTER TABLE gws_ea_thread_sends_new RENAME TO gws_ea_thread_sends;
      CREATE INDEX idx_gws_ea_thread_sends_content ON gws_ea_thread_sends (thread_key, side, content_hash);
    `);
  },
};
