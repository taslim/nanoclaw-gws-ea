import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import { ErrandControlCoordinator } from './errands.js';
import {
  browserConfirmationMigration,
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserHandbackMigration,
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

describe('browserConfirmationMigration', () => {
  it.each(['tied', 'backwards', 'only', 'open'] as const)(
    'never guesses the order of pre-upgrade grants (%s)',
    async (history) => {
      await db.exec(`
      CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      INSERT INTO agent_groups (id) VALUES ('main');
    `);
      await browserErrandsMigration.up(db);
      const at = new Date('2026-12-17T12:00:00Z');
      const deadline = new Date(at.getTime() + 60_000).toISOString();
      await db.run(
        `INSERT INTO gws_ea_browser_errands
      (id, thread_id, source_agent_group_id, title, goal, identity_context, mandate_json, controller, created_at, updated_at)
      VALUES('errand','thread','main','Book','Reserve seats','principal','{}',?,?,?)`,
        history === 'open' ? 'awaiting_decision' : 'agent',
        at.toISOString(),
        at.toISOString(),
      );
      const insert = (id: string, choice: 'Approve' | 'Deny' | null, date: Date) =>
        db.run(
          `INSERT INTO gws_ea_browser_decisions
         (id, errand_id, control_epoch, mandate_revision, kind, status, prompt_json, binding_json, answer_json, created_at, decided_at)
         VALUES(?, 'errand', 1, 1, 'judge_confirm', ?, '{}', ?, ?, ?, ?)`,
          id,
          choice ? 'answered' : 'open',
          JSON.stringify({ expires_at: deadline }),
          choice ? JSON.stringify({ choice }) : null,
          date.toISOString(),
          choice ? date.toISOString() : null,
        );
      await insert('dec-z', 'Approve', at);
      if (history !== 'only')
        await insert(
          'dec-a',
          history === 'open' ? null : 'Deny',
          new Date(at.getTime() - (history === 'backwards' ? 1000 : 0)),
        );
      await browserConfirmationMigration.up(db);
      const coordinator = new ErrandControlCoordinator(db);
      const latest = await coordinator.latestJudgeConfirmation('errand');
      expect(latest?.id).toBe(history === 'only' ? 'dec-z' : history === 'open' ? 'dec-a' : undefined);
      expect(await coordinator.consumeAnsweredJudgeConfirmDecision('dec-z', at)).toBe(history === 'only');
      if (history === 'tied' || history === 'backwards')
        expect((await coordinator.getDecision('dec-a'))?.answer_json).toBe('{"choice":"Deny"}');
    },
  );
});

describe('browserHandbackMigration', () => {
  it('preserves unresolved pre-upgrade actions without inventing delivery ids for ambiguous or completed handbacks', async () => {
    await db.exec(`
      CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      INSERT INTO agent_groups (id) VALUES ('main');
    `);
    await browserErrandsMigration.up(db);
    const at = '2026-12-14T00:00:00.000Z';
    // The old handback event predates the wake. Its presence cannot establish delivery.
    for (const state of ['reconciling', 'agent']) {
      const unresolved = state === 'reconciling';
      await db.run(
        `INSERT INTO gws_ea_browser_errands
        (id,thread_id,source_agent_group_id,title,goal,identity_context,mandate_json,controller,control_epoch,effect_state,effect_attempt_id,reconciliation_required,created_at,updated_at)
        VALUES(?,?,'main','Book','Check status','principal','{}',?,5,?,'attempt',?,?,?)`,
        state,
        state,
        state,
        unresolved ? 'unknown' : 'confirmed',
        unresolved ? 1 : 0,
        at,
        at,
      );
      await db.run(
        `INSERT INTO gws_ea_browser_errand_events
        (id,errand_id,control_epoch,kind,actor,payload_json,created_at)
        VALUES(?,?,5,'takeover_handed_back','principal','{"next_controller":"reconciling"}',?)`,
        state,
        state,
        at,
      );
    }
    await browserHandbackMigration.up(db);
    expect(
      await db.all(
        'SELECT controller,effect_state,effect_attempt_id,reconciliation_required,pending_handback_epoch,principal_touch_id FROM gws_ea_browser_errands ORDER BY id',
      ),
    ).toEqual([
      {
        controller: 'agent',
        effect_state: 'confirmed',
        effect_attempt_id: 'attempt',
        reconciliation_required: 0,
        pending_handback_epoch: null,
        principal_touch_id: null,
      },
      {
        controller: 'reconciling',
        effect_state: 'unknown',
        effect_attempt_id: 'attempt',
        reconciliation_required: 1,
        pending_handback_epoch: null,
        principal_touch_id: null,
      },
    ]);
  });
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
