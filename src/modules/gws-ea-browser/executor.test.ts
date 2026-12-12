import { EventEmitter } from 'node:events';
import * as loginStores from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errors, type Page } from 'playwright-core';
import type { ResponseFrame } from '../../cli/frame.js';
import type { Session } from '../../types.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import '../gws-ea-profile/index.js';
import { recordWebAlias } from '../gws-ea-profile/testing/web-alias.js';
import { BrowserStore, createBrowserQueue, ensureBrowserNavigationGuard } from './index.js';
import { executeBrowserBatch, validateBrowserBatch } from './executor.js';
import type { BrowserExecutionContext, BrowserWatchExecutionContext } from './actions.js';
import * as actionTargets from './action-targets.js';
import * as consent from './consent.js';
import { BrowserDiagnosticAttempt } from './diagnostics.js';
import * as controlFacts from './control-facts.js';
import { ControlFactsUnavailableError } from './control-facts.js';
import { readVaultSiteInfo } from './fill.js';
import { configureBrowserSiteInfo, type BrowserObservation } from './observe.js';
import * as pageTargets from './page-targets.js';
import { registerPageSecret } from './page-privacy.js';
import { readRecipeSiteInfo } from './recipe-store.js';

let loginRoot: string;
beforeEach(async () => {
  loginRoot = await mkdtemp(join(tmpdir(), 'executor-logins-'));
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(join(loginRoot, 'browser')).store);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(loginRoot, { recursive: true, force: true });
});

it('rejects unknown actions and clipboard shortcuts without running a partial batch', () => {
  expect(() =>
    validateBrowserBatch({ actions: [{ kind: 'observe' }, { kind: 'evaluate', expression: 'alert(1)' }] }),
  ).toThrow();
  for (const key of ['Control+Shift+V', 'Meta+Shift+V', 'Meta+C', 'Control+X', 'Shift+Insert'])
    expect(() => validateBrowserBatch({ actions: [{ kind: 'key', ref: 'e1', generation: 1, key }] })).toThrow();
  expect(() => validateBrowserBatch({ actions: [{ kind: 'key', ref: 'e1', generation: 1, key: 'Meta+V' }] })).toThrow();
  expect(() =>
    validateBrowserBatch({ actions: [{ kind: 'type', ref: 'e1', generation: 1, text: 'hello', selector: 'body' }] }),
  ).toThrow();
  expect(
    validateBrowserBatch({ actions: [{ kind: 'navigate', url: 'https://example.com/' }, { kind: 'observe' }] }),
  ).toEqual({ actions: [{ kind: 'navigate', url: 'https://example.com/' }, { kind: 'observe' }] });
});

it('returns screenshots in a top-level image envelope linked to their action, while retaining secret refusal', async () => {
  let screenshots = 0;
  const page = {
    url: () => 'about:blank',
    context: () => ({
      newCDPSession: async () => ({ on() {}, send: async () => ({ targetInfo: { targetId: 'page' } }) }),
      browser: () => ({ once() {}, newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }) }),
    }),
    on() {},
    off() {},
    once() {},
    frames: () => [],
    mainFrame: () => ({}),
    isClosed: () => false,
    locator: () => ({ ariaSnapshotJSON: async () => [{ role: 'document' }] }),
    screenshot: async () => {
      screenshots++;
      return Buffer.from('screenshot');
    },
  } as unknown as Page;
  const context = {
    job: { id: 'job' },
    page: async () => page,
    assertActive: async () => undefined,
    remaining: () => 90_000,
    signal: new AbortController().signal,
    store: { db: {} },
  } as unknown as BrowserExecutionContext;
  const result = await executeBrowserBatch(
    context,
    {
      actions: [{ kind: 'screenshot' }, { kind: 'observe' }, { kind: 'screenshot' }],
    },
    { record: false },
  );
  expect(result).toMatchObject({
    status: 'completed',
    actions: [
      { index: 0, status: 'completed', image_index: 0 },
      { index: 1, status: 'completed' },
      { index: 2, status: 'completed', image_index: 1 },
    ],
    images: [
      { mime_type: 'image/png', data: 'c2NyZWVuc2hvdA==' },
      { mime_type: 'image/png', data: 'c2NyZWVuc2hvdA==' },
    ],
  });
  expect(JSON.stringify(result.actions)).not.toContain('c2NyZWVuc2hvdA==');
  registerPageSecret(page, 'password');
  const refused = await executeBrowserBatch(context, { actions: [{ kind: 'screenshot' }] }, { record: false });
  expect(refused).toMatchObject({ status: 'stopped', reason: 'secret_field' });
  expect(refused.images).toBeUndefined();
  expect(screenshots).toBe(2);
});

