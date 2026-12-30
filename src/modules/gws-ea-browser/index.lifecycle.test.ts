import * as loginStores from './login-store.js';
import * as credentialOperations from './credential-operations.js';
import { testLoginStore } from './testing/login-store.js';
import * as availability from './availability.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { readdirSync } from 'node:fs';
import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser, Page } from 'playwright-core';

import { lookup } from '../../cli/registry.js';
import { browserActions, getBrowserRuntime } from './index.js';
import * as delivery from '../../delivery.js';
import { BrowserRuntime, CHROME_IDLE_GRACE_MS } from './runtime.js';
import { getHostShutdownCallbacks, getHostStartCallbacks } from '../../host-lifecycle.js';
import { closeDb, initTestDb } from '../../db/index.js';
import { BrowserQueue } from './queue.js';
import { BrowserWatchScheduler } from './scheduler.js';
import * as scheduling from './scheduler.js';
import * as group from './group.js';
import * as reconciliation from './reconcile.js';
import * as signInMail from './sign-in-mail.js';
import * as purchases from './purchase.js';
import * as cancellation from './cancel.js';
import * as startup from './start-sweep.js';
import * as chrome from './chrome.js';
import * as connection from './connection.js';
import * as proxy from './proxy.js';
import { ErrandTabManager } from './windows.js';
import { browserPaths, ensureBrowserPaths, profileBrowserPaths } from './paths.js';

let root: string;
let runtime: BrowserRuntime;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-lifecycle-'));
  file = path.join(root, 'browser');
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(file).store);
  vi.spyOn(credentialOperations, 'notifyOrphanCredentialAttempts').mockResolvedValue();
  runtime = new BrowserRuntime(file, undefined, process.env.GWS_EA_BROWSER_TEST_CHROME ?? process.execPath);
});
afterEach(async () => {
  await runtime.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function ownedRuntime(keepJob: (jobId: string) => Promise<boolean> = async () => false) {
  runtime = new BrowserRuntime(file, undefined, process.execPath, keepJob);
  const events = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null });
  let connected = true;
  const close = vi.fn(async () => {
    connected = false;
    child.exitCode = 0;
    events.emit('disconnected');
  });
  const attached = {
    child,
    debuggerPort: 45679,
    browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
    close,
  } as unknown as connection.ChromeConnection;
  const spawn = vi
    .spyOn(chrome, 'spawnChrome')
    .mockResolvedValue({ child: child as ChildProcess, debuggerPort: 45679 });
  vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
  vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
  vi.spyOn(connection, 'connectChrome').mockResolvedValue(attached);
  vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
  vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
    const pageEvents = new EventEmitter();
    let closed = false;
    return Object.assign(pageEvents, {
      isClosed: () => closed,
      async close() {
        closed = true;
        pageEvents.emit('close');
      },
    }) as unknown as Page;
  });
  await ensureBrowserPaths(browserPaths(file));
  return { close, spawn, events };
}

