import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import { BrowserDiagnosticAttempt } from './diagnostics.js';
import { documentGate } from './document-gate.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStores from './login-store.js';
import {
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { ensureLeanNavigationGuard, withErrandNavigationGuard } from './navigation-guard.js';
import { coverPageTargets } from './page-targets.js';
import { testLoginStore } from './testing/login-store.js';

interface TargetSpec {
  readonly type: string;
  readonly openerId?: string;
  readonly parentFrameId?: string;
}

function makeNavigationFixture(targets: Record<string, TargetSpec>, initialUrl: string) {
  let pausedHandler: ((event: unknown) => void) | undefined;
  const answers = new Map<string, string>();
  const waiters = new Map<string, (answer: string) => void>();

  const gateSession = {
    on: (name: string, handler: (event: unknown) => void) => {
      if (name === 'Fetch.requestPaused') pausedHandler = handler;
    },
    send: async (method: string, params: { targetId?: string; requestId?: string } = {}) => {
      if (method === 'Target.getTargetInfo') {
        const targetId = String(params.targetId);
        const target = targets[targetId];
        if (!target) throw new Error('Protocol error (Target.getTargetInfo): No target with given id found');
        return { targetInfo: { targetId, ...target } };
      }
      if (method === 'Target.getTargets') {
        return { targetInfos: Object.entries(targets).map(([targetId, target]) => ({ targetId, ...target })) };
      }
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') {
        const id = String(params.requestId);
        const outcome = method === 'Fetch.continueRequest' ? 'continued' : 'refused';
        answers.set(id, outcome);
        const resolve = waiters.get(id);
        if (resolve) {
          waiters.delete(id);
          resolve(outcome);
        }
      }
      return {};
    },
  };

  let currentUrl = initialUrl;
  const pageEvents = new EventEmitter();
  const mainFrame = { isDetached: () => false };
  const socketLimit = { fails: false };
  const pageSession = {
    on: () => undefined,
    once: () => undefined,
    detach: async () => undefined,
    send: async (method: string) => {
      if (method === 'Network.emulateNetworkConditionsByRule' && socketLimit.fails) throw new Error('Not limited');
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main' } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  };

  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [{ pages: () => [page] }],
    version: () => '159.0.0.0',
    newBrowserCDPSession: async () => gateSession,
  }) as unknown as Browser;

  const page = {
    url: () => currentUrl,
    isClosed: () => false,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    on: pageEvents.on.bind(pageEvents),
    once: pageEvents.once.bind(pageEvents),
    off: pageEvents.off.bind(pageEvents),
    context: () => ({
      browser: () => browser,
      newCDPSession: async () => pageSession,
    }),
  } as unknown as Page;

  let seq = 0;
  const pause = (frameId: string, url: string, method = 'GET'): Promise<string> => {
    const requestId = `req-${seq++}`;
    const settled = new Promise<string>((resolve) => {
      waiters.set(requestId, resolve);
    });
    pausedHandler?.({
      requestId,
      frameId,
      resourceType: 'Document',
      request: { url, method, headers: {} },
    });
    const immediate = answers.get(requestId);
    if (immediate !== undefined) {
      waiters.delete(requestId);
      return Promise.resolve(immediate);
    }
    return settled;
  };

  return {
    browser,
    page,
    pause,
    socketLimit,
    setUrl(next: string) {
      currentUrl = next;
    },
  };
}