/** A page larger than one snapshot, of sixty listings, whose last line says `ending`; and a context for batches on it. */
function listingsPage(ending: string): { page: Page; context: BrowserExecutionContext } {
  const sections = Array.from({ length: 60 }, (_value, index) => ({
    role: 'region',
    name: `Listing ${index + 1}`,
    ref: `e${10 + index}`,
    text: 'Garden flat near the river with morning light. '.repeat(8),
  }));
  const page = {
    url: () => 'about:blank',
    context: () => ({
      newCDPSession: async () => ({ on() {}, send: async () => ({ targetInfo: { targetId: 'page' } }) }),
      browser: () => ({ once() {}, newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }) }),
    }),
    on() {},
    off() {},
    once() {},
    frames: () => [],
    mainFrame: () => ({}),
    isClosed: () => false,
    locator: () => ({
      ariaSnapshotJSON: async () => [...sections, { role: 'paragraph', ref: 'e99', text: ending }],
    }),
    screenshot: async () => Buffer.from('screenshot'),
  } as unknown as Page;
  const context = {
    job: { id: 'job' },
    page: async () => page,
    assertActive: async () => undefined,
    remaining: () => 90_000,
    signal: new AbortController().signal,
    store: { db: {} },
  } as unknown as BrowserExecutionContext;
  return { page, context };
}

it('reads a challenge from the whole page even where the agent’s snapshot is cut', async () => {
  const { context } = listingsPage('Please verify you are human to continue browsing.');
  const result = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false });
  expect(result.observation?.snapshot).toBeDefined();
  expect(result.observation?.snapshot).not.toContain('verify you are human');
  expect(result).toMatchObject({ status: 'stopped', reason: 'challenge' });
});

it('shows the page after an observe action, and only what changed after another action', async () => {
  const { context } = listingsPage('Contact the host');
  const run = (kind: 'observe' | 'screenshot') =>
    executeBrowserBatch(context, { actions: [{ kind }] }, { record: false });
  expect((await run('observe')).observation).toHaveProperty('snapshot');
  const after = (await run('screenshot')).observation;
  expect(after).not.toHaveProperty('snapshot');
  expect(after?.delta).toEqual({ removed: [], added: [] });
  expect((await run('observe')).observation).toHaveProperty('snapshot');
});

it('stops raw commit-URL navigation with a refused continuation and no purchase target', async () => {
  await runMigrations(await initTestDb());
  try {
    const { page } = listingsPage('Contact the host');
    const context = {
      job: { id: 'job' },
      page: async () => page,
      assertActive: async () => undefined,
      remaining: () => 90_000,
      signal: new AbortController().signal,
      store: { db: getDb() },
    } as unknown as BrowserExecutionContext;
    for (const url of [
      'https://shop.example/checkout/place-order',
      'https://shop.example/book-now/salon/all-offer?oneClick=1',
    ]) {
      const result = await executeBrowserBatch(context, { actions: [{ kind: 'navigate', url }] }, { record: false });
      expect(result, url).toMatchObject({
        status: 'stopped',
        reason: 'purchase_control',
        continuation: { status: 'refused' },
        actions: [{ index: 0, status: 'stopped', reason: 'purchase_control' }],
      });
      expect(result.continuation).not.toHaveProperty('target');
    }
  } finally {
    await closeDb();
  }
});

it('accepts an observation within a ref only as the batch’s closing look', () => {
  const within = { ref: 'f1e4', generation: 3 };
  expect(validateBrowserBatch({ actions: [{ kind: 'observe', within }] })).toEqual({
    actions: [{ kind: 'observe', within }],
  });
  expect(() =>
    validateBrowserBatch({
      actions: [
        { kind: 'observe', within },
        { kind: 'scroll', direction: 'down' },
      ],
    }),
  ).toThrow();
  expect(() => validateBrowserBatch({ actions: [{ kind: 'observe', within: { ref: 'e4' } }] })).toThrow();
});

