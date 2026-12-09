import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import { BrowserStore } from './db.js';
import { browserTakeoverMigration, browserTakeoverStopKindMigration } from './migration.js';

let root: string;
let db: SqliteDriver;
let store: BrowserStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-db-hold-'));
  db = new SqliteDriver(new Database(path.join(root, 'db.sqlite')));
  await db.exec(`
    CREATE TABLE gws_ea_browser_jobs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE,
      browser_session_id TEXT NOT NULL UNIQUE,
      source_agent_group_id TEXT NOT NULL,
      cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
    VALUES ('job-1', 'job-1', 'sess-1', 'main', 0, '2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.000Z');
  `);
  store = new BrowserStore(db);
});

afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

describe('BrowserStore.hasTakeoverPageHold', () => {
  it('returns false when the challenge stops table does not exist yet', async () => {
    expect(await store.hasTakeoverPageHold('job-1')).toBe(false);
  });

  it('holds the page during active takeover and post-handback/expiry grace, and releases on cancel or expiry', async () => {
    await browserTakeoverMigration.up(db);
    await browserTakeoverStopKindMigration.up(db);
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const graceEnd = new Date(t0.getTime() + 120_000).toISOString();

    await db.run(
      `INSERT INTO gws_ea_browser_challenge_stops
       (id, job_id, site, url, fallback_url, document_loader, status, takeover_id, leased_sites_json, created_at, activated_at, expires_at)
       VALUES ('stop-1', 'job-1', 'shop.example', 'https://shop.example/c', 'https://shop.example/c', 'l1', 'active', 'tok-1', '["shop.example"]', ?, ?, '2026-12-08T10:10:00.000Z')`,
      t0.toISOString(),
      t0.toISOString(),
    );
    expect(await store.hasTakeoverPageHold('job-1', t0)).toBe(true);

    // Non-grace terminal outcomes release the hold immediately.
    for (const status of ['open', 'unavailable', 'superseded', 'cancelled', 'withdrawn', 'disconnected'] as const) {
      await db.run(
        'UPDATE gws_ea_browser_challenge_stops SET status = ?, grace_until = ? WHERE id = ?',
        status,
        graceEnd,
        'stop-1',
      );
      expect(await store.hasTakeoverPageHold('job-1', t0)).toBe(false);
    }

    // handed_back and expired hold the page only while grace_until > now.
    for (const status of ['handed_back', 'expired'] as const) {
      await db.run(
        'UPDATE gws_ea_browser_challenge_stops SET status = ?, grace_until = ? WHERE id = ?',
        status,
        graceEnd,
        'stop-1',
      );
      expect(await store.hasTakeoverPageHold('job-1', new Date(t0.getTime() + 119_999))).toBe(true);
      expect(await store.hasTakeoverPageHold('job-1', new Date(t0.getTime() + 120_000))).toBe(false);
    }

    // Cancelled job never holds the page even if grace or active row remains.
    await db.run("UPDATE gws_ea_browser_jobs SET cancelled = 1 WHERE id = 'job-1'");
    await db.run("UPDATE gws_ea_browser_challenge_stops SET status = 'active' WHERE id = 'stop-1'");
    expect(await store.hasTakeoverPageHold('job-1', t0)).toBe(false);
  });
});
