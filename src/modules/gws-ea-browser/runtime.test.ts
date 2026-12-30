import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as chrome from './chrome.js';
import * as connection from './connection.js';
import { browserPaths, ensureBrowserPaths, legacyBrowserPaths, profileBrowserPaths } from './paths.js';
import { CHROME_IDLE_GRACE_MS, BrowserRuntime, GuestContextLostError } from './runtime.js';

let root: string;
let file: string;
let runtime: BrowserRuntime;
let keptJobs: Set<string>;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-runtime-unit-'));
  file = path.join(root, 'browser');
  await ensureBrowserPaths(browserPaths(file));
  keptJobs = new Set(['job-1']);
  runtime = new BrowserRuntime(file, undefined, process.execPath, async (jobId) => keptJobs.has(jobId));
});

afterEach(async () => {
  await runtime.stop();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function setupOwnedChrome() {
  const browsers: EventEmitter[] = [];
  const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 22334 + browsers.length,
      exitCode: null as number | null,
      signalCode: null,
    });
    return { child: child as ChildProcess, debuggerPort: 45679 };
  });
  vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
  vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
  vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
  vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
    const events = new EventEmitter();
    browsers.push(events);
    let connected = true;
    const close = vi.fn(async () => {
      connected = false;
      owned.child.emit('exit', 0, null);
      events.emit('disconnected');
    });
    const contextIds = ['default'];
    return {
      child: owned.child,
      debuggerPort: owned.debuggerPort,
      session: { send: async () => ({ browserContextIds: [...contextIds] }) },
      browser: Object.assign(events, {
        isConnected: () => connected,
        version: () => 'fixture',
        newContext: async () => {
          contextIds.push(`guest-${contextIds.length}`);
          return { close: async () => undefined, addInitScript: async () => undefined };
        },
      }),
      close,
    } as unknown as connection.ChromeConnection;
  });
  vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
  vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();
  const createPage = vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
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
  return { browsers, spawn, createPage };
}