it('returns consistent stopped action status, fresh full-page observation, and complete empty recording on vanished within and pre-loop stale_ref', async () => {
  await runMigrations(await initTestDb());
  try {
    let showPanel = true;
    const mainFrame = { url: () => 'https://shop.example/' };
    const page = {
      url: () => 'https://shop.example/',
      context: () => ({
        newCDPSession: async () => ({
          on() {},
          once() {},
          detach: async () => undefined,
          send: async (method: string) =>
            method === 'Page.getFrameTree'
              ? { frameTree: { frame: { loaderId: 'doc-1' } } }
              : { targetInfo: { targetId: 'page' } },
        }),
        browser: () => ({ once() {}, newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }) }),
      }),
      on() {},
      off() {},
      once() {},
      frames: () => [mainFrame],
      mainFrame: () => mainFrame,
      isClosed: () => false,
      mouse: { wheel: async () => undefined },
      locator: () => ({
        ariaSnapshotJSON: async () =>
          showPanel
            ? [
                { role: 'button', name: 'Continue', ref: 'e1' },
                { role: 'region', name: 'Panel', ref: 'e2' },
              ]
            : [{ role: 'button', name: 'Continue', ref: 'e1' }],
      }),
      getByRef: () => ({
        elementHandle: async () => ({ ownerFrame: async () => mainFrame, dispose: async () => undefined }),
      }),
    } as unknown as Page;
    const context = {
      job: { id: 'job-within' },
      request: { id: 'req-within' },
      page: async () => page,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      remaining: () => 90_000,
      signal: new AbortController().signal,
      store: { db: getDb() },
    } as unknown as BrowserExecutionContext;

    const first = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false });
    const gen1 = first.observation!.generation;

    // Pre-loop stale_ref from pinBrowserRefs returns fresh full-page snapshot AND recording.status === 'complete'.
    const preLoopStale = await executeBrowserBatch(context, {
      actions: [{ kind: 'click', ref: 'e99', generation: gen1 + 5 }],
    });
    expect(preLoopStale).toMatchObject({
      status: 'stopped',
      reason: 'stale_ref',
      actions: [{ index: 0, status: 'stopped', reason: 'stale_ref' }],
      recording: { status: 'complete', trace_indices: [] },
    });
    expect(preLoopStale.observation?.snapshot).toContain('button "Continue" [ref=e1]');

    // Scroll + observe(within: e2) where e2 disappears before the closing observation:
    // batch AND actions[last] both report stopped('stale_ref'), with a fresh full-page observation.
    const gen2 = preLoopStale.observation!.generation;
    showPanel = false;
    const vanished = await executeBrowserBatch(
      context,
      {
        actions: [
          { kind: 'scroll', direction: 'down' },
          { kind: 'observe', within: { ref: 'e2', generation: gen2 } },
        ],
      },
      { record: false },
    );
    expect(vanished).toMatchObject({
      status: 'stopped',
      reason: 'stale_ref',
      cause: 'ref_not_found',
      actions: [
        { index: 0, status: 'completed' },
        { index: 1, status: 'stopped', reason: 'stale_ref', cause: 'ref_not_found' },
      ],
    });
    expect(vanished.observation?.snapshot).toContain('button "Continue" [ref=e1]');
    expect(vanished.observation?.snapshot).not.toContain('Panel');
  } finally {
    await closeDb();
  }
});