describe('Chrome follows browser work', () => {
  it('retires a prior host browser during reconciliation without starting a new one', async () => {
    const { spawn } = await ownedRuntime();
    await runtime.reconcile();
    expect(chrome.retireChromeProfile).toHaveBeenCalledWith(browserPaths(file), process.execPath);
    expect(chrome.retireChromeProfile).toHaveBeenCalledTimes(3);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps a viewer that arrived during the idle check until the last principal disconnects', async () => {
    let watching = false;
    let first = true;
    await ownedRuntime(async () => {
      if (first) {
        first = false;
        watching = true;
      }
      return false;
    });
    runtime.setErrandPageHooks({ hasViewer: (id) => id === 'takeover' && watching });
    const page = await runtime.pageForJob('takeover');
    await runtime.releaseUnusedPages();
    expect(page.isClosed()).toBe(false);
    watching = false;
    await runtime.releaseUnusedPages();
    expect(page.isClosed()).toBe(true);
  });

  it('closes an exited worker page, preserves another worker or checkout, then stops after the last release', async () => {
    const held = new Set(['other-worker', 'checkout']);
    const { close } = await ownedRuntime(async (jobId) => held.has(jobId));
    const released = await runtime.pageForJob('exited-worker');
    const other = await runtime.pageForJob('other-worker');
    const checkout = await runtime.pageForJob('checkout');
    vi.useFakeTimers();
    await runtime.releaseUnusedPages();
    expect(released.isClosed()).toBe(true);
    expect(other.isClosed()).toBe(false);
    expect(checkout.isClosed()).toBe(false);
    await vi.advanceTimersByTimeAsync(CHROME_IDLE_GRACE_MS);
    expect(close).not.toHaveBeenCalled();
    held.clear();
    await runtime.releaseUnusedPages();
    expect(other.isClosed()).toBe(true);
    expect(checkout.isClosed()).toBe(true);
    await vi.advanceTimersByTimeAsync(CHROME_IDLE_GRACE_MS - 1);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(runtime.state()).toMatchObject({ chrome: { state: 'stopped' }, proxy: { state: 'listening' } });
    vi.useRealTimers();
  });

  it('keeps a host operation alive without a worker and restarts the idle grace after new work', async () => {
    const { close } = await ownedRuntime();
    vi.useFakeTimers();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = runtime.withActivity(async () => {
      await runtime.connection();
      await waiting;
    });
    await vi.waitFor(() => expect(runtime.state().chrome.state).toBe('running'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).not.toHaveBeenCalled();
    release();
    await work;
    await vi.advanceTimersByTimeAsync(20_000);
    await runtime.withActivity(async () => undefined);
    await vi.advanceTimersByTimeAsync(CHROME_IDLE_GRACE_MS - 1);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    vi.useRealTimers();
  });

  it('interrupts a disconnected browser without launching an unused replacement', async () => {
    const { spawn, events } = await ownedRuntime();
    const disconnected = vi.fn();
    runtime.onDisconnected(disconnected);
    await runtime.connection();
    vi.useFakeTimers();
    events.emit('disconnected');
    await vi.advanceTimersByTimeAsync(5_000);
    await runtime.reconcile();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(runtime.state().chrome.state).toBe('stopped');
    vi.useRealTimers();
  });

  it('rechecks process ownership on demand after a disconnected child could not initially be retired', async () => {
    const { events, spawn } = await ownedRuntime();
    await runtime.connection();
    vi.mocked(chrome.stopChrome).mockRejectedValueOnce(new Error('Process inspection unavailable'));
    events.emit('disconnected');
    await expect(runtime.connection()).resolves.toBeDefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('cancels an idle close already queued behind reconciliation when new work resets the grace period', async () => {
    const { close } = await ownedRuntime();
    vi.useFakeTimers();
    await runtime.connection();
    const policy = await availability.browserAvailability(file, process.execPath);
    let reconcile!: (value: availability.BrowserAvailability) => void;
    vi.spyOn(availability, 'browserAvailability').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reconcile = resolve;
        }),
    );
    const reconciling = runtime.reconcile();
    await vi.waitFor(() => expect(reconcile).toBeDefined());
    await vi.advanceTimersByTimeAsync(CHROME_IDLE_GRACE_MS);
    const next = runtime.withActivity(async () => undefined);
    reconcile(policy);
    await reconciling;
    await next;
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CHROME_IDLE_GRACE_MS);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    vi.useRealTimers();
  });

  it('waits for a spawn racing cancellation to retire before completing host shutdown', async () => {
    await ownedRuntime();
    let spawned!: (owned: chrome.OwnedChrome) => void;
    vi.mocked(chrome.spawnChrome).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          spawned = resolve;
        }),
    );
    const connecting = runtime.connection();
    const refused = expect(connecting).rejects.toMatchObject({ code: 'browser_unavailable' });
    await vi.waitFor(() => expect(chrome.spawnChrome).toHaveBeenCalledOnce());
    let stopped = false;
    const shutdown = runtime.shutdown().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    const child = Object.assign(new EventEmitter(), { pid: 23456, exitCode: null, signalCode: null });
    spawned({ child: child as ChildProcess, debuggerPort: 45679 });
    await refused;
    await shutdown;
    expect(chrome.stopChrome).toHaveBeenCalledWith(child);
    await expect(runtime.withActivity(async () => undefined)).rejects.toMatchObject({ code: 'browser_unavailable' });
    expect(runtime.state().proxy.state).toBe('stopped');
  });

  it('waits for cancelled profile preparation to settle before releasing its owner', async () => {
    await ownedRuntime();
    const prepare = chrome.prepareChromeProfile;
    const startProxy = proxy.startPublicBrowserProxy;
    const events: string[] = [];
    vi.spyOn(proxy, 'startPublicBrowserProxy').mockImplementationOnce(async () => {
      const started = await startProxy();
      const closeProxy = started.close.bind(started);
      return {
        ...started,
        close() {
          events.push('proxy-close-started');
          return closeProxy();
        },
      };
    });
    let prepared!: () => void;
    const entered = new Promise<void>((resolve) => {
      prepared = resolve;
    });
    let finish!: () => void;
    const pendingWrite = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(chrome, 'prepareChromeProfile').mockImplementationOnce(async (paths) => {
      await prepare(paths);
      prepared();
      await pendingWrite;
      events.push('preparation-finished');
    });
    const connecting = runtime.connection();
    const refused = expect(connecting).rejects.toMatchObject({ code: 'browser_unavailable' });
    let connectingSettled = false;
    void connecting.then(
      () => {
        connectingSettled = true;
      },
      () => {
        connectingSettled = true;
      },
    );
    await entered;
    vi.mocked(chrome.retireChromeProfile).mockImplementation(async () => {
      events.push('retire-started');
    });
    let stopped = false;
    const stopping = runtime.shutdown().then(() => {
      stopped = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(connectingSettled).toBe(false);
      expect(stopped).toBe(false);
      expect(events).toEqual([]);
    } finally {
      finish();
      await refused;
      await stopping;
    }
    expect(events).toEqual(['preparation-finished', 'retire-started', 'retire-started', 'proxy-close-started']);
    expect(chrome.spawnChrome).not.toHaveBeenCalled();
  });

  it('keeps a page used by new work when an earlier ownership read finishes late', async () => {
    let keep = true;
    let staleRead: ((value: boolean) => void) | undefined;
    let block = false;
    await ownedRuntime(async () => {
      if (block) {
        block = false;
        return new Promise<boolean>((resolve) => {
          staleRead = resolve;
        });
      }
      return keep;
    });
    const page = await runtime.pageForJob('worker');
    block = true;
    const releasing = runtime.releaseUnusedPages();
    await vi.waitFor(() => expect(staleRead).toBeDefined());
    await runtime.withActivity(async () => {
      keep = true;
    });
    staleRead?.(false);
    await releasing;
    expect(page.isClosed()).toBe(false);
  });
});

