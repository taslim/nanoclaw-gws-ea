import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import { getRegisteredMigrations, runMigrations } from '../../db/migrations/index.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { browserLegacyCleanupMigration } from './migration.js';

const RETIRED_TABLES = [
  'gws_ea_browser_purchase_waiters',
  'gws_ea_browser_purchase_blocks',
  'gws_ea_browser_purchase_attempts',
  'gws_ea_browser_pending_commits',
  'gws_ea_browser_free_attempts',
  'gws_ea_browser_authorities',
  'gws_ea_browser_purchase_cards',
  'gws_ea_browser_reservation_bounds',
  'gws_ea_browser_guarantee_proposals',
  'gws_ea_browser_reservation_guarantees',
  'gws_ea_browser_consent_grants',
  'gws_ea_browser_consent_stops',
  'gws_ea_browser_watch_recipe_links',
  'gws_ea_browser_action_trace',
  'gws_ea_browser_recipes',
  'gws_ea_browser_incidents',
  'gws_ea_browser_challenge_stops',
  'gws_ea_browser_jobs',
] as const;

let root: string;
let db: SqliteDriver;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-db-migration-'));
  db = new SqliteDriver(new Database(path.join(root, 'db.sqlite')));
});

afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

describe('browserLegacyCleanupMigration & BrowserStore', () => {
  it('runs all migrations cleanly on a fresh DB, drops all 18 retired tables, and passes PRAGMA foreign_key_check', async () => {
    await runMigrations(db);
    for (const table of RETIRED_TABLES) {
      expect(await db.hasTable(table), table).toBe(false);
    }
    expect(await db.hasTable('gws_ea_browser_errands')).toBe(true);
    expect(await db.hasTable('gws_ea_browser_requests')).toBe(true);
    expect(await db.hasTable('gws_ea_browser_watches')).toBe(true);
    expect(await db.hasTable('gws_ea_browser_payment_intents')).toBe(true);
    const fkViolations = await db.all('PRAGMA foreign_key_check');
    expect(fkViolations).toEqual([]);
  });

  it('upgrades a populated DB with legacy watches, cancels legacy recipe/Resy watches with a principal notice, and drops retired tables cleanly', async () => {
    const now = '2026-12-13T10:00:00.000Z';
    const preCleanup = getRegisteredMigrations().filter((m) => m.name !== browserLegacyCleanupMigration.name);
    await runMigrations(db, preCleanup);

    await db.run(`INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('main', 'Main', 'main', ?)`, now);
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-legacy-1',
      threadId: 'thread-legacy-1',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Resy watch',
      goal: 'Watch table',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });

    // Seed one active Resy watch (retired) and one generic watch (preserved).
    await db.run(
      `INSERT INTO gws_ea_browser_watches
       (id, job_id, site, address, bounds_json, status, created_at, updated_at, next_check_at)
       VALUES
       ('watch-resy-1', 'errand-legacy-1', 'resy.com', 'https://resy.com/cities/ny/venue', '{}', 'armed', ?, ?, ?),
       ('watch-generic-1', 'errand-legacy-1', 'tickets.example', 'https://tickets.example/show', '{}', 'armed', ?, ?, ?)`,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    await browserLegacyCleanupMigration.up(db);

    for (const table of RETIRED_TABLES) {
      expect(await db.hasTable(table), table).toBe(false);
    }
    const resyWatch = await db.get<{ status: string }>(
      "SELECT status FROM gws_ea_browser_watches WHERE id = 'watch-resy-1'",
    );
    const genericWatch = await db.get<{ status: string }>(
      "SELECT status FROM gws_ea_browser_watches WHERE id = 'watch-generic-1'",
    );
    expect(resyWatch?.status).toBe('cancelled');
    expect(genericWatch?.status).toBe('armed');

    const notice = await db.get<{ event_key: string; outcome_json: string }>(
      "SELECT event_key, outcome_json FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-resy-1'",
    );
    expect(notice?.event_key).toBe('legacy_watch_upgrade_cancelled');
    expect(notice?.outcome_json).toContain('legacy_watch_retired');

    const store = new BrowserStore(db);
    expect(await store.getJob('errand-legacy-1')).toMatchObject({
      id: 'errand-legacy-1',
      thread_id: 'thread-legacy-1',
      cancelled: 0,
    });
    expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
