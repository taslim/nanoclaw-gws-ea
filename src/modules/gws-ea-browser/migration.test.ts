import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import {
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserLegacyCleanupMigration,
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserQueueMigration,
} from './migration.js';

let root: string;
let db: SqliteDriver;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-migration-'));
  db = new SqliteDriver(new Database(path.join(root, 'migration.db')));
});

afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

describe('browserLegacyCleanupMigration', () => {
  it('inserts an unconfirmed payment intent for an unresolved legacy attempt by id even when another intent shares its authority_id', async () => {
    await db.exec(`
      CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      INSERT INTO agent_groups (id) VALUES ('main');
      INSERT INTO sessions (id) VALUES ('sess-1');
    `);
    await browserQueueMigration.up(db);
    await browserPurchaseMigration.up(db);
    await browserPaymentIntentsMigration.up(db);
    await browserErrandsMigration.up(db);
    await browserErrandFkRepointMigration.up(db);

    const at = '2026-12-10T10:00:00.000Z';
    const expiresAt = '2026-12-11T10:00:00.000Z';
    await db.run(
      `INSERT INTO gws_ea_browser_jobs
       (id, thread_id, browser_session_id, source_agent_group_id, created_at, updated_at)
       VALUES ('errand-1', 'thread-1', 'sess-1', 'main', ?, ?)`,
      at,
      at,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_errands
       (id, thread_id, browser_session_id, source_agent_group_id, title, goal, identity_context, mandate_json, created_at, updated_at)
       VALUES ('errand-1', 'thread-1', 'sess-1', 'main', 'Buy ticket', 'Book flight', 'principal', '{}', ?, ?)`,
      at,
      at,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_authorities
       (id, job_id, approval_id, kind, state, facts_json, bounds_json, exception_ids_json, attempt_id, expires_at, created_at)
       VALUES ('auth-shared', 'errand-1', 'appr-1', 'checkout', 'unknown', '{}', '{}', '[]', 'attempt-1', ?, ?)`,
      expiresAt,
      at,
    );
    // Pre-existing intent already referencing the same authority_id (e.g. an earlier aborted intent).
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents
       (id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state, cancel_requested, idempotency_key, authority_id, facts_json, bounds_json, surface_json, created_at, updated_at)
       VALUES ('existing-intent', 'errand-1', 'req-0', 1, 'shop.example', 'legacy', 'host_card', 'card', 'aborted', 0, 'idem-0', 'auth-shared', '{}', '{}', '{}', ?, ?)`,
      at,
      at,
    );
    // Unresolved legacy purchase attempt sharing that same authority_id.
    await db.run(
      `INSERT INTO gws_ea_browser_purchase_attempts
       (id, authority_id, job_id, site, facts_json, attempted_at, evidence_json)
       VALUES ('attempt-1', 'auth-shared', 'errand-1', 'shop.example', '{"amount":50}', ?, '{}')`,
      at,
    );

    await browserLegacyCleanupMigration.up(db);

    expect(await db.hasTable('gws_ea_browser_purchase_attempts')).toBe(false);
    const intents = await db.all<{ id: string; state: string; authority_id: string }>(
      'SELECT id, state, authority_id FROM gws_ea_browser_payment_intents ORDER BY id',
    );
    expect(intents).toEqual([
      { id: 'attempt-1', state: 'unconfirmed', authority_id: 'auth-shared' },
      { id: 'existing-intent', state: 'aborted', authority_id: 'auth-shared' },
    ]);

    const events = await db.all<{ id: string; payload_json: string }>(
      "SELECT id, payload_json FROM gws_ea_browser_errand_events WHERE kind = 'legacy_purchase_attempt_migrated' ORDER BY id",
    );
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload_json)).toMatchObject({
      attempt_id: 'attempt-1',
      payment_intent_id: 'attempt-1',
    });
  });
});
