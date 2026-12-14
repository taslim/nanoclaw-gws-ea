import { testLoginStore } from './testing/login-store.js';
import { credentialAttempts } from './credential-attempts.js';
import * as loginStoreModule from './login-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { Page } from 'playwright-core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as chrome from './chrome.js';
import * as connection from './connection.js';
import type { SpendingAuthority } from './authority.js';
import { purchaseCommitNotice } from './purchase-wording.js';
const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-queue-tests');
});

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<typeof import('../../config.js')>('../../config.js')),
  DATA_DIR: root,
}));

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { getDb } from '../../db/connection.js';
import { resolveSystemSession } from '../../session-manager.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import type { Session } from '../../types.js';
import { forbidden } from '../../cli/delivery-action.js';
import { guard } from '../../guard/index.js';
import '../gws-ea-profile/index.js';
import { browserActions, browserQueueFollowUps, getBrowserRuntime, recoverAndStartBrowserQueue } from './index.js';
import * as containerRunner from '../../container-runner.js';
import { notifyContainerStopped } from '../../host-lifecycle.js';
import { createPendingApproval } from '../../db/sessions.js';
import * as availability from './availability.js';
import { browserPaths, ensureBrowserPaths } from './paths.js';
import type { BrowserActions } from './actions.js';
import { BrowserStore, browserRequestId, markBrowserRequestCommitStarted, type BrowserJob } from './db.js';
import { BrowserQueue, browserRequestGuard } from './queue.js';
import { setBrowserAdmissionReady } from './group.js';
import { recoverCredentialRequest } from './credential-operations.js';
import * as signedOut from './signed-out.js';
import * as executor from './executor.js';
import { runBrowserWatchCheck } from './watch-runtime.js';
import { repairBrowserWatchChecks } from './scheduler.js';
import type { ChromeConnection } from './connection.js';

