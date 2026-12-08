import * as loginStores from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errors, type Page } from 'playwright-core';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import '../gws-ea-profile/index.js';
import { recordWebAlias } from '../gws-ea-profile/testing/web-alias.js';
import './index.js';
import { executeBrowserBatch, validateBrowserBatch } from './executor.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserDiagnosticAttempt } from './diagnostics.js';
import { ControlFactsUnavailableError } from './control-facts.js';
import * as pageTargets from './page-targets.js';
import { registerPageSecret } from './page-privacy.js';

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