describe('BrowserRuntime page lookup and stop disconnect notifications', () => {
  it('existingPageForJob returns undefined without launching Chrome or creating a page', async () => {
    const { spawn, createPage } = setupOwnedChrome();
    expect(runtime.existingPageForJob('job-1')).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
    expect(createPage).not.toHaveBeenCalled();

    const page = await runtime.pageForJob('job-1');
    // One launch probe + one job page.
    expect(createPage).toHaveBeenCalledTimes(2);
    expect(runtime.existingPageForJob('job-1')).toBe(page);
    expect(runtime.existingPageForJob('job-2')).toBeUndefined();
    expect(createPage).toHaveBeenCalledTimes(2);

    await runtime.closeJob('job-1');
    expect(runtime.existingPageForJob('job-1')).toBeUndefined();
    expect(createPage).toHaveBeenCalledTimes(2);
  });

  it('emits disconnect listeners once when stopping an attached Chrome and stays silent when already disconnected', async () => {
    const { browsers } = setupOwnedChrome();
    const disconnected = vi.fn();
    runtime.onDisconnected(disconnected);

    // Stopping before Chrome ever launched emits nothing.
    await runtime.stop();
    expect(disconnected).not.toHaveBeenCalled();

    // Launching and then calling stop() emits disconnect listeners exactly once.
    await runtime.connection();
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(runtime.existingPageForJob('any')).toBeUndefined();

    // A second stop() does not emit again.
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledOnce();

    // An unexpected disconnect emits once, and a follow-up stop() does not emit a second time.
    await runtime.connection();
    browsers.at(-1)?.emit('disconnected');
    expect(disconnected).toHaveBeenCalledTimes(2);
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledTimes(2);
  });

  it('launches separate principal and assistant Chrome profiles and migrates legacy profile after retiring old Chrome', async () => {
    keptJobs.add('errand-p');
    keptJobs.add('errand-a');
    keptJobs.add('errand-g');
    const legacy = legacyBrowserPaths(file);
    await mkdir(path.join(legacy.profileDir, 'Default'), { recursive: true });
    await writeFile(path.join(legacy.profileDir, 'Default', 'Cookies'), 'legacy-cookie');

    const retire = vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    const spawnedPaths: string[] = [];
    const browsers: EventEmitter[] = [];
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async (input) => {
      spawnedPaths.push(input.paths.profileDir);
      const child = Object.assign(new EventEmitter(), {
        pid: 30000 + spawnedPaths.length,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 46000 + spawnedPaths.length };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      browsers.push(events);
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contextIds] };
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push(`guest-ctx-${contextIds.length}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();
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

    await runtime.pageForErrand('errand-p', 'principal');
    await runtime.pageForErrand('errand-a', 'assistant');

    expect(retire).toHaveBeenCalledWith(expect.objectContaining({ profileDir: legacy.profileDir }), process.execPath);
    const migratedPrincipal = profileBrowserPaths(file, 'principal');
    const assistantPaths = profileBrowserPaths(file, 'assistant');
    expect((await lstat(path.join(migratedPrincipal.profileDir, 'Default', 'Cookies'))).isFile()).toBe(true);
    expect(spawnedPaths).toEqual([migratedPrincipal.profileDir, assistantPaths.profileDir]);
    expect(runtime.state().profiles).toMatchObject({
      principal: { state: 'running', debuggerPort: 46001 },
      assistant: { state: 'running', debuggerPort: 46002 },
    });

    // Ephemeral guest errand runs in assistant Chrome and reports explicit GuestContextLostError after disconnect.
    await runtime.pageForErrand('errand-g', 'guest');
    expect(spawnedPaths).toHaveLength(2);
    browsers[1]?.emit('disconnected');
    expect(runtime.isGuestPageLost('errand-g')).toBe(true);
    await expect(runtime.pageForErrand('errand-g', 'guest')).rejects.toThrow(GuestContextLostError);
    // Routine cleanup preserves the loss tombstone across repeated requests until an explicit closeJob restart.
    await runtime.releaseUnusedPages();
    expect(runtime.isGuestPageLost('errand-g')).toBe(true);
    expect(runtime.state().windows).toBe(1); // Only errand-p remains live; lost tombstone is excluded.
    await expect(runtime.pageForErrand('errand-g', 'guest')).rejects.toThrow(GuestContextLostError);

    // Explicit closeJob clears the tombstone so the errand can restart explicitly.
    await runtime.closeJob('errand-g');
    expect(runtime.isGuestPageLost('errand-g')).toBe(false);
    const restarted = await runtime.pageForErrand('errand-g', 'guest');
    expect(restarted.isClosed()).toBe(false);
  });

  it('waits for pending guest context downloads before closing the guest context in closeJob', async () => {
    keptJobs.add('errand-dl');
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 41001,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 47001 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();

    const order: string[] = [];
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    vi.spyOn(connection, 'waitForContextDownloads').mockImplementation(async () => {
      order.push('wait-downloads-start');
      await downloadGate;
      order.push('wait-downloads-end');
    });
    const contextClose = vi.fn(async () => {
      order.push('context-close');
    });
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contextIds] };
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push('guest-ctx-dl');
            return { close: contextClose, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();
    vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
      const pageEvents = new EventEmitter();
      let closed = false;
      return Object.assign(pageEvents, {
        isClosed: () => closed,
        async close() {
          closed = true;
          order.push('page-close');
          pageEvents.emit('close');
        },
      }) as unknown as Page;
    });

    await runtime.pageForErrand('errand-dl', 'guest');
    order.length = 0;
    const closing = runtime.closeJob('errand-dl');
    await vi.waitFor(() => expect(order).toEqual(['page-close', 'wait-downloads-start']));
    expect(contextClose).not.toHaveBeenCalled();
    releaseDownload();
    await closing;
    expect(order).toEqual(['page-close', 'wait-downloads-start', 'wait-downloads-end', 'context-close']);
  });

  it('waits for in-flight guest context creation and leaves no live guest after closeJob even while another activity runs', async () => {
    keptJobs.add('errand-cancel');
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 41002,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 47002 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();

    let markPolicyStarted!: () => void;
    const policyStarted = new Promise<void>((resolve) => {
      markPolicyStarted = resolve;
    });
    let releasePolicy!: () => void;
    const policyGate = new Promise<void>((resolve) => {
      releasePolicy = resolve;
    });
    const contextClose = vi.fn(async () => undefined);
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contextIds] };
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push('guest-ctx-cancel');
            return { close: contextClose, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockImplementation(async () => {
      markPolicyStarted();
      await policyGate;
    });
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

    // Keep another activity open so releaseUnusedPages cannot mask leaked guest state.
    let releaseOtherActivity!: () => void;
    const otherActivity = runtime.withActivity(
      () =>
        new Promise<void>((resolve) => {
          releaseOtherActivity = resolve;
        }),
    );

    const creating = runtime.pageForErrand('errand-cancel', 'guest');
    const creatingRejection = expect(creating).rejects.toThrow(GuestContextLostError);
    await policyStarted;

    let closeDone = false;
    const closing = runtime.closeJob('errand-cancel').then(() => {
      closeDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeDone).toBe(false);

    releasePolicy();
    await closing;
    await creatingRejection;

    // Even while another activity is still running, the cancelled guest context is closed and unregistered.
    expect(closeDone).toBe(true);
    expect(contextClose).toHaveBeenCalledOnce();
    expect(runtime.existingPageForJob('errand-cancel')).toBeUndefined();
    expect(runtime.tabManagerForErrand('errand-cancel')).toBeUndefined();
    expect(runtime.state().windows).toBe(0);

    releaseOtherActivity();
    await otherActivity;
  });

  it('bounds applyChromeContextPolicy commands and completes shutdown when Chrome hangs on a guest policy call', async () => {
    // Direct unit check: applyChromeContextPolicy enforces timeoutMs on hung CDP commands.
    const hungSession = {
      send: vi.fn(() => new Promise<never>(() => undefined)),
    } as unknown as connection.ChromeConnection['session'];
    await expect(connection.applyChromeContextPolicy(hungSession, 'ctx-hung', { timeoutMs: 25 })).rejects.toThrow(
      'Chrome context policy command timed out',
    );

    // End-to-end runtime check: shutdown() aborts a hung guest policy command and reaches Chrome + proxy cleanup.
    let markPolicySent!: () => void;
    const policySent = new Promise<void>((resolve) => {
      markPolicySent = resolve;
    });
    const connectionClose = vi.fn(async () => undefined);
    const contextClose = vi.fn(async () => undefined);

    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 424242,
        exitCode: null,
        signalCode: null,
      });
      return { child, debuggerPort: 45679 } as unknown as chrome.OwnedChrome;
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              return Promise.resolve({ browserContextIds: [...contextIds] });
            }
            if (method === 'Browser.setPermission') {
              markPolicySent();
              return new Promise<never>(() => undefined);
            }
            return Promise.resolve({});
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push('guest-ctx-hung');
            return { close: contextClose, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          await connectionClose();
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    const creating = runtime.pageForErrand('errand-hung-policy', 'guest');
    const creatingRejection = expect(creating).rejects.toThrow();
    await policySent;

    await runtime.shutdown();
    await creatingRejection;

    expect(contextClose).toHaveBeenCalledOnce();
    expect(connectionClose).toHaveBeenCalledOnce();
    expect(runtime.state().proxy.state).toBe('stopped');
  });

  it('does not block closeJob for a principal errand while an unrelated guest setup is stalled', async () => {
    keptJobs.add('errand-principal');
    keptJobs.add('errand-stalled-guest');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async (_input) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 43001,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 48001 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markGuestListStarted!: () => void;
    const guestListStarted = new Promise<void>((resolve) => {
      markGuestListStarted = resolve;
    });
    let releaseGuestList!: () => void;
    const guestListGate = new Promise<void>((resolve) => {
      releaseGuestList = resolve;
    });

    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              markGuestListStarted();
              await guestListGate;
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push(`guest-ctx-${contextIds.length}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    const principalPage = await runtime.pageForErrand('errand-principal', 'principal');
    const guestCreating = runtime.pageForErrand('errand-stalled-guest', 'guest');
    await guestListStarted;

    // Principal closeJob must complete immediately even though guest setup is stalled in Target.getBrowserContexts.
    await runtime.closeJob('errand-principal');
    expect(principalPage.isClosed()).toBe(true);
    expect(runtime.existingPageForJob('errand-principal')).toBeUndefined();

    releaseGuestList();
    const guestPage = await guestCreating;
    expect(guestPage.isClosed()).toBe(false);
  });

  it('recovers guest setup after stop() retires a Chrome generation with a hung pre-policy CDP call', async () => {
    keptJobs.add('errand-hung-prepolicy');
    keptJobs.add('errand-after-restart');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    let launchCount = 0;
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      launchCount += 1;
      const child = Object.assign(new EventEmitter(), {
        pid: 44000 + launchCount,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49000 + launchCount };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markHungCallStarted!: () => void;
    const hungCallStarted = new Promise<void>((resolve) => {
      markHungCallStarted = resolve;
    });
    let connectCount = 0;
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      connectCount += 1;
      const gen = connectCount;
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              if (gen === 1) {
                markHungCallStarted();
                return new Promise<never>(() => undefined);
              }
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push(`guest-ctx-gen${gen}-${contextIds.length}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    const firstGuest = runtime.pageForErrand('errand-hung-prepolicy', 'guest');
    const firstRejection = expect(firstGuest).rejects.toThrow(GuestContextLostError);
    await hungCallStarted;

    await runtime.stop();
    await firstRejection;

    // After restart, a new Chrome generation starts guest setup without waiting on the retired generation.
    const nextGuestPage = await runtime.pageForErrand('errand-after-restart', 'guest');
    expect(nextGuestPage.isClosed()).toBe(false);
    expect(connectCount).toBe(2);
  });

  it('waits for in-progress guest disposal on concurrent closeJob calls for the same job', async () => {
    keptJobs.add('errand-concurrent-close');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 45001,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49501 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markDownloadWait!: () => void;
    const downloadWaitStarted = new Promise<void>((resolve) => {
      markDownloadWait = resolve;
    });
    let releaseDownloads!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownloads = resolve;
    });
    vi.spyOn(connection, 'waitForContextDownloads').mockImplementation(async () => {
      markDownloadWait();
      await downloadGate;
    });
    let contextClosed = false;
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contextIds] };
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            contextIds.push('guest-ctx-concurrent-close');
            return {
              close: async () => {
                contextClosed = true;
              },
              addInitScript: async () => undefined,
            };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    await runtime.pageForErrand('errand-concurrent-close', 'guest');
    let firstDone = false;
    let secondDone = false;
    const firstClose = runtime.closeJob('errand-concurrent-close').then(() => {
      firstDone = true;
    });
    await downloadWaitStarted;

    const secondClose = runtime.closeJob('errand-concurrent-close').then(() => {
      secondDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);
    expect(contextClosed).toBe(false);

    releaseDownloads();
    await Promise.all([firstClose, secondClose]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(contextClosed).toBe(true);
  });

  it('aborts a stalled same-job guest newContext in closeJob while holding the connection tail until settled', async () => {
    keptJobs.add('errand-stalled-newctx');
    keptJobs.add('errand-next-guest');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 45101,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49601 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markFirstNewContextStarted!: () => void;
    const firstNewContextStarted = new Promise<void>((resolve) => {
      markFirstNewContextStarted = resolve;
    });
    let releaseFirstNewContext!: () => void;
    const firstNewContextGate = new Promise<void>((resolve) => {
      releaseFirstNewContext = resolve;
    });
    let getContextsCalls = 0;
    let newContextCalls = 0;
    const lateContextClose = vi.fn(async () => undefined);

    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              getContextsCalls += 1;
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            newContextCalls += 1;
            if (newContextCalls === 1) {
              markFirstNewContextStarted();
              await firstNewContextGate;
              contextIds.push('guest-ctx-late');
              return {
                close: async () => {
                  await lateContextClose();
                  const idx = contextIds.indexOf('guest-ctx-late');
                  if (idx !== -1) contextIds.splice(idx, 1);
                },
                addInitScript: async () => undefined,
              };
            }
            contextIds.push(`guest-ctx-${newContextCalls}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    const firstCreating = runtime.pageForErrand('errand-stalled-newctx', 'guest');
    const firstRejection = expect(firstCreating).rejects.toThrow(GuestContextLostError);
    await firstNewContextStarted;
    expect(getContextsCalls).toBe(1);

    // closeJob aborts the stalled newContext immediately without waiting for firstNewContextGate.
    await runtime.closeJob('errand-stalled-newctx');
    await firstRejection;

    // A second guest setup on the same connection must wait for the first newContext + close to settle
    // before taking its Target.getBrowserContexts before-snapshot.
    let secondResolved = false;
    const secondCreating = runtime.pageForErrand('errand-next-guest', 'guest').then((page) => {
      secondResolved = true;
      return page;
    });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(secondResolved).toBe(false);
    expect(getContextsCalls).toBe(1);

    releaseFirstNewContext();
    const secondPage = await secondCreating;
    expect(secondPage.isClosed()).toBe(false);
    expect(lateContextClose).toHaveBeenCalledOnce();
    expect(getContextsCalls).toBe(3);
  });

  it('does not block a subsequent guest when closeJob aborts a stalled Target.getBrowserContexts read', async () => {
    keptJobs.add('errand-stalled-list');
    keptJobs.add('errand-unblocked-guest');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 45201,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49701 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markFirstListStarted!: () => void;
    const firstListStarted = new Promise<void>((resolve) => {
      markFirstListStarted = resolve;
    });
    let rejectFirstList!: (error: Error) => void;
    let getContextsCalls = 0;
    let newContextCalls = 0;

    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              getContextsCalls += 1;
              if (getContextsCalls === 1) {
                markFirstListStarted();
                return new Promise<never>((_resolve, reject) => {
                  rejectFirstList = reject;
                });
              }
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            newContextCalls += 1;
            contextIds.push(`guest-ctx-${newContextCalls}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    const firstCreating = runtime.pageForErrand('errand-stalled-list', 'guest');
    const firstRejection = expect(firstCreating).rejects.toThrow(GuestContextLostError);
    await firstListStarted;

    await runtime.closeJob('errand-stalled-list');
    await firstRejection;

    // Guest 2 proceeds immediately without waiting on guest 1's stalled Target.getBrowserContexts read.
    const secondPage = await runtime.pageForErrand('errand-unblocked-guest', 'guest');
    expect(secondPage.isClosed()).toBe(false);
    expect(newContextCalls).toBe(1);
    expect(getContextsCalls).toBe(3);

    // Late rejection from guest 1's abandoned CDP read must not cause an unhandled rejection.
    rejectFirstList(new Error('Target.getBrowserContexts failed after abort'));
    await Promise.resolve();
  });

  it('bounds Target.getBrowserContexts with a response deadline and cleans up on timeout', async () => {
    keptJobs.add('errand-before-timeout');
    keptJobs.add('errand-after-timeout');
    keptJobs.add('errand-after-recovery');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 45202,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49702 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markBeforeHung!: () => void;
    const beforeHung = new Promise<void>((resolve) => {
      markBeforeHung = resolve;
    });
    let markAfterHung!: () => void;
    const afterHung = new Promise<void>((resolve) => {
      markAfterHung = resolve;
    });
    let rejectHungBefore!: (error: Error) => void;
    let rejectHungAfter!: (error: Error) => void;
    let getContextsCalls = 0;
    let newContextCalls = 0;
    const contextClose = vi.fn(async () => undefined);

    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              getContextsCalls += 1;
              if (getContextsCalls === 1) {
                markBeforeHung();
                return new Promise<never>((_resolve, reject) => {
                  rejectHungBefore = reject;
                });
              }
              if (getContextsCalls === 3) {
                markAfterHung();
                return new Promise<never>((_resolve, reject) => {
                  rejectHungAfter = reject;
                });
              }
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            newContextCalls += 1;
            const id = `guest-ctx-${newContextCalls}`;
            contextIds.push(id);
            return {
              close: async () => {
                await contextClose();
                const idx = contextIds.indexOf(id);
                if (idx !== -1) contextIds.splice(idx, 1);
              },
              addInitScript: async () => undefined,
            };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    await runtime.connection('assistant');
    vi.useFakeTimers();
    try {
      // 1. Before-snapshot hangs and hits the 10s response deadline.
      let beforeError: unknown;
      const beforeAttempt = runtime.pageForErrand('errand-before-timeout', 'guest').catch((error: unknown) => {
        beforeError = error;
      });
      await beforeHung;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(beforeError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await beforeAttempt;
      expect(beforeError).toBeInstanceOf(Error);
      expect((beforeError as Error).message).toContain('Target.getBrowserContexts timed out');

      // 2. After-snapshot hangs: hits the 10s deadline, closes the created context, and releases the tail.
      let afterError: unknown;
      const afterAttempt = runtime.pageForErrand('errand-after-timeout', 'guest').catch((error: unknown) => {
        afterError = error;
      });
      await afterHung;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(afterError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await afterAttempt;
      expect(afterError).toBeInstanceOf(Error);
      expect((afterError as Error).message).toContain('Target.getBrowserContexts timed out');
      expect(contextClose).toHaveBeenCalledOnce();

      // 3. Subsequent guest succeeds cleanly without blocking on either timed-out read.
      const recovered = await runtime.pageForErrand('errand-after-recovery', 'guest');
      expect(recovered.isClosed()).toBe(false);

      // Late rejections from both timed-out CDP reads must not surface as unhandled rejections.
      rejectHungBefore(new Error('late before failure'));
      rejectHungAfter(new Error('late after failure'));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks failed guest contexts when after-list times out and retries disposal on closeJob and sweep', async () => {
    keptJobs.add('errand-after-close-reject');
    keptJobs.add('errand-after-close-timeout');
    keptJobs.add('errand-unblocked-after-orphan');
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 45203,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49703 };
    });
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();

    let markFirstAfterHung!: () => void;
    const firstAfterHung = new Promise<void>((resolve) => {
      markFirstAfterHung = resolve;
    });
    let markSecondAfterHung!: () => void;
    const secondAfterHung = new Promise<void>((resolve) => {
      markSecondAfterHung = resolve;
    });
    let rejectFirstAfter!: (error: Error) => void;
    let rejectSecondAfter!: (error: Error) => void;
    let getContextsCalls = 0;
    let newContextCalls = 0;

    let allowFirstClose = false;
    let firstCloseCalls = 0;
    const firstContextClose = vi.fn(async () => {
      firstCloseCalls += 1;
      if (!allowFirstClose) throw new Error('Target.disposeBrowserContext failed');
    });

    let allowSecondClose = false;
    let secondCloseCalls = 0;
    let rejectSecondClose!: (error: Error) => void;
    const secondContextClose = vi.fn(async () => {
      secondCloseCalls += 1;
      if (!allowSecondClose) {
        return new Promise<never>((_resolve, reject) => {
          rejectSecondClose = reject;
        });
      }
    });

    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Target.getBrowserContexts') {
              getContextsCalls += 1;
              if (getContextsCalls === 2) {
                markFirstAfterHung();
                return new Promise<never>((_resolve, reject) => {
                  rejectFirstAfter = reject;
                });
              }
              if (getContextsCalls === 6) {
                markSecondAfterHung();
                return new Promise<never>((_resolve, reject) => {
                  rejectSecondAfter = reject;
                });
              }
              return { browserContextIds: [...contextIds] };
            }
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            newContextCalls += 1;
            const id = `guest-ctx-orphan-${newContextCalls}`;
            contextIds.push(id);
            const closeImpl =
              newContextCalls === 1
                ? firstContextClose
                : newContextCalls === 3
                  ? secondContextClose
                  : async () => undefined;
            return {
              close: async () => {
                await closeImpl();
                const idx = contextIds.indexOf(id);
                if (idx !== -1) contextIds.splice(idx, 1);
              },
              addInitScript: async () => undefined,
            };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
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

    await runtime.connection('assistant');
    vi.useFakeTimers();
    try {
      // 1. After-list times out and initial context.close() rejects: context stays tracked for closeJob retry.
      let rejectErr: unknown;
      const firstAttempt = runtime.pageForErrand('errand-after-close-reject', 'guest').catch((error: unknown) => {
        rejectErr = error;
      });
      await firstAfterHung;
      await vi.advanceTimersByTimeAsync(10_000);
      await firstAttempt;
      expect(rejectErr).toBeInstanceOf(Error);
      expect((rejectErr as Error).message).toContain('Target.getBrowserContexts timed out');
      expect(firstCloseCalls).toBe(1);

      // Creation queue is released immediately so another guest proceeds even while the orphan is still open.
      // That guest's post-activity sweep also retries the orphan; when it still fails, the orphan stays tracked.
      const unblockedPage = await runtime.pageForErrand('errand-unblocked-after-orphan', 'guest');
      expect(unblockedPage.isClosed()).toBe(false);
      expect(firstCloseCalls).toBe(2);

      // Subsequent closeJob retries disposal and untracks once context.close() resolves.
      allowFirstClose = true;
      await runtime.closeJob('errand-after-close-reject');
      expect(firstCloseCalls).toBe(3);
      await runtime.closeJob('errand-after-close-reject');
      expect(firstCloseCalls).toBe(3);

      // 2. After-list times out and initial context.close() hangs past GUEST_SHUTDOWN_WAIT_MS:
      //    queue releases after the bounded wait, and a later sweep retries and completes disposal.
      let timeoutErr: unknown;
      const secondAttempt = runtime.pageForErrand('errand-after-close-timeout', 'guest').catch((error: unknown) => {
        timeoutErr = error;
      });
      await secondAfterHung;
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(2_499);
      expect(timeoutErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await secondAttempt;
      expect(timeoutErr).toBeInstanceOf(Error);
      expect((timeoutErr as Error).message).toContain('Target.getBrowserContexts timed out');
      expect(secondCloseCalls).toBe(1);

      // While the first close() is still in flight, a sweep waits without calling a redundant close()
      // (which in Playwright resolves immediately while closing) and keeps the orphan tracked.
      const pendingSweep = runtime.releaseUnusedPages();
      await vi.advanceTimersByTimeAsync(2_500);
      await pendingSweep;
      expect(secondCloseCalls).toBe(1);

      // Once the original hanging close() rejects, the next sweep issues a fresh retry and untracks on success.
      rejectSecondClose(new Error('late close failure'));
      await vi.advanceTimersByTimeAsync(0);
      allowSecondClose = true;
      await runtime.releaseUnusedPages();
      expect(secondCloseCalls).toBe(2);
      await runtime.releaseUnusedPages();
      expect(secondCloseCalls).toBe(2);

      rejectFirstAfter(new Error('late first after failure'));
      rejectSecondAfter(new Error('late second after failure'));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends only the Chrome whose page will not close, and lets the next errand start a new one', async () => {
    const { spawn, browsers, createPage } = setupOwnedChrome();
    keptJobs = new Set(['stuck', 'other', 'next']);
    const other = await runtime.pageForErrand('other', 'assistant');
    let stopped = false;
    createPage.mockImplementation(
      async (attached) =>
        Object.assign(new EventEmitter(), {
          isClosed: () => false,
          close: async () => {
            throw new Error('No answer from this page');
          },
          context: () => ({ browser: () => attached.browser }),
        }) as unknown as Page,
    );
    const page = await runtime.pageForErrand('stuck', 'principal');
    browsers[1].once('disconnected', () => {
      stopped = true;
    });
    await runtime.discardPage('stuck', page);
    expect(stopped).toBe(true);
    expect(runtime.state().profiles).toMatchObject({
      principal: { state: 'stopped' },
      assistant: { state: 'running' },
    });
    expect(other.isClosed()).toBe(false);
    await runtime.pageForErrand('next', 'principal');
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('ends Chrome when the errand view never lets go of the page', async () => {
    const { browsers, createPage } = setupOwnedChrome();
    createPage.mockImplementation(
      async (attached) =>
        Object.assign(new EventEmitter(), {
          isClosed: () => false,
          close: async () => undefined,
          context: () => ({ browser: () => attached.browser }),
        }) as unknown as Page,
    );
    const page = await runtime.pageForErrand('job-1', 'principal');
    runtime.setErrandPageHooks({ onDetach: () => new Promise(() => undefined) });
    const ended = vi.fn();
    browsers[0].once('disconnected', ended);
    vi.useFakeTimers();
    try {
      const discarding = runtime.discardPage('job-1', page);
      await vi.advanceTimersByTimeAsync(7_500);
      await discarding;
    } finally {
      vi.useRealTimers();
    }
    expect(ended).toHaveBeenCalledOnce();
  });

  it('leaves the new page alone when an old close finishes after its Chrome was replaced', async () => {
    setupOwnedChrome();
    const stuck = await runtime.pageForErrand('job-1', 'principal');
    const attached = await vi.mocked(connection.connectChrome).mock.results[0]?.value;
    Object.assign(stuck, { context: () => ({ browser: () => attached.browser }) });
    let letGo!: () => void;
    runtime.setErrandPageHooks({ onDetach: () => new Promise((resolve) => (letGo = resolve)) });
    const closing = runtime.closeJob('job-1');
    await vi.waitFor(() => expect(letGo).toBeTypeOf('function'));
    await attached.close();
    const replacement = await runtime.pageForErrand('job-1', 'principal');
    expect(replacement).not.toBe(stuck);
    letGo();
    await closing;
    expect(replacement.isClosed()).toBe(false);
    expect(runtime.existingPageForJob('job-1')).toBe(replacement);
    runtime.setErrandPageHooks({});
  });

  it('clears a guest whose Chrome ended while the errand view was letting go', async () => {
    keptJobs.add('errand-g');
    const { browsers } = setupOwnedChrome();
    await runtime.pageForErrand('errand-g', 'guest');
    runtime.setErrandPageHooks({
      onDetach: async () => {
        browsers[0].emit('disconnected');
        await runtime.releaseUnusedPages();
      },
    });
    await runtime.closeJob('errand-g');
    runtime.setErrandPageHooks({});
    expect(runtime.isGuestPageLost('errand-g')).toBe(false);
    await expect(runtime.pageForErrand('errand-g', 'guest')).resolves.toBeDefined();
  });

  it('leaves the errand its other pages when the one to discard is already gone', async () => {
    setupOwnedChrome();
    const gone = await runtime.pageForErrand('job-1', 'principal');
    await gone.close();
    const current = await runtime.pageForErrand('job-1', 'principal');
    expect(current).not.toBe(gone);
    await runtime.discardPage('job-1', gone);
    expect(current.isClosed()).toBe(false);
  });

  it('refuses to call a page discarded when its Chrome cannot be stopped', async () => {
    setupOwnedChrome();
    const page = await runtime.pageForErrand('job-1', 'principal');
    const attached = await vi.mocked(connection.connectChrome).mock.results[0]?.value;
    Object.assign(page, {
      close: async () => undefined,
      context: () => ({ browser: () => attached.browser }),
    });
    vi.spyOn(attached, 'close').mockRejectedValueOnce(new Error('Chrome process did not stop'));
    await expect(runtime.discardPage('job-1', page)).rejects.toThrow('Chrome process did not stop');
  });

  it('defaults idle grace to 15 minutes, closes guest contexts immediately while keeping Chrome warm, then stops it', async () => {
    expect(CHROME_IDLE_GRACE_MS).toBe(15 * 60_000);
    const shortRuntime = new BrowserRuntime(
      file,
      undefined,
      process.execPath,
      async (jobId) => keptJobs.has(jobId),
      80,
    );
    const { spawn } = setupOwnedChrome();
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    try {
      // Launch principal Chrome for job-1, then close job-1; Chrome stays warm during grace window.
      await shortRuntime.pageForErrand('job-1', 'principal');
      expect(spawn).toHaveBeenCalledTimes(1);
      await shortRuntime.closeJob('job-1');
      expect(shortRuntime.state().profiles.principal.state).toBe('running');

      // A second errand within the grace window reuses warm Chrome with zero cold launches.
      keptJobs.add('job-2');
      await shortRuntime.pageForErrand('job-2', 'principal');
      expect(spawn).toHaveBeenCalledTimes(1);
      await shortRuntime.closeJob('job-2');
      expect(shortRuntime.state().profiles.principal.state).toBe('running');

      await vi.waitFor(() => {
        expect(shortRuntime.state().profiles.principal.state).toBe('stopped');
      });
    } finally {
      await shortRuntime.stop();
    }
  });

  it('relaunches cleanly once when a warm CDP connection fails its liveness probe or dies mid-page creation', async () => {
    let probeFails = false;
    let createCount = 0;
    const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 41000 + createCount,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 47000 + createCount };
    });
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      let connected = true;
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Browser.getVersion' && probeFails) {
              throw new Error('Target closed after sleep');
            }
            return {};
          },
        },
        browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    let failNextJobPage = false;
    vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
      createCount += 1;
      if (failNextJobPage) {
        failNextJobPage = false;
        throw new Error('WebSocket is not open');
      }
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

    // Warm up Chrome with job-1, then close it so the profile sits warm-idle.
    await runtime.pageForErrand('job-1', 'principal');
    expect(spawn).toHaveBeenCalledTimes(1);
    await runtime.closeJob('job-1');

    // Simulate dead CDP after host sleep while idle: Browser.getVersion rejects -> connection() stops stale Chrome and relaunches.
    probeFails = true;
    const recovered = await runtime.connection('principal');
    expect(recovered.browser.isConnected()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    probeFails = false;

    // Simulate WebSocket dying mid-pageForJob on a warm idle connection -> pageForErrand retries once with a fresh Chrome.
    keptJobs.add('job-2');
    failNextJobPage = true;
    const page2 = await runtime.pageForErrand('job-2', 'principal');
    expect(page2.isClosed()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(3);

    // While job-2 is active (slot has an open window), a slow/failing probe or secondary page failure must NOT kill live Chrome.
    probeFails = true;
    const liveConn = await runtime.connection('principal');
    expect(liveConn.browser.isConnected()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(3);
    failNextJobPage = true;
    await expect(runtime.pageForErrand('job-3', 'principal')).rejects.toThrow('WebSocket is not open');
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(page2.isClosed()).toBe(false);
  });

  it('protects in-progress page creation from concurrent probe failure and recovers after disconnected clears a warm-idle slot', async () => {
    let probeFails = false;
    let createCount = 0;
    const browserEvents: EventEmitter[] = [];
    const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 42000 + createCount,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 48000 + createCount };
    });
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const events = new EventEmitter();
      browserEvents.push(events);
      let connected = true;
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Browser.getVersion' && probeFails) {
              throw new Error('CDP probe timed out while busy');
            }
            return {};
          },
        },
        browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();

    let pauseNextPage = false;
    let enteredPausedPage!: () => void;
    let releasePausedPage!: () => void;
    let disconnectBeforeReject = false;

    vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
      createCount += 1;
      if (pauseNextPage) {
        pauseNextPage = false;
        enteredPausedPage();
        await new Promise<void>((resolve) => {
          releasePausedPage = resolve;
        });
      }
      if (disconnectBeforeReject) {
        disconnectBeforeReject = false;
        // Emit disconnected before rejecting, mirroring real transport teardown clearing slot.attached.
        browserEvents.at(-1)?.emit('disconnected');
        throw new Error('Target page, context or browser has been closed');
      }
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

    // Warm up Chrome with job-1, then close it so the profile sits warm-idle.
    await runtime.pageForErrand('job-1', 'principal');
    expect(spawn).toHaveBeenCalledTimes(1);
    await runtime.closeJob('job-1');

    // Start job-2 page creation and pause inside createBackgroundPage (before slot.windows registers job-2).
    const entered = new Promise<void>((resolve) => {
      enteredPausedPage = resolve;
    });
    pauseNextPage = true;
    keptJobs.add('job-2');
    const creatingJob2 = runtime.pageForErrand('job-2', 'principal');
    await entered;

    // A concurrent connection() call sees pendingPageCreations > 0, skips probe, and never stops Chrome.
    probeFails = true;
    const concurrentConn = await runtime.connection('principal');
    expect(concurrentConn.browser.isConnected()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    releasePausedPage();
    const page2 = await creatingJob2;
    expect(page2.isClosed()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    // Return to warm-idle, then emit 'disconnected' before createBackgroundPage rejects -> recovers cleanly once.
    probeFails = false;
    await runtime.closeJob('job-2');
    disconnectBeforeReject = true;
    keptJobs.add('job-3');
    const page3 = await runtime.pageForErrand('job-3', 'principal');
    expect(page3.isClosed()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('probes warm-idle assistant Chrome before guest setup and protects in-flight guest setup from concurrent probes', async () => {
    let failFirstConnectionProbe = false;
    let pauseNextGuestContext = false;
    let enteredGuestNewContext!: () => void;
    let releaseGuestNewContext!: () => void;
    let launchCount = 0;

    const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
      launchCount += 1;
      const child = Object.assign(new EventEmitter(), {
        pid: 43000 + launchCount,
        exitCode: null as number | null,
        signalCode: null,
      });
      return { child: child as ChildProcess, debuggerPort: 49000 + launchCount };
    });
    vi.spyOn(chrome, 'prepareChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
    vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
    vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
      const connId = launchCount;
      const events = new EventEmitter();
      let connected = true;
      const contextIds = ['default'];
      return {
        child: owned.child,
        debuggerPort: owned.debuggerPort,
        session: {
          send: async (method: string) => {
            if (method === 'Browser.getVersion') {
              if ((connId === 1 && failFirstConnectionProbe) || connId === 2) {
                if (connId === 1) throw new Error('Stale warm-idle assistant CDP');
                if (pauseNextGuestContext) throw new Error('Concurrent probe during active guest setup');
              }
              return {};
            }
            if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contextIds] };
            return {};
          },
        },
        browser: Object.assign(events, {
          isConnected: () => connected,
          version: () => 'fixture',
          newContext: async () => {
            if (pauseNextGuestContext) {
              enteredGuestNewContext();
              await new Promise<void>((resolve) => {
                releaseGuestNewContext = resolve;
              });
            }
            contextIds.push(`guest-ctx-${contextIds.length}`);
            return { close: async () => undefined, addInitScript: async () => undefined };
          },
        }),
        close: async () => {
          connected = false;
          events.emit('disconnected');
        },
      } as unknown as connection.ChromeConnection;
    });
    vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
    vi.spyOn(connection, 'applyChromeContextPolicy').mockResolvedValue();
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

    // Warm up assistant Chrome and return it to warm-idle.
    await runtime.pageForErrand('assistant-warm', 'assistant');
    expect(spawn).toHaveBeenCalledTimes(1);
    await runtime.closeJob('assistant-warm');

    // First guest errand sees a dead warm-idle assistant CDP -> probes, replaces it, and enters newContext.
    failFirstConnectionProbe = true;
    pauseNextGuestContext = true;
    const entered = new Promise<void>((resolve) => {
      enteredGuestNewContext = resolve;
    });
    keptJobs.add('guest-1');
    const creatingGuest = runtime.pageForErrand('guest-1', 'guest');
    await entered;
    expect(spawn).toHaveBeenCalledTimes(2);

    // Concurrent connection('assistant') sees pendingPageCreations > 0 and skips probing -> never kills conn #2.
    const concurrentAssistant = await runtime.connection('assistant');
    expect(concurrentAssistant.browser.isConnected()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);

    pauseNextGuestContext = false;
    releaseGuestNewContext();
    const guestPage = await creatingGuest;
    expect(guestPage.isClosed()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