it('emits exactly one site-attributed host_refusal with closed-enum cause across all stop paths and omits cause on single-cause stops', async () => {
  await runMigrations(await initTestDb());
  try {
    const mainFrame = { url: () => 'https://tickets.shop.example/checkout' };
    const elementHandleResult: unknown = { ownerFrame: async () => mainFrame, dispose: async () => undefined };
    let elementHandleError: Error | undefined;
    let snapshotThrows: Error | undefined;
    const page = {
      url: () => 'https://tickets.shop.example/checkout',
      context: () => ({
        newCDPSession: async () => ({
          on() {},
          once() {},
          detach: async () => undefined,
          send: async (method: string) =>
            method === 'Page.getFrameTree'
              ? { frameTree: { frame: { loaderId: 'doc-1' } } }
              : { targetInfo: { targetId: 'page' } },
        }),
        browser: () => ({
          version: () => '155.0.0.0',
          once() {},
          newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }),
        }),
      }),
      on() {},
      off() {},
      once() {},
      frames: () => [mainFrame],
      mainFrame: () => mainFrame,
      isClosed: () => false,
      mouse: { wheel: async () => undefined },
      locator: () => ({
        ariaSnapshotJSON: async () => {
          if (snapshotThrows) {
            const err = snapshotThrows;
            snapshotThrows = undefined;
            throw err;
          }
          return [{ role: 'button', name: 'Continue', ref: 'e1' }];
        },
      }),
      getByRef: () => ({
        elementHandle: async () => {
          if (elementHandleError) throw elementHandleError;
          return elementHandleResult;
        },
      }),
    } as unknown as Page;
    const context = {
      job: { id: 'job-diag' },
      request: { id: 'req-diag' },
      page: async () => page,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      remaining: () => 90_000,
      signal: new AbortController().signal,
      store: { db: getDb() },
    } as unknown as BrowserExecutionContext;

    const runWithDiagnostics = async (actions: Record<string, unknown>[], requestId: string) => {
      const diag = new BrowserDiagnosticAttempt({ jobId: 'job-diag', requestId, action: 'browser' });
      diag.observe(page);
      const result = await executeBrowserBatch(context, { actions }, { record: false });
      const refusals = diag.finish().events.filter((event) => event.source === 'host_refusal');
      return { result, refusals };
    };

    const initial = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false });
    const gen = initial.observation!.generation;

    // 1. Blocked navigate emits exactly 1 host_refusal (not 2) with cause: 'navigation_blocked'.
    const blockedNav = await runWithDiagnostics([{ kind: 'navigate', url: 'javascript:alert(1)' }], 'nav-blocked');
    expect(blockedNav.result).toMatchObject({
      status: 'stopped',
      reason: 'blocked_address',
      cause: 'navigation_blocked',
      actions: [{ index: 0, status: 'stopped', reason: 'blocked_address', cause: 'navigation_blocked' }],
    });
    expect(blockedNav.refusals).toHaveLength(1);
    expect(blockedNav.refusals[0]).toMatchObject({
      category: 'address',
      rule: 'blocked_address',
      cause: 'navigation_blocked',
    });

    // 2. pinBrowserRefs detached element (Playwright TimeoutError on elementHandle) emits rule: 'not_actionable'
    // (not 'timeout' or 'stale_ref') with cause: 'target_detached'.
    elementHandleError = new errors.TimeoutError('locator.elementHandle: Timeout 1000ms exceeded.');
    const detachedPin = await runWithDiagnostics([{ kind: 'click', ref: 'e1', generation: gen }], 'pin-detached');
    expect(detachedPin.result).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_detached',
      actions: [{ index: 0, status: 'stopped', reason: 'not_actionable', cause: 'target_detached' }],
    });
    expect(detachedPin.refusals).toHaveLength(1);
    expect(detachedPin.refusals[0]).toMatchObject({
      category: 'target',
      site: 'shop.example',
      rule: 'not_actionable',
      cause: 'target_detached',
    });
    elementHandleError = undefined;

    // 3. Post-batch observe throwing ControlFactsUnavailableError emits 1 host_refusal with unreadable_control.
    snapshotThrows = new ControlFactsUnavailableError();
    const unreadableObserve = await runWithDiagnostics([{ kind: 'observe' }], 'obs-unreadable');
    expect(unreadableObserve.result).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'unreadable_control',
    });
    expect(unreadableObserve.refusals).toHaveLength(1);
    expect(unreadableObserve.refusals[0]).toMatchObject({
      category: 'target',
      site: 'shop.example',
      rule: 'not_actionable',
      cause: 'unreadable_control',
    });

    // 4. Pre-batch frames_unready emits 1 host_refusal with cause: 'frames_unready'.
    vi.spyOn(pageTargets, 'pageTargetsReady').mockResolvedValueOnce(false);
    const unready = await runWithDiagnostics([{ kind: 'observe' }], 'frames-unready');
    expect(unready.result).toMatchObject({
      status: 'stopped',
      reason: 'blocked_address',
      cause: 'frames_unready',
      repeat_safe: true,
    });
    expect(unready.refusals).toHaveLength(1);
    expect(unready.refusals[0]).toMatchObject({
      category: 'document',
      site: 'shop.example',
      rule: 'blocked_address',
      cause: 'frames_unready',
    });

    // 5. Single-cause stop (secret_field on screenshot) emits 1 host_refusal and omits cause.
    registerPageSecret(page, 'secret-token');
    const secretStop = await runWithDiagnostics([{ kind: 'screenshot' }], 'secret-stop');
    expect(secretStop.result).toMatchObject({ status: 'stopped', reason: 'secret_field' });
    expect(secretStop.result).not.toHaveProperty('cause');
    expect(secretStop.refusals).toHaveLength(1);
    expect(secretStop.refusals[0]).toMatchObject({ category: 'action', rule: 'secret_field' });
    expect(secretStop.refusals[0]).not.toHaveProperty('cause');
  } finally {
    await closeDb();
  }
});