let loginFixture: ReturnType<typeof testLoginStore>;
let store: BrowserStore;
let session: Session;
let actions: BrowserActions;
beforeEach(async () => {
  useAvailableBrowser();
  actions = browserActions;
  fs.rmSync(root, { recursive: true, force: true });
  loginFixture = testLoginStore(`${root}/browser`);
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(loginFixture.store);
  await runMigrations(await initTestDb());
  for (const id of ['main-q', 'browser-q', 'external-q'])
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  await getDb().run(
    `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
    'main-q',
    'browser-q',
  );
  session = (await resolveSystemSession('browser-q', 'system:a2a:main-q:errand')).session;
  store = new BrowserStore();
});
afterEach(async () => {
  setBrowserAdmissionReady(false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

it('rechecks operator enablement for a previously live browser job', async () => {
  const file = `${root}/browser`;
  fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });

  vi.stubEnv('GWS_EA_BROWSER_ROOT', file);
  setBrowserAdmissionReady(true);
  const input = {
    actor: { kind: 'agent' as const, agentGroupId: session.agent_group_id, sessionId: session.id },
    payload: {},
  };
  expect(await guard(browserRequestGuard, input)).toMatchObject({ effect: 'allow' });
  setBrowserAdmissionReady(false);
  expect(await guard(browserRequestGuard, input)).toMatchObject({ effect: 'deny' });
  setBrowserAdmissionReady(true);
  vi.stubEnv('GWS_EA_BROWSER_ROOT', '');
  expect(await guard(browserRequestGuard, input)).toMatchObject({
    effect: 'deny',
    reason: expect.stringMatching(/browser root.*Chrome/),
  });
});

const runtime = {
  async pageForJob(): Promise<never> {
    throw new Error('This test must not launch Chrome');
  },
  async connection(): Promise<never> {
    throw new Error('This test must not launch Chrome');
  },
  async closeJob(): Promise<void> {},
  withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
  onDisconnected(): () => void {
    return () => undefined;
  },
};
function createQueue(runtimeArg: BrowserQueue['runtime']): BrowserQueue {
  return new BrowserQueue(store, runtimeArg, actions, browserQueueFollowUps);
}

function responses(): unknown[] {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
  try {
    return (
      db.prepare("SELECT content FROM messages_in WHERE id LIKE 'action-resp-%'").all() as { content: string }[]
    ).map((r) => JSON.parse(r.content) as unknown);
  } finally {
    db.close();
  }
}

function stubOwnedChrome(options?: { stallCloseOn?: (index: number) => boolean; onStalledClose?: () => void }) {
  const events = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    pid: 23456,
    exitCode: null as number | null,
    signalCode: null,
  });
  let connected = true;
  const attached = {
    child,
    debuggerPort: 45679,
    browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
    close: vi.fn(async () => {
      connected = false;
      child.exitCode = 0;
      events.emit('disconnected');
    }),
  } as unknown as ChromeConnection;
  vi.spyOn(chrome, 'spawnChrome').mockResolvedValue({ child: child as ChildProcess, debuggerPort: 45679 });
  vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
  vi.spyOn(chrome, 'stopChrome').mockImplementation(async () => {
    child.exitCode = 0;
  });
  vi.spyOn(connection, 'connectChrome').mockResolvedValue(attached);
  vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
  let released = false;
  const stalledCloses: Array<() => void> = [];
  const releaseClose = (): void => {
    released = true;
    while (stalledCloses.length) stalledCloses.pop()?.();
  };
  let index = 0;
  vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
    const current = index++;
    const pageEvents = new EventEmitter();
    let closed = false;
    const markClosed = (): void => {
      if (closed) return;
      closed = true;
      pageEvents.emit('close');
    };
    return Object.assign(pageEvents, {
      context: () => ({ browser: () => attached.browser }),
      isClosed: () => closed,
      close: vi.fn(() => {
        if (options?.stallCloseOn?.(current) && !released) {
          options.onStalledClose?.();
          return new Promise<void>((resolve) => {
            stalledCloses.push(() => {
              markClosed();
              resolve();
            });
          });
        }
        markClosed();
        return Promise.resolve();
      }),
    }) as unknown as Page;
  });
  return { attached, releaseClose };
}

it('finishes queue work when Chrome stops answering page close while preserving another worker', async () => {
  const file = `${root}/stalled-close-browser`;
  await ensureBrowserPaths(browserPaths(file));
  vi.stubEnv('GWS_EA_BROWSER_ROOT', file);
  vi.spyOn(availability, 'browserAvailability').mockResolvedValue({
    available: true,
    paths: browserPaths(file),
    chromePath: process.execPath,
  });
  let closeStarted!: () => void;
  const stalledCloseCalled = new Promise<void>((resolve) => {
    closeStarted = resolve;
  });
  // Index 0 = launch probe, index 1 = otherJob page, index 2 = job page (whose close stalls).
  const { releaseClose } = stubOwnedChrome({
    stallCloseOn: (index) => index === 2,
    onStalledClose: () => closeStarted(),
  });
  const other = (await resolveSystemSession('browser-q', 'system:a2a:main-q:stalled-other')).session;
  const job = await store.jobForSession(session);
  const otherJob = await store.jobForSession(other);
  if (!job || !otherJob) throw new Error('Missing native jobs');
  const live = new Set([session.id, other.id]);
  vi.spyOn(containerRunner, 'isContainerRunning').mockImplementation((id) => live.has(id));
  const host = getBrowserRuntime();
  let page: Page | undefined;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        page = await context.page();
        live.delete(session.id);
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(host);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const withinRealTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
    let timeout: ReturnType<typeof realSetTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = realSetTimeout(() => {
          void promise.catch(() => undefined);
          reject(new Error(message));
        }, ms);
      }),
    ]).finally(() => {
      if (timeout !== undefined) realClearTimeout(timeout);
    });
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const otherPage = await host.pageForJob(otherJob.id);
    await recoverAndStartBrowserQueue(queue);
    await queue.accept('browser', {}, session, 'stalled-close');
    const idle = queue.idle();
    await withinRealTimeout(stalledCloseCalled, 2_000, 'Timed out waiting for stalled page close');
    expect(page?.close).toHaveBeenCalled();
    // JobWindows bounds a stalled page.close() at 5s so it never blocks the queue.
    await vi.advanceTimersByTimeAsync(5_001);
    await withinRealTimeout(idle, 2_000, 'Page disposal blocked the queue');
    expect(responses()).toEqual([
      expect.objectContaining({ requestId: 'stalled-close', frame: expect.objectContaining({ ok: true }) }),
    ]);
    expect(await queue.tryWithJobLocks([job.id], async () => true)).toEqual({ acquired: true, value: true });
    expect(otherPage.isClosed()).toBe(false);
    expect(host.state().chrome.state).toBe('running');
  } finally {
    releaseClose();
    vi.useRealTimers();
    try {
      await Promise.all([queue.stop(), host.stop()]);
    } finally {
      vi.restoreAllMocks();
    }
  }
});

it('releases pages through the production worker-exit and native-store wiring', async () => {
  const file = `${root}/retention-browser`;
  await ensureBrowserPaths(browserPaths(file));
  vi.stubEnv('GWS_EA_BROWSER_ROOT', file);
  vi.spyOn(availability, 'browserAvailability').mockResolvedValue({
    available: true,
    paths: browserPaths(file),
    chromePath: process.execPath,
  });
  stubOwnedChrome();
  const [operation, worker, checkout, ordinary] = await Promise.all(
    ['operation', 'worker', 'checkout', 'ordinary'].map(async (name) => {
      const owner = (await resolveSystemSession('browser-q', `system:a2a:main-q:retention-${name}`)).session;
      const job = await store.jobForSession(owner);
      if (!job) throw new Error('Missing native job');
      return { session: owner, job };
    }),
  );
  const live = new Set([operation.session.id, worker.session.id, checkout.session.id, ordinary.session.id]);
  vi.spyOn(containerRunner, 'isContainerRunning').mockImplementation((id) => live.has(id));
  const at = new Date().toISOString();
  expect(await store.hasCheckoutPageHold(checkout.job.id)).toBe(false);
  await store.accept(operation.job, operation.session, 'host-work', 'browser', {}, 5_000);
  await getDb().run(
    `INSERT INTO gws_ea_browser_purchase_cards(id,job_id,request_id,status,facts_json,bounds_json,exception_ids_json,expires_at,created_at)
     VALUES('retention-card',?,'retention-card-request','open','{}','{}','[]',?,?)`,
    checkout.job.id,
    at,
    at,
  );
  await createPendingApproval({
    approval_id: 'ordinary-approval',
    session_id: ordinary.session.id,
    request_id: 'ordinary-approval',
    action: 'ordinary-action',
    payload: '{}',
    created_at: at,
    title: 'Ordinary approval',
    options_json: '[]',
  });
  const host = getBrowserRuntime();
  try {
    const [operationPage, workerPage, checkoutPage, ordinaryPage] = await host.withActivity(async () =>
      Promise.all([operation, worker, checkout, ordinary].map(({ job }) => host.pageForJob(job.id))),
    );
    live.clear();
    live.add(worker.session.id);
    await notifyContainerStopped(operation.session.id);
    expect(operationPage.isClosed()).toBe(false);
    expect(workerPage.isClosed()).toBe(false);
    expect(checkoutPage.isClosed()).toBe(false);
    expect(ordinaryPage.isClosed()).toBe(true);
    await getDb().run('UPDATE gws_ea_browser_requests SET answered_at = ? WHERE job_id = ?', at, operation.job.id);
    await notifyContainerStopped(operation.session.id);
    expect(operationPage.isClosed()).toBe(true);
    await getDb().run("UPDATE gws_ea_browser_purchase_cards SET status = 'approved' WHERE id = 'retention-card'");
    await getDb().run(
      `INSERT INTO gws_ea_browser_authorities(id,job_id,card_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at)
       VALUES('retention-authority',?,'retention-card','checkout','live','{}','{}','[]','retention-attempt',?,?)`,
      checkout.job.id,
      at,
      at,
    );
    await notifyContainerStopped(checkout.session.id);
    expect(checkoutPage.isClosed()).toBe(false);
    await getDb().run("UPDATE gws_ea_browser_authorities SET state = 'committing' WHERE id = 'retention-authority'");
    await notifyContainerStopped(checkout.session.id);
    expect(checkoutPage.isClosed()).toBe(false);
    await getDb().run(
      "UPDATE gws_ea_browser_authorities SET state = 'live', kind = 'watch' WHERE id = 'retention-authority'",
    );
    expect(await store.hasCheckoutPageHold(checkout.job.id)).toBe(false);
    await getDb().run(
      "UPDATE gws_ea_browser_authorities SET state = 'unknown', kind = 'checkout' WHERE id = 'retention-authority'",
    );
    live.clear();
    await notifyContainerStopped(worker.session.id);
    expect(checkoutPage.isClosed()).toBe(true);
    expect(workerPage.isClosed()).toBe(true);
  } finally {
    await host.stop();
    vi.restoreAllMocks();
  }
});

it('persists observed HTTP response evidence with the exact request answer without network payloads', async () => {
  const events = new EventEmitter();
  const page = Object.assign(events, {
    context: () => ({ browser: () => ({ version: () => '155.0.0.0' }) }),
  }) as unknown as Page;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        await context.page();
        const networkRequest = {
          url: () => 'https://fixture.example/private-secret-sentinel?token=secret-sentinel',
          method: () => 'GET',
          resourceType: () => 'document',
          redirectedFrom: () => null,
          headers: () => {
            throw new Error('Diagnostics must never read headers');
          },
          postData: () => {
            throw new Error('Diagnostics must never read bodies');
          },
        };
        events.emit('request', networkRequest);
        events.emit('response', { request: () => networkRequest, status: () => 403 });
        events.emit('requestfinished', networkRequest);
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue({ ...runtime, pageForJob: async () => page });
  await recoverAndStartBrowserQueue(queue);
  await queue.accept('browser', {}, session, 'diagnostic-response');
  await queue.idle();
  const request = await store.request(browserRequestId(session.id, 'diagnostic-response'));
  const answer: unknown = JSON.parse(request?.answer_json ?? 'null');
  expect(answer).toMatchObject({
    data: {
      diagnostics: {
        schema_version: 1,
        request_id: browserRequestId(session.id, 'diagnostic-response'),
        runtime: { chrome: '155.0.0.0', playwright: expect.stringMatching(/^\d+\.\d+\.\d+/u) },
        events: [
          { source: 'http_response', site: 'fixture.example', method: 'GET', resource: 'document', status: 403 },
        ],
      },
    },
  });
  expect(JSON.stringify(answer)).not.toContain('secret-sentinel');
  await queue.stop();
});

it('sanitizes native refusals and internal TypeErrors before commit while preserving uncertainty after a commit marker', async () => {
  actions = {
    ...actions,
    browser: {
      validate: (content) => ({ marked: content.marked === true, internal: content.internal === true }),
      async execute(context, payload) {
        if (payload.marked) await context.markCommitStarted();
        if (payload.internal) throw new TypeError('private-runtime-sentinel https://example.com/?token=private');
        throw forbidden('The bound authentication field is no longer safe.');
      },
    },
  };
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  try {
    await queue.accept('browser', {}, session, 'refused-before');
    await queue.accept('browser', { marked: true }, session, 'refused-after');
    await queue.accept('browser', { internal: true }, session, 'type-error');
    await queue.accept('browser', { internal: true, marked: true }, session, 'type-error-marked');
    await queue.idle();
    expect(responses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: 'refused-before',
          frame: {
            id: 'refused-before',
            ok: false,
            error: { code: 'forbidden', message: 'The bound authentication field is no longer safe.' },
          },
        }),
        expect.objectContaining({
          requestId: 'refused-after',
          frame: expect.objectContaining({
            ok: true,
            data: expect.objectContaining({ reason: 'unconfirmed', repeat_safe: false }),
          }),
        }),
        expect.objectContaining({
          requestId: 'type-error',
          frame: {
            id: 'type-error',
            ok: false,
            error: {
              code: 'handler-error',
              message: 'The browser action failed unexpectedly.',
              metadata: {
                diagnostics: expect.objectContaining({
                  request_id: browserRequestId(session.id, 'type-error'),
                  events: [expect.objectContaining({ source: 'runtime_error', category: 'execution' })],
                }),
              },
            },
          },
        }),
        expect.objectContaining({
          requestId: 'type-error-marked',
          frame: expect.objectContaining({
            ok: true,
            data: expect.objectContaining({ reason: 'unconfirmed', repeat_safe: false }),
          }),
        }),
      ]),
    );
    expect(JSON.stringify(responses())).not.toContain('private-runtime-sentinel');
  } finally {
    await queue.stop();
  }
});

it('blocks the whole site before delivering an uncertain marked purchase answer', async () => {
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        await context.markCommitStarted();
        const at = new Date().toISOString();
        await store.db.run(
          `INSERT INTO gws_ea_browser_authorities
         (id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at,commit_request_id)
         VALUES(?,?,'checkout','committing',?,'{}','[]',?,?,?,?)`,
          'marked-authority',
          context.job.id,
          JSON.stringify({ site: 'amazon.com' }),
          'marked-attempt',
          new Date(Date.now() + 60_000).toISOString(),
          at,
          context.request.id,
        );
        await store.db.run(
          `INSERT INTO gws_ea_browser_purchase_attempts(id,authority_id,job_id,site,facts_json,attempted_at)
         VALUES(?,?,?,'amazon.com',?,?)`,
          'marked-attempt',
          'marked-authority',
          context.job.id,
          JSON.stringify({ site: 'amazon.com' }),
          at,
        );
        throw new Error('The browser disconnected after the durable commit marker');
      },
      async deliverAnswer() {
        expect(
          await store.db.get('SELECT site FROM gws_ea_browser_purchase_blocks WHERE site = ?', 'amazon.com'),
        ).toEqual({ site: 'amazon.com' });
      },
    },
  };
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  await queue.accept('browser', {}, session, 'marked-purchase');
  await queue.idle();
  expect(await store.db.get('SELECT site FROM gws_ea_browser_purchase_blocks WHERE site = ?', 'amazon.com')).toEqual({
    site: 'amazon.com',
  });
  expect(await store.request(browserRequestId(session.id, 'marked-purchase'))).toMatchObject({
    delivered_at: expect.any(String),
  });
  await queue.stop();
});

it('retries a delegated terminal answer from its durable frame after startup interruption', async () => {
  let unavailable = true;
  const delivered: unknown[] = [];
  let executions = 0;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        executions++;
        return { status: 'completed' };
      },
      async deliverAnswer(_request, frame) {
        delivered.push(frame);
        if (unavailable) throw new Error('The main mailbox is unavailable');
      },
    },
  };
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Expected browser job');
  await store.accept(job, session, 'terminal-recovery', 'browser', {}, 90_000);
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  const id = browserRequestId(session.id, 'terminal-recovery');
  const first = await store.request(id);
  expect(first).toMatchObject({ answered_at: expect.any(String), delivered_at: null });
  expect(delivered).not.toEqual([]);
  expect(delivered[0]).toMatchObject({ id: 'terminal-recovery', data: { reason: 'interrupted' } });
  expect(responses()).toHaveLength(1);
  unavailable = false;
  await queue.retryAnswers();
  expect(await store.request(id)).toMatchObject({ delivered_at: expect.any(String) });
  expect(delivered.at(-1)).toEqual(delivered[0]);
  expect(responses()).toHaveLength(1);
  expect(executions).toBe(0);
  await queue.stop();
});

it('wakes an interrupted internal purchase after restart without consuming or pressing its authority', async () => {
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Expected browser job');
  const at = new Date().toISOString();
  await store.db.run(
    `INSERT INTO gws_ea_browser_authorities
     (id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at)
     VALUES('restart-live',?,'checkout','live',?,'{}','[]','restart-attempt',?,?)`,
    job.id,
    JSON.stringify({ site: 'amazon.com' }),
    new Date(Date.now() + 60_000).toISOString(),
    at,
  );
  const queue = createQueue(runtime);
  await queue.accept('browser_purchase_commit', { authority_id: 'restart-live' }, session, 'internal-restart');
  await recoverAndStartBrowserQueue(queue);
  await queue.idle();
  const notes = (): Array<{ kind: string; trigger: number; content: string }> => {
    const inbound = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
    try {
      return inbound
        .prepare("SELECT kind,trigger,content FROM messages_in WHERE id LIKE 'browser-commit-%'")
        .all() as Array<{ kind: string; trigger: number; content: string }>;
    } finally {
      inbound.close();
    }
  };
  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toMatchObject({ kind: 'chat', trigger: 1 });
  const envelope = JSON.parse(notes()[0].content) as { text: string };
  expect(JSON.parse(envelope.text)).toMatchObject({
    type: 'browser_purchase_outcome',
    reason: 'interrupted',
    authority_id: 'restart-live',
    authority_unspent: true,
    safe_to_rebuild: true,
  });
  await queue.retryAnswers();
  expect(notes()).toHaveLength(1);
  expect(
    await store.db.get('SELECT state,commit_started_at FROM gws_ea_browser_authorities WHERE id = ?', 'restart-live'),
  ).toEqual({ state: 'live', commit_started_at: null });
  expect(await store.db.all('SELECT * FROM gws_ea_browser_purchase_attempts')).toEqual([]);
  await queue.stop();
});

it('refuses main, external-email, a foreign thread and cancelled browser jobs', async () => {
  const queue = createQueue(runtime);
  for (const id of ['main-q', 'external-q']) {
    const other = (await resolveSystemSession(id, 'system:a2a:main-q:other')).session;
    await expect(queue.accept('browser', {}, other, 'r1')).rejects.toThrow('live browser job');
  }
  const foreign = (await resolveSystemSession('browser-q', 'system:a2a:external-q:other')).session;
  await expect(queue.accept('browser', {}, foreign, 'r2')).rejects.toThrow('live browser job');
  await store.jobForSession(session);
  await getDb().run('UPDATE gws_ea_browser_jobs SET cancelled = 1');
  await expect(queue.accept('browser', {}, session, 'r3')).rejects.toThrow('live browser job');
});

it('accepts without waiting, never executes replays, and persists a timed answer once', async () => {
  let release!: () => void;
  let entered!: () => void;
  let runs = 0;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        runs++;
        entered();
        await waiting;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  await queue.accept('browser', {}, session, 'r-running');
  await queue.accept('browser', {}, session, 'r-running');
  await started;
  expect(runs).toBe(1);
  expect(responses()).toEqual([]);
  release();
  await queue.idle();
  await queue.accept('browser', {}, session, 'r-running');
  await queue.idle();
  expect(runs).toBe(1);
  const request = await store.request(browserRequestId(session.id, 'r-running'));
  expect(request).toMatchObject({
    accepted_at: expect.any(String),
    started_at: expect.any(String),
    answered_at: expect.any(String),
    delivered_at: expect.any(String),
  });
  expect(responses()).toHaveLength(1);
  await queue.stop();
});

it('answers pre-crash requests interrupted or unknown once before new workers start', async () => {
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Expected real browser job');
  await store.accept(job, session, 'r-interrupted', 'browser', {}, 90_000);
  await store.accept(job, session, 'r-unknown', 'browser', {}, 90_000);
  await markBrowserRequestCommitStarted(getDb(), browserRequestId(session.id, 'r-unknown'));
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  await queue.stop();
  const restarted = createQueue(runtime);
  await recoverAndStartBrowserQueue(restarted);
  expect(responses()).toHaveLength(2);
  expect(responses()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: 'r-interrupted',
        frame: expect.objectContaining({ data: expect.objectContaining({ reason: 'interrupted', repeat_safe: true }) }),
      }),
      expect.objectContaining({
        requestId: 'r-unknown',
        frame: expect.objectContaining({
          data: expect.objectContaining({ reason: 'unconfirmed', repeat_safe: false }),
        }),
      }),
    ]),
  );
  await restarted.stop();
});

it('expires a request waiting behind a batch without executing it', async () => {
  let runs = 0;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        runs++;
        entered();
        await held;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(runtime);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await recoverAndStartBrowserQueue(queue);
    await queue.accept('browser', {}, session, 'long');
    await started;
    await queue.accept('browser', { budget_ms: 1 }, session, 'expired');
    await vi.advanceTimersByTimeAsync(10);
    release();
    await queue.idle();
    expect(runs).toBe(1);
    expect(responses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: 'expired',
          frame: expect.objectContaining({ data: expect.objectContaining({ reason: 'timeout', repeat_safe: true }) }),
        }),
      ]),
    );
  } finally {
    release();
    try {
      await queue.stop();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('clears a failed context deadline before recovery gives the job a replacement page', async () => {
  let open = true;
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ browser: () => ({ version: () => '155.0.0.0' }) }),
    isClosed: () => !open,
    close: async () => {
      open = false;
    },
  }) as unknown as Page;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        await context.page();
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue({ ...runtime, pageForJob: async () => page, closeJob: async () => page.close() });
  let entered!: () => void;
  const loading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let rejectContext!: (error: Error) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectContext = reject;
  });
  void failure.catch(() => undefined);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await recoverAndStartBrowserQueue(queue);
    const getJob = store.getJob.bind(store);
    let failed = false;
    const lookup = vi.spyOn(store, 'getJob').mockImplementation(async (jobId) => {
      const first = await store.request(browserRequestId(session.id, 'failed-context'));
      if (first?.started_at && !failed) {
        failed = true;
        entered();
        return failure;
      }
      return getJob(jobId);
    });
    await queue.accept('browser', { budget_ms: 100 }, session, 'failed-context');
    await loading;
    const idle = queue.idle();
    rejectContext(new Error('Transient context read failure'));
    await expect(idle).rejects.toThrow('Transient context read failure');
    lookup.mockRestore();
    expect(await store.request(browserRequestId(session.id, 'failed-context'))).toMatchObject({
      started_at: expect.any(String),
      answered_at: null,
    });
    await queue.accept('browser', { budget_ms: 1_000 }, session, 'replacement-page');
    await queue.idle();
    expect(responses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: 'failed-context',
          frame: expect.objectContaining({
            data: expect.objectContaining({ reason: 'interrupted' }),
          }),
        }),
        expect.objectContaining({
          requestId: 'replacement-page',
          frame: expect.objectContaining({
            data: expect.objectContaining({ status: 'completed' }),
          }),
        }),
      ]),
    );
    await vi.advanceTimersByTimeAsync(101);
    expect(page.isClosed()).toBe(false);
    expect(responses()).toHaveLength(2);
  } finally {
    rejectContext(new Error('Test cleanup'));
    try {
      await queue.stop();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }
});

it('does not strand acceptance at the final empty-read boundary', async () => {
  let runs = 0;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        runs++;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  const pending = store.nextPending.bind(store);
  let inserted = false;
  vi.spyOn(store, 'nextPending').mockImplementation(async (jobId) => {
    const result = await pending(jobId);
    if (jobId && !result && !inserted) {
      inserted = true;
      await queue.accept('browser', {}, session, 'boundary-second');
    }
    return result;
  });
  await queue.accept('browser', {}, session, 'boundary-first');
  await queue.idle();
  expect(runs).toBe(2);
  expect(responses()).toHaveLength(2);
  await queue.stop();
});

it('keeps a timed-out job locked until its late operation settles and forbids any late page access', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pageForJob = vi.fn(runtime.pageForJob);
  let lateRefused = false;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        entered();
        await held;
        await expect(context.page()).rejects.toThrow('no longer active');
        expect(pageForJob).not.toHaveBeenCalled();
        lateRefused = true;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue({ ...runtime, pageForJob });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await recoverAndStartBrowserQueue(queue);
    await queue.accept('browser', { budget_ms: 5 }, session, 'late-1');
    await started;
    await vi.advanceTimersByTimeAsync(10);
    expect(responses()).toHaveLength(1);
    expect(responses()).toEqual([
      expect.objectContaining({
        frame: expect.objectContaining({ data: expect.objectContaining({ reason: 'timeout', repeat_safe: false }) }),
      }),
    ]);
    release();
    await queue.idle();
    expect(lateRefused).toBe(true);
    expect(pageForJob).not.toHaveBeenCalled();
    expect(responses()).toHaveLength(1);
  } finally {
    release();
    try {
      await queue.stop();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('closes a page acquired after timeout before another owner can take the job', async () => {
  let release!: () => void;
  let entered!: () => void;
  let markCloseStarted!: () => void;
  let releaseClose!: () => void;
  let markExecutionDone!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const closeStarted = new Promise<void>((resolve) => {
    markCloseStarted = resolve;
  });
  const closeHeld = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const executionDone = new Promise<void>((resolve) => {
    markExecutionDone = resolve;
  });
  const close = vi.fn(() => {
    markCloseStarted();
    return closeHeld;
  });
  const page = { close } as unknown as Page;
  let refused = false;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute(context) {
        await expect(context.page()).rejects.toThrow();
        refused = true;
        markExecutionDone();
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue({
    ...runtime,
    pageForJob: async () => {
      entered();
      await held;
      return page;
    },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await recoverAndStartBrowserQueue(queue);
    await queue.accept('browser', { budget_ms: 10 }, session, 'late-page');
    await waiting;
    await vi.advanceTimersByTimeAsync(15);
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected native job');
    expect(await queue.tryWithJobLocks([job.id], async () => 'replacement')).toEqual({ acquired: false });
    release();
    await closeStarted;
    await executionDone;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(close).toHaveBeenCalledOnce();
    expect(refused).toBe(true);
    expect(await queue.tryWithJobLocks([job.id], async () => 'replacement')).toEqual({ acquired: false });
    releaseClose();
    await queue.idle();
    expect(await queue.tryWithJobLocks([job.id], async () => 'replacement')).toEqual({
      acquired: true,
      value: 'replacement',
    });
  } finally {
    release();
    releaseClose();
    try {
      await queue.stop();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('bounds a real watch check with its own provenance and keeps late work quarantined', async () => {
  const file = `${root}/browser`;
  fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });

  vi.stubEnv('GWS_EA_BROWSER_ROOT', file);
  const queue = createQueue({ ...runtime, connection: async () => ({}) as ChromeConnection });
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Expected native job');
  const at = new Date().toISOString();
  await store.db.run(
    `INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at)
     VALUES('native-check','resy.com','timer',?,?)`,
    at,
    at,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const executing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const close = vi.fn(async () => undefined);
  const page = { close } as unknown as Page;
  const signedOutPage = vi
    .spyOn(signedOut, 'withSignedOutBrowserPage')
    .mockImplementation(async (_connection, run) => run(page));
  let lateRefused = false;
  const replay = vi.spyOn(executor, 'executeBrowserBatch').mockImplementation(async (context) => {
    expect(context).toMatchObject({ kind: 'watch_check', check: { id: 'native-check' } });
    expect(context).not.toHaveProperty('request');
    entered();
    await held;
    await expect(context.page()).rejects.toThrow();
    lateRefused = true;
    return { status: 'stopped', reason: 'timeout', repeat_safe: true };
  });
  vi.useFakeTimers();
  const running = runBrowserWatchCheck(
    queue,
    {
      id: 'native-check',
      jobId: job.id,
      site: 'resy.com',
      address: 'https://resy.com/venue?seats=2',
      ignoreText: [],
      subtractiveSelectors: [],
      consentCookies: [],
    },
    new AbortController().signal,
  );
  try {
    await executing;
    await vi.advanceTimersByTimeAsync(90_001);
    expect(close).toHaveBeenCalledOnce();
    expect(await queue.tryWithJobLocks([job.id], async () => 'replacement')).toEqual({ acquired: false });
    expect(await store.db.all('SELECT id FROM gws_ea_browser_requests')).toEqual([]);
    expect(await store.db.get('SELECT id,finished_at FROM gws_ea_browser_watch_checks')).toEqual({
      id: 'native-check',
      finished_at: null,
    });
    release();
    expect(await running).toEqual({ status: 'failed' });
    expect(lateRefused).toBe(true);
    expect(await queue.tryWithJobLocks([job.id], async () => 'replacement')).toEqual({
      acquired: true,
      value: 'replacement',
    });
  } finally {
    release();
    try {
      await running;
    } finally {
      vi.useRealTimers();
      replay.mockRestore();
      signedOutPage.mockRestore();
    }
  }
});

it('settles another job when one feature cannot recover its interrupted request', async () => {
  let entered!: () => void;
  const bothRunning = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let executing = 0;
  actions = {
    ...actions,
    browser: {
      validate: (content) => ({ fail: content.fail === true }),
      async execute(context) {
        if (++executing === 2) entered();
        await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { status: 'completed' };
      },
      async recover(request) {
        if ((JSON.parse(request.payload_json) as { fail: boolean }).fail) throw new Error('Feature recovery failed');
        return undefined;
      },
    },
  };
  const closed: string[] = [];
  const queue = createQueue({
    ...runtime,
    closeJob: async (jobId) => {
      closed.push(jobId);
    },
  });
  await recoverAndStartBrowserQueue(queue);
  const other = (await resolveSystemSession('browser-q', 'system:a2a:main-q:unrelated-stop')).session;
  await queue.accept('browser', { fail: true }, session, 'failed-feature');
  await queue.accept('browser', {}, other, 'unrelated-stop');
  await bothRunning;
  await expect(queue.interruptRunning()).rejects.toThrow('Feature recovery failed');
  await queue.idle().catch(() => undefined);
  expect(await store.request(browserRequestId(other.id, 'unrelated-stop'))).toMatchObject({
    answered_at: expect.any(String),
    delivered_at: expect.any(String),
  });
  expect(closed).toEqual(expect.arrayContaining([session.thread_id, other.thread_id]));
  expect(closed).toHaveLength(2);
  await queue.stop();
});

it('recovers orphaned started requests without executing them or spinning the drain', async () => {
  let runs = 0;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        runs++;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(runtime);
  await recoverAndStartBrowserQueue(queue);
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Expected browser job');
  for (const id of ['orphan-before', 'orphan-marked']) {
    await store.accept(job, session, id, 'browser', {}, 90_000);
    await store.start(browserRequestId(session.id, id));
  }
  await markBrowserRequestCommitStarted(store.db, browserRequestId(session.id, 'orphan-marked'));
  const pending = store.nextPending.bind(store);
  let reads = 0;
  vi.spyOn(store, 'nextPending').mockImplementation(async (jobId) => {
    if (++reads > 8) throw new Error('Bounded test detected a spinning drain');
    return pending(jobId);
  });
  queue.wake(job.id);
  await queue.idle();
  expect(runs).toBe(0);
  expect(responses()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: 'orphan-before',
        frame: expect.objectContaining({
          data: expect.objectContaining({ reason: 'interrupted', repeat_safe: false }),
        }),
      }),
      expect.objectContaining({
        requestId: 'orphan-marked',
        frame: expect.objectContaining({
          data: expect.objectContaining({ reason: 'unconfirmed', repeat_safe: false }),
        }),
      }),
    ]),
  );
  expect(responses()).toHaveLength(2);
  await queue.stop();
});

it('defers a failed durable answer until the periodic retry instead of immediately spinning', async () => {
  let runs = 0;
  actions = {
    ...actions,
    browser: {
      validate: () => ({}),
      async execute() {
        runs++;
        return { status: 'completed' };
      },
    },
  };
  const queue = createQueue(runtime);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await recoverAndStartBrowserQueue(queue);
    const pending = store.nextPending.bind(store);
    let reads = 0;
    const pendingSpy = vi.spyOn(store, 'nextPending').mockImplementation(async (jobId) => {
      if (++reads > 8) throw new Error('Bounded test detected repeated immediate retries');
      return pending(jobId);
    });
    const answerSpy = vi.spyOn(store, 'answer').mockRejectedValue(new Error('Disk full'));
    await queue.accept('browser', {}, session, 'disk-failure');
    await queue.idle().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    await queue.idle().catch(() => undefined);
    expect(reads).toBeLessThanOrEqual(2);
    expect(runs).toBe(1);
    expect(responses()).toEqual([]);
    answerSpy.mockRestore();
    pendingSpy.mockRestore();
    await queue.retryAnswers();
    await queue.idle();
    expect(runs).toBe(1);
    expect(responses()).toHaveLength(1);
    expect(responses()).toEqual([
      expect.objectContaining({
        frame: expect.objectContaining({ data: expect.objectContaining({ reason: 'interrupted' }) }),
      }),
    ]);
  } finally {
    try {
      await queue.stop();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('does not queue a signed-out check behind an active errand and acquires its job set atomically', async () => {
  const queue = createQueue(runtime);
  let release!: () => void;
  const held = queue.withJobLock(
    'checkout-owner',
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const operation = vi.fn(async () => 'ran');
  expect(await queue.tryWithJobLocks(['watch', 'checkout-owner'], operation)).toEqual({ acquired: false });
  expect(operation).not.toHaveBeenCalled();
  expect(await queue.tryWithJobLocks(['watch'], operation)).toEqual({ acquired: true, value: 'ran' });
  release();
  await held;
  expect(await queue.tryWithJobLocks(['watch', 'checkout-owner'], operation)).toEqual({ acquired: true, value: 'ran' });
});

it('refuses signed-out watch checks before opening Chrome across active lease, held purchase, and missing or conflicting credential leases', async () => {
  const connection = vi.fn(async () => {
    throw new Error('A held site must not open Chrome');
  });
  const queue = createQueue({ ...runtime, connection });
  const job = await store.jobForSession(session);
  if (!job) throw new Error('Missing native job');
  const ownerSession = (await resolveSystemSession('browser-q', 'system:a2a:main-q:checkout')).session;
  const owner = await store.jobForSession(ownerSession);
  if (!owner) throw new Error('Missing native checkout job');
  const watchInput = {
    id: 'check',
    jobId: job.id,
    site: 'resy.com',
    address: 'https://resy.com/venue?seats=2',
    ignoreText: [],
    subtractiveSelectors: [],
    consentCookies: [],
  };

  // 1. Ordinary active lease held by another job.
  await queue.leases.acquire(owner.id, 'https://resy.com');
  expect(await runBrowserWatchCheck(queue, watchInput, new AbortController().signal)).toEqual({ status: 'site_busy' });
  expect(await getDb().get('SELECT job_id,state FROM gws_ea_browser_site_leases WHERE site=?', 'resy.com')).toEqual({
    job_id: owner.id,
    state: 'active',
  });

  // 2. Pending checkout held exclusively while its owning job holds the job lock.
  await queue.leases.holdForPurchase(owner.id, 'resy.com');
  const at = new Date().toISOString();
  await getDb().run(
    `INSERT INTO gws_ea_browser_purchase_cards(id,job_id,request_id,status,facts_json,bounds_json,exception_ids_json,expires_at,created_at) VALUES('held-card',?,'card-request','open',?,'{}','[]',?,?)`,
    owner.id,
    JSON.stringify({ site: 'resy.com' }),
    new Date(Date.now() + 60_000).toISOString(),
    at,
  );
  let release!: () => void;
  const heldLock = queue.withJobLock(
    owner.id,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  try {
    expect(await runBrowserWatchCheck(queue, watchInput, new AbortController().signal)).toEqual({
      status: 'site_busy',
    });
    expect(await getDb().get('SELECT job_id,state FROM gws_ea_browser_site_leases WHERE site=?', 'resy.com')).toEqual({
      job_id: owner.id,
      state: 'purchase',
    });
  } finally {
    release();
    await heldLock;
  }

  // 3. Disclosed credential attempt with either missing or conflicting lease row.
  await getDb().run('DELETE FROM gws_ea_browser_purchase_cards');
  await getDb().run('DELETE FROM gws_ea_browser_site_leases');
  const held = await credentialAttempts.prepareSignup({
    jobId: 'system:a2a:main-q:lost',
    origin: 'https://resy.com',
    username: 'soren_handle',
  });
  if (held.status !== 'prepared') throw new Error(held.status);
  await credentialAttempts.disclose(held.attempt.id, { jobId: held.attempt.job_id, origin: 'https://resy.com' });
  expect(await runBrowserWatchCheck(queue, watchInput, new AbortController().signal)).toEqual({ status: 'site_busy' });
  await queue.leases.acquire(job.id, 'https://resy.com');
  expect(await runBrowserWatchCheck(queue, watchInput, new AbortController().signal)).toEqual({ status: 'site_busy' });
  expect(connection).not.toHaveBeenCalled();
});

describe('an authorized credential operation cut off after disclosure', () => {
  let authority: string;
  const ref = (n: number) => ({ ref: `e${n}`, generation: 2 });
  const form = () => ({ authority, username: ref(1), new_password: ref(2), activate: ref(3) });

  async function attempt(job: BrowserJob, phase: string): Promise<void> {
    const origin = 'https://accounts.shop.example';
    const result = await credentialAttempts.prepareSignup({
      jobId: job.id,
      origin,
      username: 'morgan.ellery@example.com',
    });
    if (result.status !== 'prepared') throw new Error(result.status);
    authority = result.attempt.id;
    if (phase !== 'saved') {
      await credentialAttempts.disclose(authority, { jobId: job.id, origin });
      if (phase === 'awaiting_verification') await credentialAttempts.markAwaitingVerification(authority);
    }
  }
  const read = () => credentialAttempts.get(authority);
  const answer = (requestId: string) =>
    (responses() as Array<{ requestId: string; frame: { data?: Record<string, unknown> } }>).find(
      (response) => response.requestId === requestId,
    )?.frame.data;
  async function noPurchaseRecords(): Promise<void> {
    for (const table of [
      'gws_ea_browser_authorities',
      'gws_ea_browser_purchase_attempts',
      'gws_ea_browser_purchase_blocks',
      'gws_ea_browser_pending_commits',
    ])
      expect(await store.db.all(`SELECT * FROM ${table}`)).toEqual([]);
  }

  it('reports a committed signup and rotation when rollback restores their requests before start', async () => {
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Missing browser job');
    const origin = 'https://accounts.shop.example';
    const username = 'soren_handle';
    const signup = await credentialAttempts.prepareSignup({ jobId: job.id, origin, username });
    if (signup.status !== 'prepared') throw new Error(signup.status);
    authority = signup.attempt.id;
    await store.accept(job, session, 'restored-signup', 'credential_form', form(), 90_000);
    await credentialAttempts.disclose(authority, { jobId: job.id, origin });
    const confirmedSignup = await credentialAttempts.confirm(authority, { signal: 'success_text' });
    const loginId = confirmedSignup.attempt.owned_login_id;
    if (!loginId) throw new Error('Missing owned login');

    const rotation = await credentialAttempts.prepareRotation({ jobId: job.id, origin, username, itemHandle: loginId });
    if (rotation.status !== 'prepared') throw new Error(rotation.status);
    authority = rotation.attempt.id;
    await store.accept(job, session, 'restored-rotation', 'credential_form', form(), 90_000);
    await credentialAttempts.disclose(authority, { jobId: job.id, origin });
    await credentialAttempts.confirm(authority, { signal: 'success_text' });

    loginFixture.setUnavailable(true);
    const reads = loginFixture.keyReads();
    const queue = createQueue(runtime);
    try {
      await recoverAndStartBrowserQueue(queue);
      expect(answer('restored-signup')).toMatchObject({ status: 'account_created' });
      expect(answer('restored-signup')).not.toHaveProperty('repeat_safe');
      expect(answer('restored-rotation')).toMatchObject({ status: 'password_changed' });
      expect(answer('restored-rotation')).not.toHaveProperty('repeat_safe');
      expect(await credentialAttempts.get(signup.attempt.id)).toMatchObject({ phase: 'finalized' });
      expect(await credentialAttempts.get(rotation.attempt.id)).toMatchObject({ phase: 'finalized' });
      expect(loginFixture.hasPending(signup.attempt.id)).toBe(false);
      expect(loginFixture.hasPending(rotation.attempt.id)).toBe(false);
      expect(loginFixture.keyReads()).toBe(reads);
    } finally {
      await queue.stop();
    }
  });

  it('answers outcome_unknown on restart, keeps the same candidate and site held, and never submits again', async () => {
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected browser job');
    await store.db.run(
      "INSERT INTO gws_ea_browser_site_leases VALUES ('shop.example', ?, 'active', ?)",
      job.id,
      new Date().toISOString(),
    );
    await attempt(job, 'saved');
    await store.accept(job, session, 'credential-crash', 'credential_form', form(), 90_000);
    await store.start(browserRequestId(session.id, 'credential-crash'));
    // The crash came during the first input callback: the attempt was recorded exposed, then nothing answered.
    await credentialAttempts.disclose(authority, { jobId: job.id, origin: 'https://accounts.shop.example' });

    const queue = createQueue(runtime);
    const run = store.db.run.bind(store.db);
    const unavailableChecks = vi.spyOn(store.db, 'run').mockImplementation(async (sql, ...parameters) => {
      if (sql.includes('UPDATE gws_ea_browser_watch_checks')) throw new Error('Scheduled checks unavailable');
      return run(sql, ...parameters);
    });
    try {
      await recoverAndStartBrowserQueue(queue);
      await expect(repairBrowserWatchChecks(queue)).rejects.toThrow('Scheduled checks unavailable');
      expect(unavailableChecks).toHaveBeenCalled();
    } finally {
      unavailableChecks.mockRestore();
    }
    expect(answer('credential-crash')).toMatchObject({ status: 'outcome_unknown' });
    expect(await read()).toMatchObject({ phase: 'unknown' });
    await noPurchaseRecords();

    // A retry, by the browser or after another restart, reports the recorded outcome without touching the page.
    await queue.accept('credential_form', form(), session, 'credential-retry');
    await queue.idle();
    expect(answer('credential-retry')).toEqual(expect.objectContaining({ status: 'outcome_unknown' }));
    await queue.stop();
    const restarted = createQueue(runtime);
    await recoverAndStartBrowserQueue(restarted);
    expect(await read()).toMatchObject({ phase: 'unknown' });
    await noPurchaseRecords();
    expect(await store.db.get("SELECT job_id FROM gws_ea_browser_site_leases WHERE site = 'shop.example'")).toEqual({
      job_id: job.id,
    });
    await restarted.stop();
  });

  it('answers a timed-out operation outcome_unknown and leaves the attempt for reconciliation', async () => {
    let release!: () => void;
    let disclosed!: () => void;
    let delivered!: () => void;
    const ready = new Promise<void>((resolve) => {
      disclosed = resolve;
    });
    const answered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    actions = {
      ...actions,
      browser: {
        validate: (content) => ({ authority: content.authority }),
        async execute() {
          await credentialAttempts.disclose(authority, {
            jobId: session.thread_id!,
            origin: 'https://accounts.shop.example',
          });
          disclosed();
          await held;
          return { status: 'account_created' };
        },
        recover: recoverCredentialRequest,
        async deliverAnswer() {
          delivered();
        },
      },
    };
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected browser job');
    await attempt(job, 'saved');
    const queue = createQueue(runtime);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await recoverAndStartBrowserQueue(queue);
      await queue.accept('browser', { authority, budget_ms: 50 }, session, 'timed-out');
      await ready;
      await vi.advanceTimersByTimeAsync(60);
      await answered;
      expect(answer('timed-out')).toMatchObject({ status: 'outcome_unknown' });
      expect(await read()).toMatchObject({ phase: 'unknown' });
      release();
      await queue.idle();
      await noPurchaseRecords();
    } finally {
      release();
      try {
        await queue.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('answers from the attempt, not the timeout, when the operation settles while its page is closing', async () => {
    let release!: () => void;
    let disclosed!: () => void;
    const ready = new Promise<void>((resolve) => {
      disclosed = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    actions = {
      ...actions,
      browser: {
        validate: (content) => ({ authority: content.authority }),
        async execute() {
          await credentialAttempts.disclose(authority, {
            jobId: session.thread_id!,
            origin: 'https://accounts.shop.example',
          });
          disclosed();
          await held;
          return { status: 'account_created' };
        },
        recover: recoverCredentialRequest,
      },
    };
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected browser job');
    await attempt(job, 'saved');
    // Closing the timed-out page ends the cut-off operation, which settles before the answer is recorded.
    const queue = createQueue({
      ...runtime,
      async closeJob() {
        release();
        await Promise.resolve();
      },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await recoverAndStartBrowserQueue(queue);
      await queue.accept('browser', { authority, budget_ms: 20 }, session, 'late');
      await ready;
      await vi.advanceTimersByTimeAsync(25);
      await queue.idle();
      expect(answer('late')).toMatchObject({ status: 'outcome_unknown' });
      expect(await read()).toMatchObject({ phase: 'unknown' });
      expect(responses()).toHaveLength(1);
    } finally {
      release();
      try {
        await queue.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('leaves an attempt another request disclosed, such as one awaiting email verification, as it was', async () => {
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected browser job');
    const started = Date.now();
    const queue = createQueue(runtime);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(started - 30_000);
      await attempt(job, 'awaiting_verification');
      vi.setSystemTime(started);
      await store.accept(job, session, 'later-step', 'credential_form', form(), 90_000);
      await store.start(browserRequestId(session.id, 'later-step'));
      await recoverAndStartBrowserQueue(queue);
      expect(answer('later-step')).toMatchObject({ status: 'stopped', reason: 'interrupted' });
      expect(await read()).toMatchObject({ phase: 'awaiting_verification' });
    } finally {
      try {
        await queue.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });
});

describe('the notice after an approved purchase that went no further', () => {
  async function deliverCommitNotice(
    data: Record<string, unknown>,
    setup: (job: BrowserJob) => Promise<void> = async () => undefined,
  ): Promise<Record<string, unknown>> {
    const job = await store.jobForSession(session);
    if (!job) throw new Error('Expected browser job');
    const live = new Date(Date.now() + 60 * 60_000).toISOString();
    await store.db.run(
      `INSERT INTO gws_ea_browser_authorities
       (id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at)
       VALUES('notice-live',?,'checkout','live',?,'{}','[]','notice-attempt',?,?)`,
      job.id,
      JSON.stringify({ site: 'amazon.com' }),
      live,
      new Date().toISOString(),
    );
    await store.accept(
      job,
      session,
      'notice-commit',
      'browser_purchase_commit',
      { authority_id: 'notice-live' },
      90_000,
    );
    await setup(job);
    const id = browserRequestId(session.id, 'notice-commit');
    await store.answer(id, { id: 'notice-commit', ok: true, data }, new Date().toISOString());
    const request = await store.request(id);
    if (!request) throw new Error('Expected the commit request');
    await new BrowserQueue(store, runtime, actions, browserQueueFollowUps).deliver(request);
    const inbound = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
    try {
      const rows = inbound.prepare("SELECT content FROM messages_in WHERE id LIKE 'browser-commit-%'").all() as Array<{
        content: string;
      }>;
      expect(rows).toHaveLength(1);
      return JSON.parse((JSON.parse(rows[0].content) as { text: string }).text) as Record<string, unknown>;
    } finally {
      inbound.close();
    }
  }

  it('delivers purchase commit notices through the queue mailbox with incident and job-stop context', async () => {
    const notice = await deliverCommitNotice({ status: 'checkout_lapsed', repeat_safe: true }, async (job) => {
      await store.db.run('UPDATE gws_ea_browser_jobs SET cancelled = 1 WHERE id = ?', job.id);
      await store.db.run(
        `INSERT INTO gws_ea_browser_incidents(id,kind,site,job_id,evidence_key,evidence_json,created_at)
         VALUES('incident-notice','late_confirmation','amazon.com',?,'order-1','{}',?)`,
        job.id,
        new Date().toISOString(),
      );
    });
    expect(notice).toMatchObject({ safe_to_rebuild: false, repeat_safe: false });
    expect(notice.message).toMatch(
      /^No purchase was attempted.*placed after all, so the host stopped this errand.*Report it to the agent that sent this errand/s,
    );
  });

  it('delivers checkout_changing commit notices through the queue mailbox with the structured reason', async () => {
    const notice = await deliverCommitNotice(
      {
        status: 'checkout_changing',
        reason: 'The total rose to $45.00, from $42.00.',
        message:
          'The checkout changed again after three changed cards (The total rose to $45.00, from $42.00.), so the host stopped this errand.',
        repeat_safe: false,
      },
      async (job) => {
        await store.db.run('UPDATE gws_ea_browser_jobs SET cancelled = 1 WHERE id = ?', job.id);
      },
    );
    expect(notice).toMatchObject({
      type: 'browser_purchase_outcome',
      status: 'checkout_changing',
      reason: 'The total rose to $45.00, from $42.00.',
      safe_to_rebuild: false,
      repeat_safe: false,
    });
    expect(notice.message).toMatch(
      /\(The total rose to \$45\.00, from \$42\.00\.\), so the host stopped this errand.*Report it to the agent that sent this errand/s,
    );
    expect(notice.message).not.toMatch(/cancelled/);
  });

  it('formats every non-committed purchase outcome, host stop, and expiry accurately', async () => {
    const now = '2026-10-15T12:00:00.000Z';
    const liveAuthority = (expiresAt = '2026-10-15T13:00:00.000Z'): SpendingAuthority =>
      ({
        id: 'notice-live',
        job_id: 'job-1',
        kind: 'checkout',
        state: 'live',
        commit_started_at: null,
        expires_at: expiresAt,
      }) as SpendingAuthority;
    const baseFacts = { incident: undefined, now, principalClock: async () => 'UTC' };
    const cases: Array<readonly [string, Record<string, unknown>, boolean, boolean, RegExp]> = [
      [
        'lapsed',
        { status: 'checkout_lapsed', repeat_safe: true },
        true,
        false,
        /Rebuild the checkout from a fresh observation and call purchase/,
      ],
      [
        'interrupted',
        { status: 'stopped', reason: 'interrupted', repeat_safe: true },
        true,
        false,
        /Rebuild the checkout from a fresh observation and call purchase/,
      ],
      [
        'browser_unavailable',
        { status: 'stopped', reason: 'browser_unavailable', repeat_safe: false },
        true,
        false,
        /Rebuild the checkout from a fresh observation and call purchase/,
      ],
      [
        'waiting_on_earlier',
        { status: 'waiting_on_earlier', site: 'amazon.com', repeat_safe: true },
        false,
        false,
        /earlier purchase on this site is waiting for its outcome.*Browse on.*when the host wakes you.*call purchase.*approval holds until it expires/s,
      ],
      [
        'site_busy',
        { status: 'stopped', reason: 'site_busy', repeat_safe: true },
        false,
        true,
        /another errand holds this site.*wakes you when it is free.*call purchase again.*approval holds until it expires/s,
      ],
      [
        'awaiting_principal',
        { status: 'awaiting_principal', repeat_safe: false },
        false,
        false,
        /principal has a new card with the checkout's current facts.*Stay on the checkout and wait for its outcome/s,
      ],
      [
        'card_needed',
        { status: 'card_needed', repeat_safe: false },
        false,
        false,
        /no payment method saved.*Report it to the agent that sent this errand/s,
      ],
      [
        'facts_incomplete',
        { status: 'facts_incomplete', missing: ['the total'], repeat_safe: false },
        false,
        false,
        /could not read the total.*Report it to the agent that sent this errand/s,
      ],
      [
        'terms_unavailable',
        { status: 'terms_unavailable', repeat_safe: false },
        false,
        false,
        /could not read the site’s terms.*Report it to the agent that sent this errand/s,
      ],
      [
        'terms_over_bounds',
        { status: 'terms_over_bounds', repeat_safe: false },
        false,
        false,
        /terms can charge more than the principal’s maximum.*Report it to the agent that sent this errand/s,
      ],
      [
        'withdrawn',
        { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false },
        false,
        false,
        /withdrawn.*as the purchase tool describes/s,
      ],
    ];
    for (const [label, data, rebuild, repeatSafe, words] of cases) {
      const notice = await purchaseCommitNotice(false, liveAuthority(), data, baseFacts);
      expect(notice, label).toMatchObject({ safe_to_rebuild: rebuild, repeat_safe: repeatSafe });
      expect(notice.message, label).toMatch(/^No purchase was attempted/);
      expect(notice.message, label).toMatch(words);
      expect(notice.message, label).not.toMatch(/internal commit request/);
    }

    // Cancelled errand stops regardless of data.
    const cancelled = await purchaseCommitNotice(
      true,
      liveAuthority(),
      { status: 'checkout_lapsed', repeat_safe: true },
      baseFacts,
    );
    expect(cancelled).toMatchObject({ safe_to_rebuild: false, repeat_safe: false });
    expect(cancelled.message).toMatch(/this errand was cancelled.*stop/is);
    expect(cancelled.message).not.toMatch(/call purchase/);

    // Host-written checkout_changing message supersedes generic cancellation text.
    const changing = await purchaseCommitNotice(
      true,
      liveAuthority(),
      {
        status: 'checkout_changing',
        reason: 'The total rose to $45.00, from $42.00.',
        message:
          'The checkout changed again after three changed cards (The total rose to $45.00, from $42.00.), so the host stopped this errand.',
        repeat_safe: false,
      },
      baseFacts,
    );
    expect(changing).toMatchObject({ safe_to_rebuild: false });
    expect(changing.message).toMatch(
      /\(The total rose to \$45\.00, from \$42\.00\.\), so the host stopped this errand.*Report it to the agent that sent this errand/s,
    );
    expect(changing.message).not.toMatch(/cancelled/);

    // Incident-driven stops (late_confirmation + unapproved_commit).
    for (const [kind, words] of [
      [
        'late_confirmation',
        /placed after all, so the host stopped this errand.*Report it to the agent that sent this errand/s,
      ],
      [
        'unapproved_commit',
        /confirmation showing a charge nobody approved, so this errand was stopped.*Report it to the agent that sent this errand/s,
      ],
    ] as const) {
      const stopped = await purchaseCommitNotice(
        true,
        liveAuthority(),
        { status: 'checkout_lapsed', repeat_safe: true },
        { ...baseFacts, incident: { kind, site: 'amazon.com' } },
      );
      expect(stopped, kind).toMatchObject({ safe_to_rebuild: false });
      expect(stopped.message, kind).toMatch(words);
    }

    // Expired authority refuses rebuild.
    const expired = await purchaseCommitNotice(
      false,
      liveAuthority('2026-10-15T11:00:00.000Z'),
      { status: 'checkout_lapsed', repeat_safe: true },
      baseFacts,
    );
    expect(expired).toMatchObject({ safe_to_rebuild: false });
    expect(expired.message).toMatch(/approval expired.*Report it to the agent that sent this errand/s);
  });
});