describe('optional host browser lifecycle', () => {
  function mockHostStartDeps() {
    const repair = vi.spyOn(scheduling, 'repairBrowserWatchChecks').mockResolvedValue();
    const recoverMail = vi.spyOn(signInMail, 'recoverBrowserSignInMail').mockResolvedValue();
    const recover = vi.spyOn(startup, 'sweepBrowserStartup').mockResolvedValue();
    const queueStart = vi.spyOn(BrowserQueue.prototype, 'start').mockResolvedValue();
    const stopQueue = vi.spyOn(BrowserQueue.prototype, 'stop').mockResolvedValue();
    const resume = vi.spyOn(purchases, 'resumeBrowserPurchaseCommits').mockResolvedValue();
    const reconcile = vi.spyOn(reconciliation, 'reconcileBrowserGroup').mockResolvedValue();
    const retry = vi.spyOn(BrowserQueue.prototype, 'retryAnswers').mockResolvedValue();
    const sweep = vi.spyOn(cancellation, 'sweepBrowserJobSessions').mockResolvedValue();
    const cleanup = vi.spyOn(signInMail, 'cleanupBrowserSignInMail').mockResolvedValue();
    const expire = vi.spyOn(purchases, 'sweepBrowserPurchaseState').mockResolvedValue();
    const startWatch = vi.spyOn(BrowserWatchScheduler.prototype, 'start').mockImplementation(() => undefined);
    const stopWatch = vi.spyOn(BrowserWatchScheduler.prototype, 'stop').mockResolvedValue();
    return {
      repair,
      recoverMail,
      recover,
      queueStart,
      stopQueue,
      resume,
      reconcile,
      retry,
      sweep,
      cleanup,
      expire,
      startWatch,
      stopWatch,
    };
  }

  async function pendingAttachFixture() {
    await ensureBrowserPaths(browserPaths(file));
    await runtime.reconcile();
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      exitCode: null as number | null,
      signalCode: null,
    });
    vi.spyOn(chrome, 'spawnChrome').mockResolvedValue({ child: child as ChildProcess, debuggerPort: 45679 });
    vi.spyOn(chrome, 'stopChrome').mockImplementation(async () => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    });
    let entered!: () => void;
    const connecting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let resolveConnection!: (attached: connection.ChromeConnection) => void;
    vi.spyOn(connection, 'connectChrome').mockImplementation(() => {
      entered();
      return new Promise((resolve) => {
        resolveConnection = resolve;
      });
    });
    const close = vi.fn(async () => undefined);
    return { child, connecting, resolveConnection: () => resolveConnection, close };
  }

  it('contains startup and sweep projection failures while durable maintenance continues and admission stays closed', async () => {
    const db = await initTestDb();
    const deps = mockHostStartDeps();
    deps.reconcile.mockRejectedValue(new Error('EACCES: browser template'));
    vi.spyOn(getBrowserRuntime(), 'reconcile').mockResolvedValue();
    vi.spyOn(getBrowserRuntime(), 'closeAdmission').mockImplementation(() => undefined);
    const idle = vi.spyOn(getBrowserRuntime(), 'releaseUnusedPages').mockResolvedValue();
    vi.useFakeTimers();
    try {
      const start = getHostStartCallbacks().at(-1)!;
      await expect(
        start({ db, signal: new AbortController().signal, deliveryAdapter: { deliver: async () => undefined } }),
      ).resolves.toBeUndefined();
      expect(deps.recoverMail.mock.invocationCallOrder[0]).toBeLessThan(deps.recover.mock.invocationCallOrder[0]!);
      expect(deps.recover.mock.invocationCallOrder[0]).toBeLessThan(deps.resume.mock.invocationCallOrder[0]!);
      expect(deps.resume.mock.invocationCallOrder[0]).toBeLessThan(deps.queueStart.mock.invocationCallOrder[0]!);
      expect(deps.queueStart.mock.invocationCallOrder[0]).toBeLessThan(deps.reconcile.mock.invocationCallOrder[0]!);
      expect(group.browserAdmissionReady()).toBe(false);
      expect(getBrowserRuntime().state().ready).toBe(false);
      expect(deps.startWatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(deps.retry).toHaveBeenCalled();
      expect(deps.sweep).toHaveBeenCalled();
      expect(deps.cleanup).toHaveBeenCalled();
      expect(deps.expire).toHaveBeenCalled();
      deps.reconcile.mockResolvedValue();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(group.browserAdmissionReady()).toBe(true);
      expect(deps.startWatch).toHaveBeenCalledOnce();
      const priorExpiry = deps.expire.mock.calls.length;
      deps.reconcile.mockRejectedValue(new Error('EACCES: active destination projection'));
      idle.mockRejectedValue(new Error('EACCES: idle cleanup'));
      deps.retry.mockRejectedValue(new Error('EACCES: mailbox temporarily unavailable'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(group.browserAdmissionReady()).toBe(false);
      expect(deps.stopWatch).toHaveBeenCalledOnce();
      expect(deps.expire.mock.calls.length).toBe(priorExpiry + 1);
      expect(deps.cleanup.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
      await closeDb();
    }
  });

  it('does not reconcile or admit browser work before failed purchase recovery is retried successfully', async () => {
    const db = await initTestDb();
    const deps = mockHostStartDeps();
    deps.recover.mockRejectedValueOnce(new Error('EIO: purchase recovery')).mockResolvedValue();
    vi.spyOn(getBrowserRuntime(), 'reconcile').mockResolvedValue();
    vi.spyOn(getBrowserRuntime(), 'closeAdmission').mockImplementation(() => undefined);
    vi.spyOn(getBrowserRuntime(), 'releaseUnusedPages').mockResolvedValue();
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      await expect(
        getHostStartCallbacks().at(-1)!({
          db,
          signal: controller.signal,
          deliveryAdapter: { deliver: async () => undefined },
        }),
      ).resolves.toBeUndefined();
      expect(group.browserAdmissionReady()).toBe(false);
      expect(deps.queueStart).not.toHaveBeenCalled();
      expect(deps.resume).not.toHaveBeenCalled();
      expect(deps.reconcile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(deps.resume).toHaveBeenCalledOnce();
      expect(deps.reconcile).toHaveBeenCalledOnce();
      expect(group.browserAdmissionReady()).toBe(true);
    } finally {
      controller.abort();
      await vi.advanceTimersByTimeAsync(30_000);
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
      await closeDb();
    }
  });
  it.each(['repair', 'start'])(
    'keeps recovered browser work available when optional watch %s fails',
    async (failure) => {
      const db = await initTestDb();
      const deps = mockHostStartDeps();
      if (failure === 'repair') deps.repair.mockRejectedValueOnce(new Error('Watch repair unavailable'));
      vi.spyOn(getBrowserRuntime(), 'reconcile').mockResolvedValue();
      vi.spyOn(getBrowserRuntime(), 'closeAdmission').mockImplementation(() => undefined);
      vi.spyOn(getBrowserRuntime(), 'releaseUnusedPages').mockResolvedValue();
      if (failure === 'start') {
        deps.startWatch.mockImplementationOnce(() => {
          throw new Error('Watch scheduling unavailable');
        });
      }
      const controller = new AbortController();
      vi.useFakeTimers();
      try {
        await expect(
          getHostStartCallbacks().at(-1)!({
            db,
            signal: controller.signal,
            deliveryAdapter: { deliver: async () => undefined },
          }),
        ).resolves.toBeUndefined();
        expect(group.browserAdmissionReady()).toBe(true);
        expect(deps.recover).toHaveBeenCalledOnce();
        expect(deps.queueStart).toHaveBeenCalledOnce();
        expect(deps.repair).toHaveBeenCalledOnce();
        expect(deps.stopWatch).toHaveBeenCalledTimes(failure === 'repair' ? 0 : 1);
        expect(deps.retry).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(30_001);
        expect(deps.repair).toHaveBeenCalledTimes(2);
        expect(deps.startWatch).toHaveBeenCalledTimes(failure === 'repair' ? 1 : 2);
        expect(deps.recover).toHaveBeenCalledOnce();
        expect(group.browserAdmissionReady()).toBe(true);
      } finally {
        controller.abort();
        await vi.advanceTimersByTimeAsync(30_000);
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        await closeDb();
      }
    },
  );

  it('does not admit a browser while Playwright protocol diagnostics can expose credentials', async () => {
    await ensureBrowserPaths(browserPaths(file));

    const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(() => {
      throw new Error('Would spawn Chrome while protocol diagnostics are enabled');
    });
    vi.stubEnv('DEBUG', 'pw:protocol');
    try {
      await runtime.reconcile();
      await expect(runtime.connection()).rejects.toMatchObject({ code: 'browser_unavailable' });
      expect(spawn).not.toHaveBeenCalled();
      expect(runtime.state()).toMatchObject({
        configured: true,
        available: true,
        proxy: { state: 'stopped' },
        lastFailure: { reason: 'browser_unavailable' },
      });
    } finally {
      spawn.mockRestore();
    }
  });
  it('does no browser work without a configured root', async () => {
    runtime = new BrowserRuntime('');
    await runtime.reconcile();
    expect(runtime.state()).toMatchObject({
      configured: false,
      available: false,
      proxy: { state: 'stopped' },
      chrome: { state: 'stopped' },
    });
    await expect(runtime.pageForJob('job')).rejects.toMatchObject({ code: 'browser_unavailable' });
  });
  it('prewarms the public proxy with no job or token and stops it on Chrome removal', async () => {
    await ensureBrowserPaths(browserPaths(file));

    await runtime.reconcile();
    const state = runtime.state();
    expect(state).toMatchObject({
      configured: true,
      available: true,
      proxy: { state: 'listening' },
      chrome: { state: 'stopped' },
      windows: 0,
    });
    if (state.proxy.state !== 'listening') throw new Error('Proxy not started');
    expect(await listening(state.proxy.port)).toBe(true);
    vi.spyOn(availability, 'browserAvailability').mockResolvedValue({ available: false, reason: 'chrome-missing' });
    await runtime.reconcile();
    expect(await listening(state.proxy.port)).toBe(false);
    expect(runtime.state()).toMatchObject({ configured: true, available: false, proxy: { state: 'stopped' } });
  });
  it('never reopens the proxy after host shutdown even while the Chrome stays available', async () => {
    await ensureBrowserPaths(browserPaths(file));

    await runtime.reconcile();
    await runtime.shutdown();
    await runtime.reconcile();
    await expect(runtime.connection()).rejects.toMatchObject({ code: 'browser_unavailable' });
    expect(runtime.state().proxy).toEqual({ state: 'stopped' });
  });
  it('keeps messaging-host health available when Chrome is missing', async () => {
    runtime = new BrowserRuntime(file, undefined, '/no-such-browser-runtime/chrome');
    await ensureBrowserPaths(browserPaths(file));

    await expect(runtime.pageForJob('job')).rejects.toMatchObject({ code: 'browser_unavailable' });
    expect(runtime.state()).toMatchObject({
      configured: true,
      available: false,
      chrome: { state: 'stopped' },
      reason: expect.stringContaining('Chrome is not installed'),
    });
  });
  it('registers the exact native actions once and reads host-only health without initializing them again', async () => {
    const internal = new Set(['browser_confirmed_action', 'browser_purchase_commit']);
    const names = ['browser', 'fill_credentials', 'pay', 'watch_page', ...internal];
    expect(Object.keys(browserActions).sort()).toEqual([...names].sort());
    for (const name of names)
      if (internal.has(name)) expect(delivery.getDeliveryAction(name)).toBeUndefined();
      else expect(delivery.getDeliveryAction(name)).toBeTypeOf('function');
    await initTestDb();
    const health = lookup('gws-ea-browser-health');
    expect(health).toMatchObject({ access: 'hidden', hostOnly: true });
    if (!health) throw new Error('Expected native health command');
    const callbacks = getHostStartCallbacks();
    const registration = vi.spyOn(delivery, 'registerDeliveryAction');
    const reconcile = vi.spyOn(getBrowserRuntime(), 'reconcile');
    try {
      for (let index = 0; index < 2; index++)
        expect(await health.handler(health.parseArgs({}), { caller: 'host' })).toMatchObject({
          schemaVersion: 1,
          loginStore: { available: true },
          configured: false,
          available: false,
          proxy: { state: 'stopped' },
          chrome: { state: 'stopped' },
        });
      expect(registration).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
      expect(getHostStartCallbacks()).toEqual(callbacks);
    } finally {
      await closeDb();
      registration.mockRestore();
      reconcile.mockRestore();
    }
  });
  it.skipIf(!process.env.GWS_EA_BROWSER_TEST_CHROME)(
    'retires an unresponsive Chrome and every profile helper without waiting for page disposal',
    async () => {
      let keep = true;
      runtime = new BrowserRuntime(file, undefined, process.env.GWS_EA_BROWSER_TEST_CHROME, async () => keep);
      await ensureBrowserPaths(browserPaths(file));
      const page = await runtime.pageForJob('paused');
      const attached = await runtime.connection();
      const pid = attached.child.pid;
      if (pid === undefined) throw new Error('Owned Chrome unavailable');
      const profileProcesses = async (): Promise<number[]> => {
        const { stdout } = await promisify(execFile)('/bin/ps', ['-A', '-ww', '-o', 'pid=,args=']);
        return stdout
          .split('\n')
          .filter((line) => line.includes(file))
          .map((line) => Number(line.trim().split(/\s+/u)[0]));
      };
      expect(await profileProcesses()).toContain(pid);
      const resume = (): void => {
        try {
          process.kill(pid, 'SIGCONT');
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      };
      process.kill(pid, 'SIGSTOP');
      keep = false;
      const pageClose = vi.spyOn(page, 'close');
      const releasing = runtime.releaseUnusedPages();
      await vi.waitFor(() => expect(pageClose).toHaveBeenCalled());
      const stopping = runtime.shutdown();
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([stopping, releasing]),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Chrome retirement did not reach its process fallback')),
              8_000,
            );
          }),
        ]);
        expect(await profileProcesses()).toEqual([]);
      } finally {
        if (timeout) clearTimeout(timeout);
        resume();
        await Promise.all([stopping, releasing]);
      }
    },
    30_000,
  );
  it.skipIf(!process.env.GWS_EA_BROWSER_TEST_CHROME)(
    'starts under the service PATH and isolates job pages',
    async () => {
      vi.stubEnv('PATH', '/usr/local/bin:/usr/bin:/bin');
      await ensureBrowserPaths(browserPaths(file));
      const [firstPage, secondPage] = await Promise.all([runtime.pageForJob('first'), runtime.pageForJob('second')]);
      expect(firstPage).not.toBe(secondPage);
      expect(firstPage.viewportSize()).toBeNull();
      expect(secondPage.viewportSize()).toBeNull();
      const state = runtime.state();
      expect(state.chrome).toMatchObject({ state: 'running', debuggerPort: expect.any(Number) });
      if (state.chrome.state !== 'running') throw new Error('Expected an admitted Chrome');
      expect(state.chrome.debuggerPort).toBeGreaterThan(0);
      await runtime.closeJob('first');
      expect(firstPage.isClosed()).toBe(true);
      expect(await secondPage.evaluate('21 * 2')).toBe(42);
      expect(await runtime.pageForJob('second')).toBe(secondPage);
    },
    30_000,
  );
  it.skipIf(!process.env.GWS_EA_BROWSER_TEST_CHROME).each(['principal', 'assistant'] as const)(
    'keeps the %s sign-in cookies but no tabs across a restart',
    async (profile) => {
      await ensureBrowserPaths(browserPaths(file));
      const first = await runtime.connection(profile);
      await first.context.addCookies([
        {
          name: 'fixture-session',
          value: 'saved-sign-in',
          url: 'https://fixture.example',
          expires: Math.floor(Date.now() / 1_000) + 3_600,
          secure: true,
          httpOnly: true,
        },
        { name: 'until-closed', value: 'session-only', url: 'https://fixture.example', secure: true, httpOnly: true },
      ]);
      await runtime.stop();
      expect(first.child.exitCode !== null || first.child.signalCode !== null).toBe(true);
      const second = await runtime.connection(profile);
      expect(second.child.pid).not.toBe(first.child.pid);
      expect(await second.context.cookies('https://fixture.example')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'fixture-session', value: 'saved-sign-in', secure: true, httpOnly: true }),
          // Elsewhere Chrome drops these as soon as its last window closes, restart or not.
          ...(process.platform === 'darwin'
            ? [expect.objectContaining({ name: 'until-closed', value: 'session-only', expires: -1 })]
            : []),
        ]),
      );
      expect(second.context.pages()).toEqual([]);
    },
    30_000,
  );
  it.skipIf(!process.env.GWS_EA_BROWSER_TEST_CHROME)(
    'starts with no page after a Chrome that was killed with one open',
    async () => {
      await ensureBrowserPaths(browserPaths(file));
      const first = await runtime.connection('assistant');
      const page = await runtime.pageForErrand('open-when-killed', 'assistant');
      await page.goto('data:text/html,<title>Open tab</title>');
      const sessions = path.join(profileBrowserPaths(file, 'assistant').profileDir, 'Default', 'Sessions');
      await vi.waitFor(() => expect(readdirSync(sessions).length).toBeGreaterThan(0), { timeout: 10_000 });
      first.child.kill('SIGKILL');
      await once(first.child, 'exit');
      const second = await runtime.connection('assistant');
      expect(second.context.pages()).toEqual([]);
    },
    30_000,
  );
  it.skipIf(!process.env.GWS_EA_BROWSER_TEST_CHROME)(
    'opens a working page for every identity, with guest cookies apart, and stays on a page whose app link is blocked',
    async () => {
      await ensureBrowserPaths(browserPaths(file));
      const assistant = await runtime.pageForErrand('assistant-errand', 'assistant');
      await assistant.context().addCookies([{ name: 'kept', value: '1', url: 'https://fixture.example' }]);
      for (const identity of ['assistant', 'principal', 'guest'] as const) {
        const page = await runtime.pageForErrand(`${identity}-errand`, identity);
        expect(await page.context().cookies('https://fixture.example')).toHaveLength(identity === 'assistant' ? 1 : 0);
        await page.context().route('https://events.example/**', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<body><script>location.assign('fixtureapp://events/1'); setTimeout(() => document.body.append('web version'), 300);</script>`,
          }),
        );
        await page.goto('https://events.example/1');
        await page.getByText('web version').waitFor({ timeout: 5_000 });
        const [popup] = await Promise.all([
          page.waitForEvent('popup'),
          page.evaluate(`window.open('https://events.example/2')`),
        ]);
        await popup.getByText('web version').waitFor({ timeout: 5_000 });
      }
    },
    60_000,
  );
  it('stops the owned Chrome after its connection loses target setup', async () => {
    const { spawn, close } = await ownedRuntime();
    vi.mocked(chrome.stopChrome).mockImplementation(async (child) => {
      (child as { exitCode: number | null }).exitCode = 0;
    });
    vi.mocked(connection.createBackgroundPage).mockRejectedValueOnce(new Error('Target lost during setup'));
    await expect(runtime.connection()).rejects.toMatchObject({ code: 'browser_unavailable' });
    const spawned = spawn.mock.results[0];
    if (spawned?.type !== 'return') throw new Error('Expected an owned Chrome process');
    const { child } = await spawned.value;
    expect(chrome.stopChrome).toHaveBeenCalledWith(child);
    expect(close).toHaveBeenCalled();
    expect(child.exitCode).toBe(0);
    expect(runtime.state().chrome).toEqual({ state: 'unavailable' });
    const state = runtime.state();
    await runtime.shutdown();
    if (state.proxy.state === 'listening') expect(await listening(state.proxy.port)).toBe(false);
  });
  it('bounds a stalled attach and disposes a late success without publishing it', async () => {
    const { child, connecting, resolveConnection, close } = await pendingAttachFixture();
    const policy = vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    const attached = { child, close } as unknown as connection.ChromeConnection;
    vi.useFakeTimers();
    const pending = runtime.connection();
    const rejected = expect(pending).rejects.toMatchObject({ code: 'browser_unavailable' });
    try {
      await connecting;
      await vi.advanceTimersByTimeAsync(30_001);
      await rejected;
      expect(child.exitCode).toBe(0);
      expect(runtime.state().chrome).toEqual({ state: 'unavailable' });
      resolveConnection()(attached);
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect(policy).not.toHaveBeenCalled();
      expect(runtime.state().chrome).toEqual({ state: 'unavailable' });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each(['shutdown', 'chrome-removed'] as const)(
    'cancels pending setup on %s and closes a later attach',
    async (action) => {
      const { child, connecting, resolveConnection, close } = await pendingAttachFixture();
      const pending = runtime.connection();
      const rejected = expect(pending).rejects.toMatchObject({ code: 'browser_unavailable' });
      try {
        await connecting;
        if (action === 'chrome-removed')
          vi.spyOn(availability, 'browserAvailability').mockResolvedValue({
            available: false,
            reason: 'chrome-missing',
          });
        await (action === 'shutdown' ? runtime.shutdown() : runtime.reconcile());
        await rejected;
        expect(child.exitCode).toBe(0);
        expect(runtime.state()).toMatchObject({ ready: false, proxy: { state: 'stopped' }, windows: 0 });
        resolveConnection()({ child, close } as unknown as connection.ChromeConnection);
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(runtime.state().chrome.state).not.toBe('running');
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('keeps the single startup deadline through background browser admission and retires before client disposal', async () => {
    const { child } = await pendingAttachFixture();
    const close = vi.fn(() => new Promise<never>(() => undefined));
    const browser = { isConnected: () => true } as Browser;
    vi.mocked(connection.connectChrome).mockResolvedValue({
      child,
      browser,
      close,
    } as unknown as connection.ChromeConnection);
    vi.spyOn(ErrandTabManager.prototype, 'pageForJob').mockResolvedValue({} as Page);
    const windowsClosed = vi.spyOn(ErrandTabManager.prototype, 'close').mockResolvedValue();
    let entered!: () => void;
    const probing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finishProbe!: () => void;
    vi.spyOn(connection, 'verifyChromePolicy').mockImplementation(() => {
      entered();
      return new Promise<void>((resolve) => {
        finishProbe = resolve;
      });
    });
    vi.useFakeTimers();
    const pending = runtime.connection();
    const rejected = expect(pending).rejects.toMatchObject({ code: 'browser_unavailable' });
    try {
      await probing;
      await vi.advanceTimersByTimeAsync(30_001);
      await rejected;
      expect(child.exitCode).toBe(0);
      expect(close).toHaveBeenCalledOnce();
      expect(runtime.state().chrome).toEqual({ state: 'unavailable' });
      finishProbe();
      await vi.advanceTimersByTimeAsync(0);
      expect(windowsClosed).toHaveBeenCalledOnce();
      expect(runtime.state().chrome).toEqual({ state: 'unavailable' });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
  it('closes the owned Chrome and proxy when optional scheduler shutdown fails', async () => {
    const db = await initTestDb();
    const deps = mockHostStartDeps();
    await ensureBrowserPaths(browserPaths(file));
    vi.stubEnv('GWS_EA_BROWSER_ROOT', file);
    const inspectAvailability = availability.browserAvailability;
    vi.spyOn(availability, 'browserAvailability').mockImplementation((rootDir) =>
      inspectAvailability(rootDir, process.execPath),
    );
    const events = new EventEmitter();
    const child = Object.assign(new EventEmitter(), {
      pid: 34567,
      exitCode: null as number | null,
      signalCode: null,
    });
    let connected = true;
    const close = vi.fn(async () => {
      connected = false;
      child.exitCode = 0;
      events.emit('disconnected');
    });
    const fakeAttached = {
      child,
      debuggerPort: 45679,
      browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
      close,
    } as unknown as connection.ChromeConnection;
    vi.spyOn(chrome, 'spawnChrome').mockResolvedValue({ child: child as ChildProcess, debuggerPort: 45679 });
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'stopChrome').mockImplementation(async () => {
      child.exitCode = 0;
    });
    vi.spyOn(connection, 'connectChrome').mockResolvedValue(fakeAttached);
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
      const pageEvents = new EventEmitter();
      let closed = false;
      return Object.assign(pageEvents, {
        isClosed: () => closed,
        async close() {
          closed = true;
          pageEvents.emit('close');
        },
      }) as unknown as Page;
    });
    deps.stopWatch.mockRejectedValue(new Error('Scheduler cleanup failed'));
    const owned = getBrowserRuntime();
    try {
      await getHostStartCallbacks().at(-1)!({
        db,
        signal: new AbortController().signal,
        deliveryAdapter: { deliver: async () => undefined },
      });
      const attached = await owned.connection();
      const state = owned.state();
      if (state.proxy.state !== 'listening') throw new Error('Expected an owned proxy');
      expect(await listening(state.proxy.port)).toBe(true);
      const disconnected = new Promise<void>((resolve) => attached.browser.once('disconnected', () => resolve()));
      deps.stopQueue.mockImplementation(() => disconnected);
      await expect(getHostShutdownCallbacks().at(-1)!()).rejects.toThrow('Scheduler cleanup failed');
      expect(attached.browser.isConnected()).toBe(false);
      expect(attached.child.exitCode).toBe(0);
      expect(await listening(state.proxy.port)).toBe(false);
      expect(deps.stopQueue).toHaveBeenCalledOnce();
    } finally {
      await owned.shutdown();
      vi.restoreAllMocks();
      await closeDb();
    }
  });
});
