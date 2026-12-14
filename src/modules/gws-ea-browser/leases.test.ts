import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import {
  hasActiveTakeoverOnSite,
  heldCredentialSites,
  heldTakeoverSites,
  SiteLeaseStore,
  takeoverSiteHeldByOther,
} from './leases.js';
import {
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { CredentialAttempts } from './credential-attempts.js';
import * as loginStores from './login-store.js';
import { testLoginStore } from './testing/login-store.js';

let root: string;
let db: SqliteDriver;
let leases: SiteLeaseStore;
let attempts: CredentialAttempts;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-leases-'));
  db = new SqliteDriver(new Database(path.join(root, 'leases.db')));
  await browserSiteLeasesMigration.up(db);
  await browserSiteLeasesProfileMigration.up(db);
  const fixture = testLoginStore(path.join(root, 'browser'));
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(fixture.store);
  attempts = new CredentialAttempts({ store: fixture.store });
  leases = new SiteLeaseStore(db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await db.close();
  await rm(root, { recursive: true, force: true });
});

describe('persistent browser site leases', () => {
  it('serializes a registrable domain within a profile, isolates assistant vs principal, and exempts ephemeral guest', async () => {
    expect(await leases.acquire('first', 'https://shop.example.co.uk/', 'principal')).toMatchObject({
      acquired: true,
      site: 'example.co.uk',
    });
    expect(await leases.acquire('second', 'https://www.example.co.uk/', 'principal')).toMatchObject({
      acquired: false,
      site: 'example.co.uk',
    });
    // Assistant profile holds an independent lease namespace on the exact same domain.
    expect(await leases.acquire('assistant-1', 'https://www.example.co.uk/', 'assistant')).toMatchObject({
      acquired: true,
      site: 'example.co.uk',
    });
    // Ephemeral guest contexts bypass persistent site leases completely.
    expect(await leases.acquire('guest-1', 'https://www.example.co.uk/', 'guest')).toMatchObject({
      acquired: true,
      site: 'example.co.uk',
    });
    expect(await leases.acquire('second', 'https://another.example/', 'principal')).toMatchObject({ acquired: true });
    expect(await leases.release('first', undefined, undefined, 'principal')).toEqual(['second']);
    expect(await leases.acquire('second', 'https://www.example.co.uk/', 'principal')).toMatchObject({ acquired: true });
  });
  it('releases idle leases when a job waits elsewhere but retains purchase holds', async () => {
    await leases.acquire('first', 'https://alpha.example/');
    await leases.acquire('first', 'https://purchase.example/');
    await leases.holdForPurchase('first', 'purchase.example');
    await leases.markIdle('first', 'alpha.example');
    expect(await leases.acquire('waiting', 'https://alpha.example/')).toMatchObject({ acquired: false });
    await leases.acquire('second', 'https://beta.example/');
    expect(await leases.acquire('first', 'https://beta.example/')).toMatchObject({
      acquired: false,
      releasedSites: ['alpha.example'],
      waitingJobs: ['waiting'],
    });
    expect(await leases.acquire('third', 'https://alpha.example/')).toMatchObject({ acquired: true });
    expect(await leases.acquire('third', 'https://purchase.example/')).toMatchObject({ acquired: false });
  });
  it('keeps held purchases and waiters through a host restart', async () => {
    await leases.acquire('first', 'https://shop.example/');
    await leases.holdForPurchase('first', 'shop.example');
    await leases.acquire('second', 'https://shop.example/');
    await db.close();
    db = new SqliteDriver(new Database(path.join(root, 'leases.db')));
    leases = new SiteLeaseStore(db);
    expect(await leases.acquire('third', 'https://shop.example/')).toMatchObject({ acquired: false });
    expect(await leases.release('first', 'shop.example')).toEqual(['second', 'third']);
  });
  it('does not let an unrelated job change a lease or release another job', async () => {
    await leases.acquire('first', 'https://shop.example/');
    await expect(leases.holdForPurchase('second', 'shop.example')).rejects.toThrow('not owned');
    await leases.acquire('second', 'https://shop.example/');
    expect(await leases.release('second')).toEqual([]);
    expect(await db.all('SELECT * FROM gws_ea_browser_site_waiters WHERE job_id = ?', 'second')).toEqual([]);
    expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: false });
  });

  it('releases an obsolete lease to its waiters when its last mutation predates retirement', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2026-01-01T00:00:00.000Z');
    await leases.acquire('first', 'https://shop.example/');
    await leases.acquire('second', 'https://shop.example/');

    expect(await leases.release('first', 'shop.example', '2026-01-01T00:00:01.000Z')).toEqual(['second']);
    expect(await leases.owned('first', 'shop.example')).toBe(false);
    expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: true });
  });

  it.each([
    ['reacquired', '2026-01-01T00:00:01.000Z'],
    ['reacquired', '2026-01-01T00:00:02.000Z'],
    ['marked idle', '2026-01-01T00:00:01.000Z'],
    ['marked idle', '2026-01-01T00:00:02.000Z'],
  ] as const)('keeps a lease %s at %s from historical cleanup, then permits normal release', async (mutation, at) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2026-01-01T00:00:00.000Z');
    await leases.acquire('first', 'https://shop.example/');
    await leases.acquire('second', 'https://shop.example/');
    vi.setSystemTime(at);
    if (mutation === 'reacquired') await leases.acquire('first', 'https://shop.example/');
    else await leases.markIdle('first', 'shop.example');

    expect(await leases.release('first', 'shop.example', '2026-01-01T00:00:01.000Z')).toEqual([]);
    expect(await leases.owned('first', 'shop.example')).toBe(true);
    expect(await db.all('SELECT job_id FROM gws_ea_browser_site_waiters')).toEqual([{ job_id: 'second' }]);
    expect(await leases.release('first', 'shop.example')).toEqual(['second']);
    expect(await leases.owned('first', 'shop.example')).toBe(false);
  });

  it.each(['reacquired', 'held for purchase'] as const)(
    'does not release or wake waiters for a lease %s after selection but before deletion',
    async (mutation) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime('2026-01-01T00:00:00.000Z');
      await leases.acquire('first', 'https://shop.example/');
      await leases.acquire('second', 'https://shop.example/');
      const run = db.run.bind(db);
      let raced = false;
      vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
        if (!raced && sql.startsWith('DELETE FROM gws_ea_browser_site_leases')) {
          raced = true;
          vi.setSystemTime(mutation === 'reacquired' ? '2026-01-01T00:00:02.000Z' : '2026-01-01T00:00:00.500Z');
          if (mutation === 'reacquired') await leases.acquire('first', 'https://shop.example/');
          else await leases.holdForPurchase('first', 'shop.example');
        }
        return run(sql, ...params);
      });

      expect(await leases.release('first', 'shop.example', '2026-01-01T00:00:01.000Z')).toEqual([]);
      expect(raced).toBe(true);
      expect(await leases.owned('first', 'shop.example')).toBe(true);
      expect(await db.all('SELECT job_id FROM gws_ea_browser_site_waiters')).toEqual([{ job_id: 'second' }]);
    },
  );

  describe('while a credential change on a site is unresolved', () => {
    const ids = new Map<string, string>();
    const attempt = async (label: string, jobId: string, site: string, phase: string): Promise<void> => {
      const origin = `https://accounts.${site}`;
      const result = await attempts.prepareSignup({ jobId, origin, username: `${label}@example.test` });
      if (result.status !== 'prepared') throw new Error(result.status);
      const id = result.attempt.id;
      ids.set(label, id);
      if (phase === 'rejected') await attempts.abandon(id);
      else if (phase !== 'saved') {
        await attempts.disclose(id, { jobId, origin });
        if (phase === 'awaiting_verification') await attempts.markAwaitingVerification(id);
        else if (phase === 'unknown') await attempts.markUnknown(id);
        else if (phase === 'finalized') await attempts.confirm(id, { signal: 'account_page' });
      }
    };
    const move = async (label: string): Promise<void> => {
      const id = ids.get(label);
      if (!id) throw new Error('Missing attempt');
      await attempts.markRejected(id);
    };

    it.each(['exposed', 'awaiting_verification', 'unknown'])(
      'blocks a new errand after rollback removed the lease for a %s attempt',
      async (phase) => {
        await attempt('held', 'first', 'shop.example', phase);
        expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: false });
        expect(await db.all('SELECT * FROM gws_ea_browser_site_leases')).toEqual([]);
      },
    );

    it('blocks a conflicting restored lease until the local attempt settles', async () => {
      await leases.acquire('second', 'https://shop.example/');
      await attempt('held', 'first', 'shop.example', 'unknown');
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: false });
      await move('held');
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: true });
    });

    it('wakes waiters when an orphan settles without a surviving lease', async () => {
      await attempt('held', 'first', 'shop.example', 'unknown');
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: false });
      await move('held');
      expect(await leases.release('first', 'shop.example')).toEqual(['second']);
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: true });
    });

    it.each(['exposed', 'awaiting_verification', 'unknown'])(
      'keeps that site held by its job (%s) while every other site is released and reusable',
      async (phase) => {
        await leases.acquire('first', 'https://accounts.shop.example/');
        await leases.acquire('first', 'https://news.example/');
        await attempt('held', 'first', 'shop.example', phase);
        expect(await leases.acquire('second', 'https://www.shop.example/')).toMatchObject({ acquired: false });
        expect(await leases.release('first')).toEqual([]);
        expect(await leases.release('first', 'shop.example')).toEqual([]);
        expect(await leases.release('first', 'shop.example', '2099-01-01T00:00:00.000Z')).toEqual([]);
        expect(await db.all('SELECT site, job_id FROM gws_ea_browser_site_leases')).toEqual([
          { site: 'shop.example', job_id: 'first' },
        ]);
        expect(await heldCredentialSites('first')).toEqual(new Set(['shop.example']));
        expect(await leases.acquire('second', 'https://news.example/')).toMatchObject({ acquired: true });
        // The holding job itself keeps using its own site.
        expect(await leases.acquire('first', 'https://accounts.shop.example/settings')).toMatchObject({
          acquired: true,
        });
      },
    );

    it.each(['saved', 'rejected', 'finalized'])('holds nothing for an attempt that is %s', async (phase) => {
      await leases.acquire('first', 'https://accounts.shop.example/');
      await attempt('settled', 'first', 'shop.example', phase);
      expect(await heldCredentialSites('first')).toEqual(new Set());
      expect(await leases.release('first')).toEqual([]);
      expect(await db.all('SELECT * FROM gws_ea_browser_site_leases')).toEqual([]);
    });

    it('releases the site to its waiters once the attempt settles', async () => {
      await leases.acquire('first', 'https://accounts.shop.example/');
      await attempt('held', 'first', 'shop.example', 'unknown');
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: false });
      expect(await leases.release('first', 'shop.example')).toEqual([]);
      await move('held');
      expect(await leases.release('first', 'shop.example')).toEqual(['second']);
      expect(await leases.acquire('second', 'https://shop.example/')).toMatchObject({ acquired: true });
    });

    it("never gives up a held site when its job waits on another job's site", async () => {
      await leases.acquire('first', 'https://accounts.shop.example/');
      await db.run("UPDATE gws_ea_browser_site_leases SET state = 'idle' WHERE job_id = 'first'");
      await attempt('held', 'first', 'shop.example', 'unknown');
      await leases.acquire('second', 'https://other.example/');
      expect(await leases.acquire('first', 'https://other.example/')).toMatchObject({
        acquired: false,
        releasedSites: [],
      });
      expect(await leases.owned('first', 'shop.example')).toBe(true);
    });
  });

  describe('while a principal takeover holds sites', () => {
    beforeEach(async () => {
      await db.exec(`
        CREATE TABLE gws_ea_browser_jobs (
          id TEXT PRIMARY KEY,
          cancelled INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO gws_ea_browser_jobs (id) VALUES ('first'), ('second'), ('third');
      `);
      await browserTakeoverMigration.up(db);
      await browserTakeoverStopKindMigration.up(db);
    });

    async function seedActiveTakeover(errandId: string, site: string) {
      const now = '2026-12-08T10:00:00.000Z';
      if (!(await db.hasTable('gws_ea_browser_errands'))) {
        await db.exec(`
          CREATE TABLE gws_ea_browser_errands (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL UNIQUE,
            browser_session_id TEXT,
            source_agent_group_id TEXT NOT NULL,
            title TEXT NOT NULL,
            goal TEXT NOT NULL,
            identity_context TEXT NOT NULL DEFAULT 'assistant',
            mandate_json TEXT NOT NULL DEFAULT '{}',
            mandate_revision INTEGER NOT NULL DEFAULT 1,
            controller TEXT NOT NULL DEFAULT 'agent',
            control_epoch INTEGER NOT NULL DEFAULT 1,
            current_url TEXT,
            open_tabs_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `);
      }
      await db.run(
        `INSERT OR REPLACE INTO gws_ea_browser_errands
         (id, thread_id, browser_session_id, source_agent_group_id, title, goal, identity_context, mandate_json, controller, current_url, open_tabs_json, created_at, updated_at)
         VALUES (?, ?, ?, 'main', 'Errand', 'Goal', 'principal', '{}', 'principal', ?, '[]', ?, ?)`,
        errandId,
        `thread-${errandId}`,
        `sess-${errandId}`,
        `https://${site}/challenge`,
        now,
        now,
      );
    }

    it('protects principal-controlled errand sites and coexisting purchase holds during release while freeing other sites', async () => {
      await leases.acquire('first', 'https://challenge.example/');
      await leases.acquire('first', 'https://checkout.example/');
      await leases.holdForPurchase('first', 'checkout.example');
      await leases.acquire('first', 'https://news.example/');
      await seedActiveTakeover('first', 'challenge.example');

      expect(await heldTakeoverSites('first', db)).toEqual(new Set(['challenge.example']));
      expect(await takeoverSiteHeldByOther('second', 'challenge.example', db)).toBe(true);
      expect(await takeoverSiteHeldByOther('first', 'challenge.example', db)).toBe(false);
      expect(await hasActiveTakeoverOnSite('challenge.example', db)).toBe(true);
      expect(await hasActiveTakeoverOnSite('news.example', db)).toBe(false);

      expect(await leases.acquire('second', 'https://challenge.example/')).toMatchObject({ acquired: false });
      const nonPurchase = await db.all<{ site: string }>(
        "SELECT site FROM gws_ea_browser_site_leases WHERE job_id = 'first' AND state <> 'purchase'",
      );
      for (const row of nonPurchase) expect(await leases.release('first', row.site)).toEqual([]);
      expect(await leases.release('first', 'challenge.example')).toEqual([]);
      expect(await leases.release('first', undefined, '2099-01-01T00:00:00.000Z')).toEqual([]);
      expect(await leases.owned('first', 'challenge.example')).toBe(true);
      expect(await leases.owned('first', 'checkout.example')).toBe(true);
      expect(await leases.owned('first', 'news.example')).toBe(false);
      expect(await leases.acquire('second', 'https://news.example/')).toMatchObject({ acquired: true });

      // Entering a wait on another site never evicts an idle takeover-held lease.
      await leases.markIdle('first', 'challenge.example');
      expect(await leases.acquire('first', 'https://news.example/')).toMatchObject({
        acquired: false,
        releasedSites: [],
      });
      expect(await leases.owned('first', 'challenge.example')).toBe(true);

      // Once principal hands control back to the agent, releasing the non-purchase site wakes waiters.
      await db.run("UPDATE gws_ea_browser_errands SET controller = 'agent' WHERE id = 'first'");
      expect(await heldTakeoverSites('first', db)).toEqual(new Set());
      expect(await hasActiveTakeoverOnSite('challenge.example', db)).toBe(false);
      expect(await leases.release('first', 'challenge.example')).toEqual(['second']);
      expect(await leases.owned('first', 'challenge.example')).toBe(false);
      expect(await leases.owned('first', 'checkout.example')).toBe(true);
      expect(
        await db.get<{ state: string }>(
          "SELECT state FROM gws_ea_browser_site_leases WHERE site = 'checkout.example' AND job_id = 'first'",
        ),
      ).toEqual({ state: 'purchase' });
    });

    it('blocks another job even if the takeover site lease row is absent, matching credential holds', async () => {
      await seedActiveTakeover('first', 'orphan.example');
      expect(await leases.acquire('second', 'https://orphan.example/')).toMatchObject({ acquired: false });
      expect(await db.all('SELECT * FROM gws_ea_browser_site_leases')).toEqual([]);
    });
  });

  it('releases assistant leases and wakes assistant waiters when identityContext is omitted while keeping explicit contexts isolated', async () => {
    expect(await leases.acquire('asst-1', 'https://tickets.example/', 'assistant')).toMatchObject({ acquired: true });
    expect(await leases.acquire('asst-waiter', 'https://tickets.example/', 'assistant')).toMatchObject({
      acquired: false,
    });
    expect(await leases.acquire('prin-1', 'https://tickets.example/', 'principal')).toMatchObject({ acquired: true });
    expect(await leases.acquire('prin-waiter', 'https://tickets.example/', 'principal')).toMatchObject({
      acquired: false,
    });

    // Explicit principal release leaves assistant lease untouched.
    expect(await leases.release('asst-1', 'tickets.example', undefined, 'principal')).toEqual([]);
    expect(await leases.owned('asst-1', 'tickets.example', 'assistant')).toBe(true);

    // Omitting identityContext releases assistant leases and wakes assistant waiters without touching principal.
    expect(await leases.release('asst-1')).toEqual(['asst-waiter']);
    expect(await leases.owned('asst-1', 'tickets.example', 'assistant')).toBe(false);
    expect(await leases.owned('prin-1', 'tickets.example', 'principal')).toBe(true);

    // releaseNonPurchaseSites with omitted identityContext releases assistant non-purchase leases too.
    expect(await leases.acquire('asst-waiter', 'https://tickets.example/', 'assistant')).toMatchObject({
      acquired: true,
    });
    expect(await leases.acquire('asst-2', 'https://tickets.example/', 'assistant')).toMatchObject({ acquired: false });
    expect(await leases.releaseNonPurchaseSites('asst-waiter', ['tickets.example'])).toEqual(['asst-2']);
    expect(await leases.owned('asst-waiter', 'tickets.example', 'assistant')).toBe(false);

    // Omitting identityContext deduplicates waiters woken across both persistent contexts for the same job.
    expect(await leases.acquire('dual-owner', 'https://both.example/', 'assistant')).toMatchObject({ acquired: true });
    expect(await leases.acquire('dual-owner', 'https://both.example/', 'principal')).toMatchObject({ acquired: true });
    expect(await leases.acquire('shared-waiter', 'https://both.example/', 'assistant')).toMatchObject({
      acquired: false,
    });
    expect(await leases.acquire('shared-waiter', 'https://both.example/', 'principal')).toMatchObject({
      acquired: false,
    });
    expect(await leases.release('dual-owner')).toEqual(['shared-waiter']);
  });

  it('derives assistant and guest identity contexts from gws_ea_browser_errands when acquire omits identityContext', async () => {
    await db.exec(`
      CREATE TABLE gws_ea_browser_errands (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE,
        identity_context TEXT NOT NULL,
        controller TEXT NOT NULL DEFAULT 'agent',
        current_url TEXT,
        open_tabs_json TEXT NOT NULL DEFAULT '[]'
      );
    `);
    await db.run(
      "INSERT INTO gws_ea_browser_errands (id, thread_id, identity_context) VALUES ('errand-asst', 'thread-asst', 'assistant')",
    );
    await db.run(
      "INSERT INTO gws_ea_browser_errands (id, thread_id, identity_context) VALUES ('errand-prin', 'thread-prin', 'principal')",
    );
    await db.run(
      "INSERT INTO gws_ea_browser_errands (id, thread_id, identity_context) VALUES ('errand-guest', 'thread-guest', 'guest')",
    );

    // Principal holds the site in the principal namespace.
    expect(await leases.acquire('thread-prin', 'https://shop.example/checkout')).toMatchObject({
      acquired: true,
      site: 'shop.example',
    });

    // Assistant errand omitting identityContext acquires in the assistant namespace without colliding with principal.
    expect(await leases.acquire('thread-asst', 'https://shop.example/checkout')).toMatchObject({
      acquired: true,
      site: 'shop.example',
    });
    expect(await leases.owned('thread-asst', 'shop.example', 'assistant')).toBe(true);
    expect(await leases.owned('thread-asst', 'shop.example', 'principal')).toBe(false);

    // Release principal and verify assistant lease does NOT block another principal errand on the same site.
    await leases.release('thread-prin', 'shop.example', undefined, 'principal');
    expect(await leases.acquire('other-principal-job', 'https://shop.example/checkout')).toMatchObject({
      acquired: true,
      site: 'shop.example',
    });
    expect(await leases.owned('other-principal-job', 'shop.example', 'principal')).toBe(true);
    expect(await leases.owned('thread-asst', 'shop.example')).toBe(true);

    // markIdle and holdForPurchase also resolve the assistant namespace automatically.
    await leases.markIdle('thread-asst', 'shop.example');
    await leases.holdForPurchase('thread-asst', 'shop.example');
    expect(
      await db.get<{ identity_context: string; state: string }>(
        "SELECT identity_context, state FROM gws_ea_browser_site_leases WHERE job_id = 'thread-asst' AND site = 'shop.example'",
      ),
    ).toEqual({ identity_context: 'assistant', state: 'purchase' });

    // Guest errand omitting identityContext bypasses persistent leases completely.
    expect(await leases.acquire('thread-guest', 'https://shop.example/checkout')).toMatchObject({
      acquired: true,
      site: 'shop.example',
    });
    expect(await db.all("SELECT * FROM gws_ea_browser_site_leases WHERE job_id = 'thread-guest'")).toEqual([]);
    expect(await db.all("SELECT * FROM gws_ea_browser_site_waiters WHERE job_id = 'thread-guest'")).toEqual([]);
  });

  it('releaseNonPurchaseLeases clears waiter rows without owned leases and atomically preserves concurrent purchase holds', async () => {
    // Errand with NO owned leases still clears its own waiter registrations when closing.
    await leases.acquire('holder', 'https://busy.example/', 'principal');
    expect(await leases.acquire('closing-waiter', 'https://busy.example/', 'principal')).toMatchObject({
      acquired: false,
    });
    expect(await db.all("SELECT job_id FROM gws_ea_browser_site_waiters WHERE job_id = 'closing-waiter'")).toEqual([
      { job_id: 'closing-waiter' },
    ]);
    expect(await leases.releaseNonPurchaseLeases('closing-waiter')).toEqual([]);
    expect(await db.all("SELECT job_id FROM gws_ea_browser_site_waiters WHERE job_id = 'closing-waiter'")).toEqual([]);
    expect(await leases.owned('holder', 'busy.example', 'principal')).toBe(true);

    // Concurrent promotion via holdForPurchase between SELECT and DELETE preserves the purchase hold and skips waking waiters.
    await leases.acquire('errand-1', 'https://checkout.example/', 'principal');
    await leases.acquire('errand-1', 'https://browse.example/', 'principal');
    await leases.acquire('waiter-checkout', 'https://checkout.example/', 'principal');
    await leases.acquire('waiter-browse', 'https://browse.example/', 'principal');
    const origRun = db.run.bind(db);
    let promoted = false;
    vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
      if (
        !promoted &&
        sql.startsWith('DELETE FROM gws_ea_browser_site_leases') &&
        params.includes('checkout.example')
      ) {
        promoted = true;
        await leases.holdForPurchase('errand-1', 'checkout.example', 'principal');
      }
      return origRun(sql, ...params);
    });

    const woken = await leases.releaseNonPurchaseLeases('errand-1');
    expect(promoted).toBe(true);
    expect(woken).toEqual(['waiter-browse']);
    expect(await leases.owned('errand-1', 'checkout.example', 'principal')).toBe(true);
    expect(await leases.owned('errand-1', 'browse.example', 'principal')).toBe(false);
    expect(
      await db.get<{ state: string }>(
        "SELECT state FROM gws_ea_browser_site_leases WHERE job_id = 'errand-1' AND site = 'checkout.example'",
      ),
    ).toEqual({ state: 'purchase' });
  });
});