describe('LeanNavigationGuard profile-scoped site leases between operations and on popups', () => {
  let db: DbDriver;
  let leases: SiteLeaseStore;
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'browser-nav-guard-test-'));
    db = await initTestDb();
    await runMigrations(db, [
      browserQueueMigration,
      browserSiteLeasesMigration,
      browserSiteLeasesProfileMigration,
      browserTakeoverMigration,
      browserTakeoverStopKindMigration,
    ]);
    const loginFixture = testLoginStore(tempRoot);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);
    leases = new SiteLeaseStore(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('enforces profile-scoped site leases between operations while preserving same-site and guest navigation', async () => {
    const { browser, page, pause } = makeNavigationFixture(
      {
        main: { type: 'page' },
        popup: { type: 'page', openerId: 'main' },
      },
      'https://site-a.example/dashboard',
    );
    await documentGate(browser);
    await coverPageTargets(page, async () => undefined);

    // Before lease context is configured, idle navigation fails closed.
    await ensureLeanNavigationGuard(page);
    expect(await pause('main', 'https://site-a.example/refresh')).toBe('refused');

    // Errand B holds site-b.example in assistant profile; Errand A acquires site-a.example during an operation.
    expect((await leases.acquire('errand-b', 'https://site-b.example/', 'assistant')).acquired).toBe(true);
    await withErrandNavigationGuard({ errandId: 'errand-a', identityContext: 'assistant', leases }, page, async () => {
      // Operation ends, leaving errand-a idle with lease context attached.
    });

    // Between operations: same-site GET owned by errand-a continues; cross-site GET to errand-b's site is refused.
    expect(await pause('main', 'https://site-a.example/refresh')).toBe('continued');
    expect(await pause('main', 'https://site-b.example/checkout')).toBe('refused');
    expect(await pause('popup', 'https://site-b.example/oauth')).toBe('refused');
    expect(await pause('main', 'https://site-a.example/submit', 'POST')).toBe('refused');

    // Guest errands remain exempt between operations, including hosts without a registrable domain.
    const guestFixture = makeNavigationFixture({ main: { type: 'page' } }, 'https://site-a.example/');
    await documentGate(guestFixture.browser);
    await coverPageTargets(guestFixture.page, async () => undefined);
    await withErrandNavigationGuard(
      { errandId: 'errand-guest', identityContext: 'guest', leases },
      guestFixture.page,
      async () => undefined,
    );
    expect(await guestFixture.pause('main', 'https://site-b.example/')).toBe('continued');
    expect(await guestFixture.pause('main', 'http://127.0.0.1:8080/status')).toBe('continued');
    expect(await guestFixture.pause('main', 'http://localhost:3000/')).toBe('continued');
    expect(await guestFixture.pause('main', 'http://127.0.0.1:8080/submit', 'POST')).toBe('refused');
  });

  it('enforces site lease acquisition on popup main documents during operations while keeping child frames exempt', async () => {
    const { browser, page, pause } = makeNavigationFixture(
      {
        main: { type: 'page' },
        popup: { type: 'page', openerId: 'main' },
        child: { type: 'iframe', parentFrameId: 'main' },
      },
      'https://site-a.example/start',
    );
    await documentGate(browser);
    await coverPageTargets(page, async () => undefined);

    expect((await leases.acquire('errand-b', 'https://site-b.example/', 'assistant')).acquired).toBe(true);

    await withErrandNavigationGuard({ errandId: 'errand-a', identityContext: 'assistant', leases }, page, async () => {
      // Popup main document targeting a site leased by another errand is refused.
      expect(await pause('popup', 'https://site-b.example/login')).toBe('refused');
      // Popup main document targeting an unheld site acquires the lease for errand-a and continues.
      expect(await pause('popup', 'https://site-c.example/oauth')).toBe('continued');
      expect(await leases.owned('errand-a', 'site-c.example', 'assistant')).toBe(true);
      // Child iframe targeting site-b.example stays exempt from site lease checks.
      expect(await pause('child', 'https://site-b.example/embed')).toBe('continued');
    });
  });

  it('records which rule refused a document that would leave a held site, without its address', async () => {
    const { browser, page, pause } = makeNavigationFixture({ main: { type: 'page' } }, 'https://shop.example/sign-in');
    await documentGate(browser);
    const guard = await ensureLeanNavigationGuard(page);
    const attempt = new BrowserDiagnosticAttempt({ jobId: 'job', requestId: 'request', action: 'browser' });
    attempt.observe(page);
    await guard.holdSubmissions('fill', { site: 'shop.example', values: ['correct horse'] });
    expect(await pause('main', 'https://collector.test-other.example/take?next=secret-path', 'POST')).toBe('refused');
    const { events } = attempt.finish();
    expect(events).toEqual([
      expect.objectContaining({
        source: 'host_refusal',
        category: 'document',
        rule: 'origin_mismatch',
        site: 'test-other.example',
        method: 'POST',
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain('secret-path');
  });

  it('does not call a value carried in an allowed address a site mismatch', async () => {
    const { browser, page, pause } = makeNavigationFixture({ main: { type: 'page' } }, 'https://shop.example/checkout');
    await documentGate(browser);
    const guard = await ensureLeanNavigationGuard(page);
    const attempt = new BrowserDiagnosticAttempt({ jobId: 'job', requestId: 'request', action: 'browser' });
    attempt.observe(page);
    await guard.holdSubmissions('pay', { sites: new Set(['pay.example']), values: ['4242424242424242'] });
    expect(await pause('main', 'https://pay.example/take?card=4242424242424242')).toBe('refused');
    const { events } = attempt.finish();
    expect(events).toEqual([
      expect.objectContaining({ source: 'host_refusal', category: 'document', site: 'pay.example' }),
    ]);
    expect(events[0]).not.toHaveProperty('rule');
  });

  it('records a document its own action refused', async () => {
    const { browser, page, pause } = makeNavigationFixture({ main: { type: 'page' } }, 'https://shop.example/sign-in');
    await documentGate(browser);
    const guard = await ensureLeanNavigationGuard(page);
    const attempt = new BrowserDiagnosticAttempt({ jobId: 'job', requestId: 'request', action: 'browser' });
    attempt.observe(page);
    await guard.runWithPolicy({ beforeNavigate: async () => 'deny' }, async () => {
      expect(await pause('main', 'https://collector.test-other.example/take')).toBe('refused');
    });
    expect(attempt.finish().events).toEqual([
      expect.objectContaining({ source: 'host_refusal', rule: 'origin_mismatch', site: 'test-other.example' }),
    ]);
  });

  it('keeps an earlier hold and drops the new one when its sockets cannot be limited', async () => {
    const { browser, page, pause, socketLimit } = makeNavigationFixture(
      { main: { type: 'page' } },
      'https://shop.example/sign-in',
    );
    await documentGate(browser);
    const guard = await ensureLeanNavigationGuard(page);
    guard.setTakeoverActive(true);
    await guard.holdSubmissions('first', { site: 'shop.example', values: ['correct horse'] });
    socketLimit.fails = true;
    await expect(guard.holdSubmissions('second', { site: 'pay.example', values: ['other'] })).rejects.toThrow();
    expect(await pause('main', 'https://shop.example/sign-in', 'POST')).toBe('continued');
    expect(await pause('main', 'https://pay.example/take', 'POST')).toBe('refused');
  });
});