it('runs an action once when recording fails or stalls, does not mask internal TypeError, and stops watch downloads', async () => {
  await runMigrations(await initTestDb());
  try {
    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main', 'browser'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    await createSession({
      id: 'sess-rec',
      agent_group_id: 'browser',
      messaging_group_id: null,
      thread_id: 'job-rec',
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: now,
    });
    await db.run(
      `INSERT INTO gws_ea_browser_jobs(id,thread_id,browser_session_id,source_agent_group_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
      'job-rec',
      'job-rec',
      'sess-rec',
      'main',
      now,
      now,
    );
    const mainFrame = { url: () => 'https://news.example/details', isDetached: () => false };
    let wheelThrows = false;
    let wheelCount = 0;
    const page = {
      url: () => 'https://news.example/details',
      context: () => ({
        newCDPSession: async () => ({
          on() {},
          once() {},
          detach: async () => undefined,
          send: async (method: string) =>
            method === 'Page.getFrameTree'
              ? { frameTree: { frame: { loaderId: 'doc-rec' } } }
              : { targetInfo: { targetId: 'page-rec' } },
        }),
        browser: () => ({ once() {}, newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }) }),
      }),
      on() {},
      off() {},
      once() {},
      frames: () => [mainFrame],
      mainFrame: () => mainFrame,
      isClosed: () => false,
      mouse: {
        wheel: async () => {
          if (wheelThrows) throw new TypeError('private-runtime-sentinel');
          wheelCount++;
        },
      },
      locator: () => ({
        ariaSnapshotJSON: async () => [
          { role: 'link', name: 'Download receipt', ref: 'e1' },
          { role: 'button', name: 'Continue', ref: 'e2' },
        ],
      }),
      getByRef: () => ({
        elementHandle: async () => ({ ownerFrame: async () => mainFrame, dispose: async () => undefined }),
      }),
    } as unknown as Page;
    let remainingMs = 90_000;
    const context = {
      kind: 'request',
      job: { id: 'job-rec' },
      request: { id: 'req-rec' },
      page: async () => page,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      remaining: () => remainingMs,
      signal: new AbortController().signal,
      store: { db },
    } as unknown as BrowserExecutionContext;

    // 1. Recording reservation, preparation, and completion failures still execute the action once without leaking details.
    for (const phase of ['reservation', 'preparation', 'completion'] as const) {
      await db.run('DELETE FROM gws_ea_browser_action_trace');
      wheelCount = 0;
      const get = db.get.bind(db);
      const run = db.run.bind(db);
      const getSpy = vi.spyOn(db, 'get').mockImplementation(async (sql, ...params) => {
        if (phase === 'reservation' && sql.startsWith('INSERT INTO gws_ea_browser_action_trace'))
          throw new Error('private-storage-sentinel');
        return get(sql, ...params);
      });
      const runSpy = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
        if (phase === 'completion' && sql.startsWith('UPDATE gws_ea_browser_action_trace'))
          throw new Error('private-storage-sentinel');
        return run(sql, ...params);
      });
      const prepSpy =
        phase === 'preparation'
          ? vi.spyOn(actionTargets, 'prepareBrowserActionFacts').mockImplementation(() => {
              throw new TypeError('private-preparation-sentinel');
            })
          : undefined;
      try {
        const result = await executeBrowserBatch(context, { actions: [{ kind: 'scroll', direction: 'down' }] });
        expect(result, phase).toMatchObject({
          status: 'completed',
          actions: [{ status: 'completed' }],
          recording: { status: 'unavailable' },
        });
        expect(wheelCount, phase).toBe(1);
        expect(JSON.stringify(result)).not.toContain('sentinel');
        const rows = await db.all<{ step_json: string }>('SELECT step_json FROM gws_ea_browser_action_trace');
        expect(rows, phase).toHaveLength(phase === 'reservation' ? 0 : 1);
        for (const row of rows) expect(JSON.parse(row.step_json)).toMatchObject({ saveError: 'Recording incomplete.' });
        expect((result.actions as Array<{ trace_index?: number }>)[0].trace_index).toBe(
          phase === 'reservation' ? undefined : 0,
        );
      } finally {
        getSpy.mockRestore();
        runSpy.mockRestore();
        prepSpy?.mockRestore();
      }
    }

    // 2. Stalled recording reservation or completion answers within the recording budget instead of blocking.
    remainingMs = 1_040;
    for (const phase of ['reservation', 'completion'] as const) {
      await db.run('DELETE FROM gws_ea_browser_action_trace');
      wheelCount = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending: Promise<unknown>[] = [];
      const get = db.get.bind(db);
      const run = db.run.bind(db);
      const getSpy = vi.spyOn(db, 'get').mockImplementation((sql, ...params) => {
        if (phase === 'reservation' && sql.startsWith('INSERT INTO gws_ea_browser_action_trace')) {
          const work = held.then(() => get(sql, ...params));
          pending.push(work);
          return work;
        }
        return get(sql, ...params);
      });
      const runSpy = vi.spyOn(db, 'run').mockImplementation((sql, ...params) => {
        if (phase === 'completion' && sql.startsWith('UPDATE gws_ea_browser_action_trace')) {
          const work = held.then(() => run(sql, ...params));
          pending.push(work);
          return work;
        }
        return run(sql, ...params);
      });
      try {
        const result = await executeBrowserBatch(context, { actions: [{ kind: 'scroll', direction: 'down' }] });
        expect(result, phase).toMatchObject({
          status: 'completed',
          recording: { status: 'unavailable' },
          actions: [{ status: 'completed' }],
        });
        expect(wheelCount, phase).toBe(1);
        expect((result.actions as Array<{ trace_index?: number }>)[0].trace_index).toBe(
          phase === 'reservation' ? undefined : 0,
        );
      } finally {
        release();
        await Promise.all(pending);
        getSpy.mockRestore();
        runSpy.mockRestore();
      }
      const rows = await db.all<{ step_json: string }>('SELECT step_json FROM gws_ea_browser_action_trace');
      expect(rows, phase).toHaveLength(1);
      if (phase === 'reservation')
        expect(JSON.parse(rows[0].step_json)).toMatchObject({ saveError: 'Recording incomplete.' });
    }
    remainingMs = 90_000;

    // 3. An internal TypeError surfaces as an unexpected failure rather than an actionability refusal.
    wheelThrows = true;
    await expect(
      executeBrowserBatch(context, { actions: [{ kind: 'scroll', direction: 'down' }] }, { record: false }),
    ).rejects.toThrow('The browser action failed unexpectedly.');
    wheelThrows = false;
    expect(
      await executeBrowserBatch(context, { actions: [{ kind: 'scroll', direction: 'down' }] }, { record: false }),
    ).toMatchObject({ status: 'completed' });

    // 4. A watch_check batch stops at download with read_only without executing later actions.
    const obs = (await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false }))
      .observation!;
    const watch: BrowserWatchExecutionContext = { ...context, kind: 'watch_check', check: { id: 'check-download' } };
    const watchResult = await executeBrowserBatch(
      watch,
      {
        actions: [
          { kind: 'download', ref: 'e1', generation: obs.generation },
          { kind: 'scroll', direction: 'down' },
        ],
      },
      { record: false },
    );
    expect(watchResult).toMatchObject({
      status: 'stopped',
      reason: 'read_only',
      actions: [
        { index: 0, status: 'stopped', reason: 'read_only' },
        { index: 1, status: 'not_executed' },
      ],
    });
  } finally {
    await closeDb();
  }
});

it('forwards queued navigation budget to site metadata observers and recovers cleanly on the next queued action', async () => {
  await runMigrations(await initTestDb());
  try {
    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main-meta', 'browser-meta'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    await db.run(
      `UPDATE gws_ea_profile
       SET assistant_first_name = COALESCE(assistant_first_name, 'Juno'),
           principal_first_name = COALESCE(principal_first_name, 'Morgan'),
           main_agent_group_id = ?,
           browser_agent_group_id = ?
       WHERE singleton = 1`,
      'main-meta',
      'browser-meta',
    );
    const session: Session = {
      id: 'sess-meta',
      agent_group_id: 'browser-meta',
      messaging_group_id: null,
      thread_id: 'system:a2a:main-meta:stalled-meta',
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: now,
    };
    await createSession(session);
    const store = new BrowserStore(db);
    vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
      name: 'Show delivery times',
      visibleLabel: 'Show delivery times',
      role: 'button',
      tag: 'button',
      type: 'button',
      href: null,
      transaction: false,
    });
    vi.spyOn(consent, 'runConsentPass').mockResolvedValue({
      status: 'ready',
      agreements: [],
      addOns: [],
      changed: false,
    });

    for (const stalled of ['catalog', 'vault'] as const) {
      let currentUrl = 'about:blank';
      let loaderCount = 0;
      let closed = false;
      let closedJobs = 0;
      let clickCount = 0;
      let markClicked!: () => void;
      const clicked = new Promise<void>((resolve) => {
        markClicked = resolve;
      });
      const events = new EventEmitter();
      const mainFrame = {
        url: () => currentUrl,
        isDetached: () => false,
        locator: () => ({
          innerText: async () => '',
          allTextContents: async () => [],
        }),
      };
      const buttonHandle = {
        ownerFrame: async () => mainFrame,
        dispose: async () => undefined,
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'center' }),
        click: async () => {
          clickCount++;
          markClicked();
        },
      };
      const page = {
        url: () => currentUrl,
        context: () => ({
          newCDPSession: async () => ({
            on() {},
            once() {},
            detach: async () => undefined,
            send: async (method: string) =>
              method === 'Page.getFrameTree'
                ? { frameTree: { frame: { loaderId: `doc-${loaderCount}` } } }
                : { targetInfo: { targetId: `page-${stalled}` } },
          }),
          browser: () => ({
            version: () => '155.0.0.0',
            once() {},
            newBrowserCDPSession: async () => ({ on() {}, send: async () => undefined }),
          }),
        }),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          events.on(event, listener);
        },
        off: (event: string, listener: (...args: unknown[]) => void) => {
          events.off(event, listener);
        },
        once: (event: string, listener: (...args: unknown[]) => void) => {
          events.once(event, listener);
        },
        waitForEvent: (event: string, options?: { predicate?: (value: unknown) => boolean; signal?: AbortSignal }) =>
          new Promise<unknown>((resolve, reject) => {
            if (options?.signal?.aborted) {
              reject(new errors.TimeoutError('Event wait aborted'));
              return;
            }
            const onAbort = (): void => {
              events.off(event, onEvent);
              reject(new errors.TimeoutError('Event wait aborted'));
            };
            const onEvent = (value: unknown): void => {
              if (options?.predicate && !options.predicate(value)) return;
              events.off(event, onEvent);
              options?.signal?.removeEventListener('abort', onAbort);
              resolve(value);
            };
            events.on(event, onEvent);
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          }),
        waitForLoadState: async () => undefined,
        goto: async (url: string) => {
          const request = {
            isNavigationRequest: () => true,
            frame: () => mainFrame,
            url: () => url,
            method: () => 'GET',
            resourceType: () => 'document',
            redirectedFrom: () => null,
          };
          events.emit('request', request);
          currentUrl = url;
          loaderCount++;
          events.emit('framenavigated', mainFrame);
          events.emit('requestfinished', request);
        },
        frames: () => [mainFrame],
        mainFrame: () => mainFrame,
        isClosed: () => closed,
        close: async () => {
          closed = true;
        },
        locator: () => ({
          ariaSnapshotJSON: async () => [{ role: 'button', name: 'Show delivery times', ref: 'e1' }],
        }),
        getByRef: () => ({
          elementHandle: async () => buttonHandle,
        }),
      } as unknown as Page;

      const queue = createBrowserQueue(store, {
        pageForJob: async () => page,
        connection: async (): Promise<never> => {
          throw new Error('This test must not launch Chrome');
        },
        closeJob: async () => {
          closedJobs++;
          closed = true;
        },
        withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
        onDisconnected: () => () => undefined,
      });
      const answers = new Map<string, ResponseFrame>();
      vi.spyOn(queue, 'deliver').mockImplementation(async (request) => {
        if (!request.answer_json || request.delivered_at) return;
        answers.set(request.request_id, JSON.parse(request.answer_json) as ResponseFrame);
        await store.delivered(request.id);
      });

      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markReaderStarted!: () => void;
      const readerStarted = new Promise<void>((resolve) => {
        markReaderStarted = resolve;
      });
      let stall = true;
      let stalledCalls = 0;
      configureBrowserSiteInfo({
        recipes: async () => {
          if (stalled === 'catalog' && stall) {
            stalledCalls++;
            markReaderStarted();
            await held;
          }
          return { recipes: [] };
        },
        vault: async () => {
          if (stalled === 'vault' && stall) {
            stalledCalls++;
            markReaderStarted();
            await held;
          }
          return { info: { vault_items: [{ item_handle: 'vault_item', title: 'Fixture login' }] }, accounts: [] };
        },
      });

      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      await queue.start();
      try {
        const targetUrl = `https://${stalled}.example/faq`;
        const navRequestId = `queued-nav-${stalled}`;
        await queue.accept(
          'browser',
          { actions: [{ kind: 'navigate', url: targetUrl }], budget_ms: 2_000 },
          session,
          navRequestId,
        );
        const navIdle = queue.idle();
        await readerStarted;
        await vi.advanceTimersByTimeAsync(1_000);
        await navIdle;

        const navFrame = answers.get(navRequestId);
        expect(navFrame, stalled).toMatchObject({ ok: true });
        const navData = (navFrame as Extract<ResponseFrame, { ok: true }>).data as {
          status: string;
          reason?: string;
          actions: Array<{ index: number; status: string }>;
          observation?: BrowserObservation;
        };
        expect(stalledCalls, stalled).toBe(1);
        expect(closedJobs, stalled).toBe(0);
        expect(navData, stalled).toMatchObject({
          status: 'stopped',
          reason: 'navigated',
          actions: [{ index: 0, status: 'completed' }],
        });
        expect(navData.observation?.site, stalled).toMatchObject(
          stalled === 'catalog'
            ? { recipes_status: 'unavailable', vault_items: [{ item_handle: 'vault_item' }] }
            : { recipes: [], vault_status: 'vault_unavailable' },
        );

        stall = false;
        release();

        const clickRequestId = `queued-click-${stalled}`;
        await queue.accept(
          'browser',
          { actions: [{ kind: 'click', ref: 'e1', generation: navData.observation!.generation }] },
          session,
          clickRequestId,
        );
        const clickIdle = queue.idle();
        await clicked;
        await vi.advanceTimersByTimeAsync(1_000);
        await clickIdle;

        const clickFrame = answers.get(clickRequestId);
        expect(clickFrame, stalled).toMatchObject({ ok: true });
        const clickData = (clickFrame as Extract<ResponseFrame, { ok: true }>).data as {
          status: string;
          actions: Array<{ index: number; status: string }>;
          observation?: BrowserObservation;
        };
        expect(clickCount, stalled).toBe(1);
        expect(closedJobs, stalled).toBe(0);
        expect(clickData, stalled).toMatchObject({
          status: 'completed',
          actions: [{ index: 0, status: 'completed' }],
        });
        expect(clickData.observation?.site, stalled).toMatchObject({
          recipes: [],
          vault_items: [{ item_handle: 'vault_item' }],
        });
        expect(clickData.observation?.site, stalled).not.toHaveProperty('recipes_status');
        expect(clickData.observation?.site, stalled).not.toHaveProperty('vault_status');
      } finally {
        stall = false;
        release();
        closed = true;
        const settled = (await ensureBrowserNavigationGuard(page)).actionsSettled();
        await vi.advanceTimersByTimeAsync(1_000);
        await settled;
        await queue.stop();
        vi.useRealTimers();
        configureBrowserSiteInfo({ recipes: readRecipeSiteInfo, vault: readVaultSiteInfo });
      }
    }
  } finally {
    await closeDb();
  }
});

describe("the assistant's own address in a site field", () => {
  const opened = new Error('The batch opened its page');
  const context = {
    page: async () => {
      throw opened;
    },
  } as unknown as BrowserExecutionContext;
  const typing = (text: string) => ({
    actions: [{ kind: 'observe' }, { kind: 'type', ref: 'e1', generation: 1, text }],
  });
  const opening = (url: string) => ({ actions: [{ kind: 'navigate', url }] });
  const choosing = (value: string) => ({ actions: [{ kind: 'select', ref: 'e1', generation: 1, value }] });
  const inputs = (...values: string[]) => ({
    actions: [
      { kind: 'form_input', fields: values.map((value, index) => ({ ref: `e${index + 1}`, generation: 1, value })) },
    ],
  });

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name = ?, assistant_workspace_email = ? WHERE singleton = 1`,
      'Juno',
      'juno@corp.example',
    );
  });

  afterEach(async () => {
    await closeDb();
  });

  it('stops a batch that types, selects or opens it in any spelling: alias_unavailable without an alias, then a refusal naming the alias', async () => {
    const giving = [
      typing('Juno@corp.example'),
      typing('Reach me at juno+orders@corp.example.'),
      inputs('Juno', 'juno@corp.example'),
      opening('https://offers.example/join?email=Juno%2Borders%40corp.example&list=weekly'),
      opening('https://offers.example/join/juno@corp.example'),
      choosing('juno@corp.example'),
    ];
    // Before any action runs: the context's page is never opened.
    for (const payload of giving)
      expect(await executeBrowserBatch(context, payload), JSON.stringify(payload)).toEqual({
        status: 'stopped',
        reason: 'alias_unavailable',
        repeat_safe: true,
      });
    await recordWebAlias('onuj@corp.example');
    for (const payload of giving)
      await expect(executeBrowserBatch(context, payload), JSON.stringify(payload)).rejects.toMatchObject({
        code: 'invalid-args',
        message: expect.stringContaining('onuj@corp.example'),
      });
  });

  it('runs a batch that gives the alias in any spelling, another address or none', async () => {
    await expect(executeBrowserBatch(context, typing('Table for four'))).rejects.toBe(opened);
    await recordWebAlias('onuj@corp.example');
    for (const payload of [
      typing('onuj@corp.example'),
      typing('Onuj+Orders@corp.example'),
      typing('morgan@principal.example'),
      opening('https://offers.example/join?email=onuj%40corp.example'),
      choosing('Weekly'),
    ])
      await expect(executeBrowserBatch(context, payload), JSON.stringify(payload)).rejects.toBe(opened);
  });
});

// These fake pages have no native DOM; Chrome suites exercise collection. Keep actual taint and redaction.
vi.mock('./control-facts.js', async (original) => ({
  ...(await original<typeof import('./control-facts.js')>()),
  readPageSecretValues: vi.fn(async () => []),
}));
