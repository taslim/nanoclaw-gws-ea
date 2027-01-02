import { lstat, rename } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';

import { isErrno } from '../../community-portal/errors.js';
import { log } from '../../log.js';
import { browserDiagnosticsUnsafe } from './authentication-signatures.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import {
  browserAvailability,
  browserConfigured,
  browserUnavailableMessage,
  SYSTEM_CHROME,
  type BrowserAvailability,
} from './availability.js';
import { prepareChromeProfile, retireChromeProfile, spawnChrome, stopChrome, type OwnedChrome } from './chrome.js';
import {
  applyChromeContextPolicy,
  connectChrome,
  createBackgroundPage,
  verifyChromePolicy,
  waitForContextDownloads,
  type ChromeConnection,
} from './connection.js';
import type { BrowserIdentityContext, PersistentIdentityContext } from './errands.js';
import { ensurePrivateDirectory, legacyBrowserPaths, profileBrowserPaths, type BrowserPaths } from './paths.js';
import { startPublicBrowserProxy, type PublicBrowserProxy } from './proxy.js';
import { ErrandTabManager, PAGE_CLOSE_TIMEOUT_MS } from './windows.js';

export const CHROME_IDLE_GRACE_MS = 15 * 60_000;
const CDP_PROBE_TIMEOUT_MS = 2_000;
const GUEST_SHUTDOWN_WAIT_MS = 2_500;
const DISCARD_WAIT_MS = PAGE_CLOSE_TIMEOUT_MS + 2_500;
const GUEST_CONTEXT_LIST_TIMEOUT_MS = 10_000;
const PERSISTENT_PROFILES: readonly PersistentIdentityContext[] = ['principal', 'assistant'];

async function probeCdpAlive(connection: ChromeConnection, timeoutMs = CDP_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!connection.browser.isConnected()) return false;
  if (typeof connection.session?.send !== 'function') return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      connection.session.send('Browser.getVersion').then(
        () => connection.browser.isConnected(),
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitBestEffort(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function closeContextBounded(
  context: BrowserContext,
  timeoutMs: number,
): { readonly closed: Promise<boolean>; readonly settled: Promise<boolean> } {
  const settled = Promise.resolve()
    .then(() => context.close())
    .then(
      () => true,
      () => false,
    );
  const closed = (async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        settled,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
  return { closed, settled };
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    throw new GuestContextLostError();
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new GuestContextLostError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } catch (error) {
    void promise.catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function listBrowserContextIds(
  connection: ChromeConnection,
  signal: AbortSignal,
  timeoutMs = GUEST_CONTEXT_LIST_TIMEOUT_MS,
): Promise<readonly string[]> {
  if (signal.aborted) throw new GuestContextLostError();
  const promise = connection.session.send('Target.getBrowserContexts');
  void promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  let onAbort!: () => void;
  const bounded = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Target.getBrowserContexts timed out')), timeoutMs);
    timer.unref();
    onAbort = () => reject(new GuestContextLostError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return (await Promise.race([promise, bounded])).browserContextIds;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

export class BrowserUnavailableError extends Error {
  readonly code = 'browser_unavailable';
  constructor() {
    super('Browser is unavailable; ask your operator to check Chrome and browser health.');
  }
}

export class GuestContextLostError extends Error {
  readonly code = 'guest_page_lost';
  constructor() {
    super('Ephemeral guest browser context was lost after Chrome disconnected; restart the errand page explicitly.');
  }
}

type AvailableBrowser = Extract<BrowserAvailability, { available: true }>;

export type ChromeProfileRuntimeState =
  | {
      readonly state: 'running';
      readonly pid: number | undefined;
      readonly version: string;
      readonly debuggerPort: number;
    }
  | { readonly state: 'starting' | 'stopped' | 'unavailable' };

interface ProfileSlot {
  readonly profile: PersistentIdentityContext;
  attached: ChromeConnection | undefined;
  windows: ErrandTabManager | undefined;
  closing: boolean;
  starting: boolean;
  pendingPageCreations: number;
  startup: AbortController | undefined;
  retiring: Promise<void>;
  generation: number;
  idleTimer: NodeJS.Timeout | undefined;
  recoveredProfile: string | undefined;
  lastFailure: { reason: 'browser_unavailable'; at: string } | null;
}

type LiveGuestContextSlot = {
  readonly status: 'live';
  readonly context: BrowserContext;
  readonly browserContextId: string;
  readonly tabs: ErrandTabManager;
};

type LostGuestContextSlot = {
  readonly status: 'lost';
  disposed: boolean;
  context?: BrowserContext;
  tabs?: ErrandTabManager;
};

interface ActiveGuestCreation {
  cancelled: boolean;
  readonly abort: AbortController;
  slotCreation?: Promise<void>;
}

interface OrphanedGuestContext {
  readonly errandId: string;
  readonly connection: ChromeConnection;
  readonly context: BrowserContext;
  deferActivityVersion: number | undefined;
  pendingClose: Promise<boolean> | undefined;
  readonly onContextClose: (() => void) | undefined;
  disposed: boolean;
}

type GuestContextSlot = LiveGuestContextSlot | LostGuestContextSlot;

function createProfileSlot(profile: PersistentIdentityContext): ProfileSlot {
  return {
    profile,
    attached: undefined,
    windows: undefined,
    closing: false,
    starting: false,
    pendingPageCreations: 0,
    startup: undefined,
    retiring: Promise.resolve(),
    generation: 0,
    idleTimer: undefined,
    recoveredProfile: undefined,
    lastFailure: null,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

/**
 * One-time atomic upgrade from legacy single `<root>/profile` to `<root>/profiles/principal/profile`.
 * Must be called strictly AFTER `retireChromeProfile(legacyBrowserPaths(root), chromePath)` stops any
 * pre-upgrade Chrome process. Assistant profile stays fresh so assistant-owned logins re-sign in cleanly.
 */
async function migrateLegacyProfileIfNeeded(root: string): Promise<void> {
  const legacy = legacyBrowserPaths(root);
  const principal = profileBrowserPaths(root, 'principal');
  if (!(await pathExists(legacy.profileDir))) return;
  if (await pathExists(principal.profileDir)) return;
  await ensurePrivateDirectory(path.dirname(principal.root));
  await ensurePrivateDirectory(principal.root);
  await rename(legacy.profileDir, principal.profileDir);
  if ((await pathExists(legacy.stagingDir)) && !(await pathExists(principal.stagingDir))) {
    await rename(legacy.stagingDir, principal.stagingDir);
  }
}

export class BrowserRuntime {
  private availability: BrowserAvailability = { available: false, reason: 'browser-root-unconfigured' };
  private proxy: PublicBrowserProxy | undefined;
  private readonly slots: Record<PersistentIdentityContext, ProfileSlot> = {
    principal: createProfileSlot('principal'),
    assistant: createProfileSlot('assistant'),
  };
  private readonly guestContexts = new Map<string, GuestContextSlot>();
  private readonly guestDisposals = new Map<string, Promise<void>>();
  private readonly orphanedGuestContexts = new Map<string, Set<OrphanedGuestContext>>();
  private readonly activeGuestCreations = new Map<string, Set<ActiveGuestCreation>>();
  private readonly guestCreationTails = new WeakMap<ChromeConnection, Promise<void>>();
  private readonly retiredGuestConnections = new WeakSet<ChromeConnection>();
  private readonly guestTailRetireCallbacks = new WeakMap<ChromeConnection, Set<() => void>>();
  private lastGuestCreationTail: Promise<void> = Promise.resolve();
  private compositor: Page | undefined;
  private compositorContext: BrowserContext | undefined;
  private compositorConnection: ChromeConnection | undefined;
  private compositorPendingConnection: ChromeConnection | undefined;
  private compositorPromise: Promise<Page | undefined> | undefined;
  private compositorAbort: AbortController | undefined;
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;
  private activities = 0;
  private activityVersion = 0;
  private migratedLegacyRoot: string | undefined;
  private lastFailure: { reason: 'browser_unavailable'; at: string } | null = null;
  private readonly disconnectListeners = new Set<() => void>();
  private errandPageHooks: {
    readonly hasViewer?: (errandId: string) => boolean;
    readonly onAttach?: (errandId: string, page: Page, tabManager: ErrandTabManager) => void;
    readonly onDetach?: (errandId: string) => Promise<void> | void;
  } = {};

  constructor(
    private readonly root?: string,
    private readonly admissionReady: () => boolean = () => true,
    private readonly chromePath: string = SYSTEM_CHROME,
    private readonly keepJobPage: (jobId: string) => Promise<boolean> = async () => true,
    private readonly idleGraceMs: number = CHROME_IDLE_GRACE_MS,
  ) {}

  setErrandPageHooks(hooks: {
    readonly hasViewer?: (errandId: string) => boolean;
    readonly onAttach?: (errandId: string, page: Page, tabManager: ErrandTabManager) => void;
    readonly onDetach?: (errandId: string) => Promise<void> | void;
  }): void {
    this.errandPageHooks = hooks;
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private pathsForProfile(policy: AvailableBrowser, profile: PersistentIdentityContext): BrowserPaths {
    return profileBrowserPaths(policy.paths.root, profile);
  }

  /** Check availability on each use; a configured browser prewarms the proxy without starting Chrome. */
  async reconcile(): Promise<void> {
    if (
      (this.slots.principal.startup || this.slots.assistant.startup) &&
      !(await browserAvailability(this.root, this.chromePath)).available
    ) {
      this.slots.principal.startup?.abort();
      this.slots.assistant.startup?.abort();
    }
    return this.exclusive(() => this.reconcileAvailability());
  }

  private async reconcileAvailability(): Promise<void> {
    if (this.stopped) {
      await this.stopOwned();
      return;
    }
    const current = await browserAvailability(this.root, this.chromePath);
    if (!current.available) {
      await this.stopOwned();
      this.availability = current;
      return;
    }
    if (browserDiagnosticsUnsafe()) {
      this.availability = current;
      await this.stopOwned();
      this.lastFailure = { reason: 'browser_unavailable', at: new Date().toISOString() };
      return;
    }
    if (
      this.availability.available &&
      (this.availability.paths.root !== current.paths.root || this.availability.chromePath !== current.chromePath)
    ) {
      await this.stopOwned();
      this.migratedLegacyRoot = undefined;
      for (const profile of PERSISTENT_PROFILES) this.slots[profile].recoveredProfile = undefined;
    }
    this.availability = current;

    if (this.migratedLegacyRoot !== current.paths.root) {
      await retireChromeProfile(legacyBrowserPaths(current.paths.root), current.chromePath);
      await migrateLegacyProfileIfNeeded(current.paths.root);
      this.migratedLegacyRoot = current.paths.root;
    }

    for (const profile of PERSISTENT_PROFILES) {
      const slot = this.slots[profile];
      const profilePaths = this.pathsForProfile(current, profile);
      if (slot.recoveredProfile !== profilePaths.profileDir) {
        await retireChromeProfile(profilePaths, current.chromePath);
        slot.recoveredProfile = profilePaths.profileDir;
      }
    }
    if (this.stopped) return;
    if (!this.proxy) this.proxy = await startPublicBrowserProxy();
  }

  async assertAvailable(): Promise<void> {
    await this.reconcile();
    if (!this.availability.available) throw new BrowserUnavailableError();
  }

  /** Host internals only. No endpoint/session/browser object is ever serialized to a tool response. */
  async connection(profile: PersistentIdentityContext = 'principal'): Promise<ChromeConnection> {
    const { attached } = await this.acquireSlotConnection(profile, false);
    return attached;
  }

  private acquireSlotConnection(
    profile: PersistentIdentityContext,
    reservePageCreation: boolean,
  ): Promise<{
    readonly attached: ChromeConnection;
    readonly windows: ErrandTabManager;
    readonly wasWarmIdle: boolean;
  }> {
    return this.exclusive(async () => {
      await this.reconcileAvailability();
      if (this.stopped || !this.availability.available || !this.proxy) throw new BrowserUnavailableError();
      const slot = this.slots[profile];
      await slot.retiring;
      let wasWarmIdle = false;
      let attached: ChromeConnection | undefined;
      if (slot.attached) {
        const existing = slot.attached;
        if (this.slotOccupancy(slot) > 0) {
          if (existing.browser.isConnected()) attached = existing;
        } else {
          wasWarmIdle = true;
          if (await probeCdpAlive(existing)) {
            if (slot.attached === existing && existing.browser.isConnected()) attached = existing;
          } else if (slot.attached === existing && this.slotOccupancy(slot) > 0) {
            if (existing.browser.isConnected()) attached = existing;
          }
        }
        if (!attached && slot.attached === existing) {
          await this.stopSlotChrome(slot);
          wasWarmIdle = false;
        }
      }
      if (this.stopped || !this.availability.available || !this.proxy) throw new BrowserUnavailableError();
      if (!attached) {
        attached = await this.launchSlot(slot, this.availability, this.proxy);
        wasWarmIdle = false;
      }
      const windows = slot.windows;
      if (!windows || slot.attached !== attached) throw new BrowserUnavailableError();
      if (reservePageCreation) slot.pendingPageCreations += 1;
      return { attached, windows, wasWarmIdle };
    });
  }

  private async launchSlot(
    slot: ProfileSlot,
    policy: AvailableBrowser,
    proxy: PublicBrowserProxy,
  ): Promise<ChromeConnection> {
    const profilePaths = this.pathsForProfile(policy, slot.profile);
    slot.starting = true;
    const generation = ++slot.generation;
    const startup = new AbortController();
    slot.startup = startup;
    const startupTimer = setTimeout(() => startup.abort(), 30_000);
    startupTimer.unref();
    let connection: ChromeConnection | undefined;
    let owned: OwnedChrome | undefined;
    let preparing: Promise<void> | undefined;
    let spawning: Promise<OwnedChrome> | undefined;
    let rejectAborted!: (reason: BrowserUnavailableError) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = reject;
    });
    const onAbort = (): void => rejectAborted(new BrowserUnavailableError());
    startup.signal.addEventListener('abort', onAbort, { once: true });
    const check = (): void => {
      startup.signal.throwIfAborted();
      if (this.stopped || generation !== slot.generation) throw new BrowserUnavailableError();
    };
    const onExit = (): void => startup.abort();
    try {
      const attaching = (async () => {
        await retireChromeProfile(profilePaths, policy.chromePath);
        check();
        preparing = prepareChromeProfile(profilePaths);
        await preparing;
        check();
        spawning = spawnChrome(
          { chromePath: policy.chromePath, paths: profilePaths, proxyUrl: proxy.url },
          startup.signal,
        );
        owned = await spawning;
        owned.child.once('exit', onExit);
        owned.child.once('error', onExit);
        try {
          check();
          connection = await connectChrome(owned, profilePaths, startup.signal);
          check();
          const windows = new ErrandTabManager(connection);
          const probe = await windows.pageForJob('__host_launch_probe__');
          try {
            await verifyChromePolicy(probe);
          } finally {
            await windows.close();
          }
          check();
          if (!connection.browser.isConnected()) throw new BrowserUnavailableError();
          return connection;
        } catch (error) {
          await stopChrome(owned.child);
          void connection?.close().catch(() => undefined);
          throw error;
        }
      })();
      const attached = await Promise.race([attaching, aborted]);
      check();
      if (!attached.browser.isConnected()) throw new BrowserUnavailableError();
      slot.attached = attached;
      slot.windows = new ErrandTabManager(attached);
      slot.lastFailure = null;
      this.lastFailure = null;
      attached.browser.once('disconnected', () => {
        if (slot.closing || slot.attached !== attached) return;
        slot.attached = undefined;
        slot.windows = undefined;
        if (slot.profile === 'assistant') {
          this.retireGuestConnection(attached);
          this.pruneOrphanedGuestContexts(attached);
          for (const [errandId, guest] of this.guestContexts.entries()) {
            if (guest.status === 'live') {
              this.guestContexts.set(errandId, {
                status: 'lost',
                disposed: false,
                context: guest.context,
                tabs: guest.tabs,
              });
            }
          }
        }
        slot.retiring = stopChrome(attached.child).catch(() => {
          const failure = { reason: 'browser_unavailable' as const, at: new Date().toISOString() };
          slot.lastFailure = failure;
          this.lastFailure = failure;
          log.warn('Browser process cleanup will be rechecked', { reason: 'browser_unavailable' });
        });
        for (const listener of [...this.disconnectListeners]) listener();
      });
      this.scheduleIdleStop(slot);
      return attached;
    } catch {
      startup.abort();
      await preparing?.catch(() => undefined);
      if (!owned && spawning) owned = await spawning.catch(() => undefined);
      if (owned) await stopChrome(owned.child);
      void connection?.close().catch(() => undefined);
      const failure = { reason: 'browser_unavailable' as const, at: new Date().toISOString() };
      slot.lastFailure = failure;
      this.lastFailure = failure;
      throw new BrowserUnavailableError();
    } finally {
      clearTimeout(startupTimer);
      startup.signal.removeEventListener('abort', onAbort);
      owned?.child.removeListener('exit', onExit);
      owned?.child.removeListener('error', onExit);
      if (slot.startup === startup) slot.startup = undefined;
      slot.starting = false;
    }
  }

  private retireGuestConnection(connection: ChromeConnection | undefined): void {
    if (!connection) return;
    this.retiredGuestConnections.add(connection);
    const callbacks = this.guestTailRetireCallbacks.get(connection);
    if (!callbacks) return;
    this.guestTailRetireCallbacks.delete(connection);
    for (const cb of callbacks) cb();
  }

  private isGuestConnectionActive(connection: ChromeConnection): boolean {
    return (
      !this.retiredGuestConnections.has(connection) &&
      this.slots.assistant.attached === connection &&
      connection.browser.isConnected()
    );
  }

  private removeOrphanedGuestContext(entry: OrphanedGuestContext): void {
    entry.disposed = true;
    if (entry.onContextClose && typeof entry.context.off === 'function') {
      entry.context.off('close', entry.onContextClose);
    }
    const entries = this.orphanedGuestContexts.get(entry.errandId);
    if (!entries) return;
    entries.delete(entry);
    if (entries.size === 0) this.orphanedGuestContexts.delete(entry.errandId);
  }

  private pruneOrphanedGuestContexts(connection: ChromeConnection): void {
    for (const entries of [...this.orphanedGuestContexts.values()]) {
      for (const entry of [...entries]) {
        if (entry.connection === connection) this.removeOrphanedGuestContext(entry);
      }
    }
  }

  private async closeOrTrackOrphanedGuestContext(
    errandId: string,
    connection: ChromeConnection,
    context: BrowserContext,
  ): Promise<void> {
    let settledResult: boolean | undefined;
    const { closed, settled } = closeContextBounded(context, GUEST_SHUTDOWN_WAIT_MS);
    const trackedSettled = settled.then((resolved) => {
      settledResult = resolved;
      return resolved;
    });
    if (await closed) return;
    if (!this.isGuestConnectionActive(connection)) return;
    let entries = this.orphanedGuestContexts.get(errandId);
    if (!entries) {
      entries = new Set();
      this.orphanedGuestContexts.set(errandId, entries);
    }
    const onContextClose = (): void => {
      this.removeOrphanedGuestContext(entry);
    };
    const entry: OrphanedGuestContext = {
      errandId,
      connection,
      context,
      deferActivityVersion: this.activities === 1 ? this.activityVersion : undefined,
      pendingClose: settledResult === undefined ? trackedSettled : undefined,
      onContextClose: typeof context.once === 'function' ? onContextClose : undefined,
      disposed: false,
    };
    if (entry.onContextClose && typeof context.once === 'function') {
      context.once('close', entry.onContextClose);
    }
    entries.add(entry);
    void trackedSettled.then((resolved) => {
      if (entry.pendingClose === trackedSettled) entry.pendingClose = undefined;
      if (resolved) this.removeOrphanedGuestContext(entry);
    });
  }

  private async retryOrphanedGuestContext(entry: OrphanedGuestContext, allowRetired = false): Promise<void> {
    if (entry.disposed) return;
    if (!allowRetired && !this.isGuestConnectionActive(entry.connection)) {
      this.removeOrphanedGuestContext(entry);
      return;
    }
    if (!entry.connection.browser.isConnected()) {
      this.removeOrphanedGuestContext(entry);
      return;
    }
    if (entry.pendingClose) {
      await waitBestEffort(entry.pendingClose, GUEST_SHUTDOWN_WAIT_MS);
      if (!entry.disposed && !allowRetired && !this.isGuestConnectionActive(entry.connection)) {
        this.removeOrphanedGuestContext(entry);
      }
      return;
    }
    const { closed, settled } = closeContextBounded(entry.context, GUEST_SHUTDOWN_WAIT_MS);
    entry.pendingClose = settled;
    void settled.then((resolved) => {
      if (entry.pendingClose === settled) entry.pendingClose = undefined;
      if (resolved) this.removeOrphanedGuestContext(entry);
    });
    const didClose = await closed;
    if (didClose) {
      this.removeOrphanedGuestContext(entry);
    } else if (!entry.disposed && !allowRetired && !this.isGuestConnectionActive(entry.connection)) {
      this.removeOrphanedGuestContext(entry);
    }
  }

  private async disposeOrphanedGuestContextsForErrand(errandId: string, sweepVersion?: number): Promise<boolean> {
    const entries = this.orphanedGuestContexts.get(errandId);
    if (!entries || entries.size === 0) return false;
    let hadEntries = false;
    for (const entry of [...entries]) {
      if (sweepVersion !== undefined && entry.deferActivityVersion === sweepVersion) {
        entry.deferActivityVersion = undefined;
        continue;
      }
      entry.deferActivityVersion = undefined;
      hadEntries = true;
      await this.retryOrphanedGuestContext(entry);
    }
    return hadEntries;
  }

  private drainOrphanedGuestContexts(connection?: ChromeConnection): Promise<void>[] {
    const disposals: Promise<void>[] = [];
    for (const [errandId, entries] of [...this.orphanedGuestContexts.entries()]) {
      for (const entry of [...entries]) {
        if (connection && entry.connection !== connection) continue;
        entries.delete(entry);
        if (entry.connection.browser.isConnected()) {
          disposals.push(this.retryOrphanedGuestContext(entry, true));
        }
      }
      if (entries.size === 0) this.orphanedGuestContexts.delete(errandId);
    }
    return disposals;
  }

  private holdGuestTailUntilSettled(
    connection: ChromeConnection,
    pending: Promise<unknown>,
    release: () => void,
    maxWaitMs?: number,
  ): void {
    if (this.retiredGuestConnections.has(connection) || !connection.browser.isConnected()) {
      release();
      return;
    }
    let released = false;
    let callbacks = this.guestTailRetireCallbacks.get(connection);
    if (!callbacks) {
      callbacks = new Set();
      this.guestTailRetireCallbacks.set(connection, callbacks);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (released) return;
      released = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      connection.browser.off('disconnected', finish);
      callbacks.delete(finish);
      release();
    };
    callbacks.add(finish);
    connection.browser.once('disconnected', finish);
    if (maxWaitMs !== undefined) {
      timer = setTimeout(finish, Math.max(1, maxWaitMs));
      timer.unref?.();
    }
    void pending.then(finish, finish);
  }

  private async createGuestSlot(
    errandId: string,
    connection: ChromeConnection,
    creation: ActiveGuestCreation,
  ): Promise<LiveGuestContextSlot> {
    const prior = this.guestCreationTails.get(connection) ?? Promise.resolve();
    let releaseOwn!: () => void;
    const ownDone = new Promise<void>((resolve) => {
      releaseOwn = resolve;
    });
    const currentTail = Promise.all([prior, ownDone]).then(() => undefined);
    this.guestCreationTails.set(connection, currentTail);
    this.lastGuestCreationTail = currentTail;

    let context: BrowserContext | undefined;
    let finishSlotCreation: (() => void) | undefined;
    let pendingTailWait: Promise<unknown> | undefined;
    try {
      await raceWithAbort(prior, creation.abort.signal);
      if (creation.cancelled || this.stopped) throw new GuestContextLostError();
      creation.slotCreation = new Promise<void>((resolve) => {
        finishSlotCreation = resolve;
      });
      const existing = this.guestContexts.get(errandId);
      if (existing) {
        if (existing.status === 'lost') throw new GuestContextLostError();
        return existing;
      }
      const before = new Set(await listBrowserContextIds(connection, creation.abort.signal));

      let captureState: 'pending' | 'captured' | 'aborted' = 'pending';
      let lateContextToClose: BrowserContext | undefined;
      const newContextPromise = connection.browser.newContext({ viewport: null, acceptDownloads: false });
      const newContextSettled = newContextPromise.then(
        async (lateContext) => {
          if (captureState === 'aborted') {
            await this.closeOrTrackOrphanedGuestContext(errandId, connection, lateContext);
          } else if (captureState === 'pending') {
            lateContextToClose = lateContext;
          }
        },
        () => undefined,
      );
      pendingTailWait = newContextSettled;
      try {
        context = await raceWithAbort(newContextPromise, creation.abort.signal);
        captureState = 'captured';
        lateContextToClose = undefined;
      } catch (error) {
        captureState = 'aborted';
        if (lateContextToClose) {
          context = lateContextToClose;
          lateContextToClose = undefined;
        }
        throw error;
      }
      pendingTailWait = undefined;

      const after = await listBrowserContextIds(connection, creation.abort.signal);

      const created = after.filter((id) => !before.has(id));
      if (created.length !== 1 || !created[0]) throw new Error('Guest browser context identity is ambiguous');
      const browserContextId = created[0];
      await raceWithAbort(prepareAuthenticationIsolation(context, true), creation.abort.signal);
      await applyChromeContextPolicy(connection.session, browserContextId, { signal: creation.abort.signal });
      if (creation.cancelled || this.stopped) throw new GuestContextLostError();
      const tabs = new ErrandTabManager(connection, context, browserContextId);
      const slot: LiveGuestContextSlot = { status: 'live', context, browserContextId, tabs };
      this.guestContexts.set(errandId, slot);
      return slot;
    } catch (error) {
      if (context) await this.closeOrTrackOrphanedGuestContext(errandId, connection, context);
      throw error;
    } finally {
      finishSlotCreation?.();
      if (!pendingTailWait) {
        releaseOwn();
      } else {
        this.holdGuestTailUntilSettled(connection, pendingTailWait, releaseOwn);
      }
    }
  }

  private trackGuestDisposal(errandId: string, guest: GuestContextSlot): Promise<void> {
    const prior = this.guestDisposals.get(errandId);
    const run = async (): Promise<void> => {
      await prior?.catch(() => undefined);
      await this.disposeGuestSlot(guest);
    };
    const disposal = run().finally(() => {
      if (this.guestDisposals.get(errandId) === disposal) {
        this.guestDisposals.delete(errandId);
      }
    });
    this.guestDisposals.set(errandId, disposal);
    return disposal;
  }

  private async disposeGuestSlot(guest: GuestContextSlot): Promise<void> {
    if (guest.status === 'live') {
      await guest.tabs.close().catch(() => undefined);
      await waitForContextDownloads(guest.context).catch(() => undefined);
      await guest.context.close().catch(() => undefined);
      return;
    }
    if (guest.disposed) return;
    guest.disposed = true;
    const tabs = guest.tabs;
    const context = guest.context;
    guest.tabs = undefined;
    guest.context = undefined;
    await tabs?.close().catch(() => undefined);
    if (context) {
      await waitForContextDownloads(context).catch(() => undefined);
      await context.close().catch(() => undefined);
    }
  }

  private liveGuestContextCount(): number {
    let count = 0;
    for (const guest of this.guestContexts.values()) {
      if (guest.status === 'live') count += 1;
    }
    return count;
  }

  isGuestPageLost(errandId: string): boolean {
    return this.guestContexts.get(errandId)?.status === 'lost';
  }

  tabManagerForErrand(errandId: string): ErrandTabManager | undefined {
    const guest = this.guestContexts.get(errandId);
    if (guest?.status === 'live') return guest.tabs;
    for (const profile of PERSISTENT_PROFILES) {
      const slot = this.slots[profile];
      if (
        slot.attached?.browser.isConnected() &&
        (slot.windows?.existingPageForJob(errandId) || (slot.windows?.allPagesForErrand(errandId).length ?? 0) > 0)
      ) {
        return slot.windows;
      }
    }
    return undefined;
  }

  existingPagesForErrand(errandId: string): readonly Page[] {
    return this.tabManagerForErrand(errandId)?.allPagesForErrand(errandId) ?? [];
  }

  /** Returns the errand's existing live page without launching Chrome or creating a window. */
  existingPageForJob(jobId: string): Page | undefined {
    if (this.stopped) return undefined;
    const guest = this.guestContexts.get(jobId);
    if (guest) {
      if (guest.status === 'lost') return undefined;
      return guest.tabs.existingPageForJob(jobId);
    }
    for (const profile of PERSISTENT_PROFILES) {
      const slot = this.slots[profile];
      if (!slot.attached?.browser.isConnected()) continue;
      const page = slot.windows?.existingPageForJob(jobId);
      if (page) return page;
    }
    return undefined;
  }

  async pageForErrand(errandId: string, identityContext: BrowserIdentityContext): Promise<Page> {
    return this.withActivity(async () => {
      if (identityContext === 'guest') {
        const creation: ActiveGuestCreation = { cancelled: false, abort: new AbortController() };
        let tokens = this.activeGuestCreations.get(errandId);
        if (!tokens) {
          tokens = new Set();
          this.activeGuestCreations.set(errandId, tokens);
        }
        tokens.add(creation);
        const assistantSlot = this.slots.assistant;
        let reservedAssistant = false;
        try {
          const existingGuest = this.guestContexts.get(errandId);
          if (existingGuest?.status === 'lost') throw new GuestContextLostError();
          const { attached: conn } = await this.acquireSlotConnection('assistant', true);
          reservedAssistant = true;
          if (creation.cancelled || this.stopped) throw new GuestContextLostError();
          const currentGuest = this.guestContexts.get(errandId);
          if (currentGuest?.status === 'lost') throw new GuestContextLostError();
          const guestSlot = currentGuest ?? (await this.createGuestSlot(errandId, conn, creation));
          if (creation.cancelled || this.guestContexts.get(errandId) !== guestSlot) throw new GuestContextLostError();
          let page: Page;
          try {
            page = await guestSlot.tabs.pageForJob(errandId);
          } catch (error) {
            if (creation.cancelled || this.guestContexts.get(errandId) !== guestSlot) throw new GuestContextLostError();
            throw error;
          }
          await this.assertAvailable();
          if (creation.cancelled || this.guestContexts.get(errandId) !== guestSlot || page.isClosed()) {
            throw new GuestContextLostError();
          }
          this.errandPageHooks.onAttach?.(errandId, page, guestSlot.tabs);
          return page;
        } finally {
          if (reservedAssistant) assistantSlot.pendingPageCreations -= 1;
          tokens.delete(creation);
          if (tokens.size === 0 && this.activeGuestCreations.get(errandId) === tokens) {
            this.activeGuestCreations.delete(errandId);
          }
        }
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const slot = this.slots[identityContext];
        const { attached, windows, wasWarmIdle } = await this.acquireSlotConnection(identityContext, true);
        let page: Page;
        try {
          page = await windows.pageForJob(errandId);
          await this.assertAvailable();
          if (!slot.windows || slot.windows !== windows || page.isClosed()) throw new BrowserUnavailableError();
        } catch (error) {
          slot.pendingPageCreations -= 1;
          if (attempt > 0 || !wasWarmIdle || this.stopped || !this.availability.available) throw error;
          const canRecycle = await this.exclusive(async () => {
            if (slot.attached === undefined) {
              await slot.retiring;
              return slot.attached === undefined && this.slotOccupancy(slot) === 0;
            }
            if (slot.attached !== attached || this.slotOccupancy(slot) > 0) return false;
            await this.stopSlotChrome(slot);
            return true;
          });
          if (!canRecycle) throw error;
          continue;
        }
        slot.pendingPageCreations -= 1;
        this.errandPageHooks.onAttach?.(errandId, page, windows);
        return page;
      }
      throw new BrowserUnavailableError();
    });
  }

  async pageForJob(jobId: string, identityContext: BrowserIdentityContext = 'principal'): Promise<Page> {
    return this.pageForErrand(jobId, identityContext);
  }

  async closeJob(jobId: string): Promise<void> {
    const activeCreations = this.activeGuestCreations.get(jobId);
    const pendingCreations: Promise<void>[] = [];
    if (activeCreations) {
      for (const creation of activeCreations) {
        creation.cancelled = true;
        creation.abort.abort();
        if (creation.slotCreation) pendingCreations.push(creation.slotCreation);
      }
    }
    if (pendingCreations.length > 0) {
      await Promise.allSettled(pendingCreations);
    }
    const existingDisposal = this.guestDisposals.get(jobId);
    if (existingDisposal) {
      await existingDisposal;
    }
    // Letting go of the errand view can outlast this Chrome, and the errand may have a new page by then.
    const guest = this.guestContexts.get(jobId);
    const opened = PERSISTENT_PROFILES.map((profile) => ({
      slot: this.slots[profile],
      windows: this.slots[profile].windows,
    }));
    await Promise.resolve()
      .then(() => this.errandPageHooks.onDetach?.(jobId))
      .catch(() => undefined);
    let closedGuest = false;
    const currentGuest = this.guestContexts.get(jobId);
    // Chrome ending meanwhile puts a lost record in the guest's place, and no new guest opens while one is there.
    if (guest && currentGuest && (currentGuest === guest || currentGuest.status === 'lost')) {
      this.guestContexts.delete(jobId);
      await this.trackGuestDisposal(jobId, currentGuest);
      closedGuest = true;
    }
    if (await this.disposeOrphanedGuestContextsForErrand(jobId)) {
      closedGuest = true;
    }
    if (closedGuest) {
      this.scheduleIdleStop(this.slots.assistant);
      return;
    }
    for (const { slot, windows } of opened) {
      if (
        windows &&
        (windows.existingPageForJob(jobId) ||
          windows.jobs().includes(jobId) ||
          windows.allPagesForErrand(jobId).length > 0)
      ) {
        await windows.closeJob(jobId);
        this.scheduleIdleStop(slot);
      }
    }
  }

  /**
   * Closes the job's pages and resolves only once `page` is gone. One that will not close ends its Chrome, which the
   * rest of the host then handles as it would a crash.
   */
  async discardPage(jobId: string, page: Page): Promise<void> {
    if (page.isClosed()) return;
    const browser = page.context().browser();
    await waitBestEffort(this.closeJob(jobId), DISCARD_WAIT_MS);
    if (page.isClosed()) return;
    const attached = PERSISTENT_PROFILES.map((profile) => this.slots[profile].attached).find(
      (connection) => connection?.browser === browser,
    );
    if (!attached) throw new BrowserUnavailableError();
    await this.exclusive(async () => {
      if (!page.isClosed()) await attached.close();
    });
  }

  async withActivity<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new BrowserUnavailableError();
    ++this.activityVersion;
    this.activities++;
    for (const profile of PERSISTENT_PROFILES) this.cancelIdleStop(this.slots[profile]);
    try {
      return await operation();
    } finally {
      this.activities--;
      await this.releaseUnusedPages().catch(() => {
        log.warn('Browser page cleanup will retry', { reason: 'browser_unavailable' });
        for (const profile of PERSISTENT_PROFILES) this.scheduleIdleStop(this.slots[profile]);
      });
    }
  }

  async releaseUnusedPages(): Promise<void> {
    await this.releasePages();
    for (const profile of PERSISTENT_PROFILES) this.scheduleIdleStop(this.slots[profile]);
  }

  private async releasePages(): Promise<void> {
    if (this.activities || this.stopped) return;
    const version = this.activityVersion;
    for (const [errandId, guest] of [...this.guestContexts.entries()]) {
      if (guest.status === 'lost') {
        if (!guest.disposed) {
          await this.trackGuestDisposal(errandId, guest);
          if (this.activities || this.stopped || this.activityVersion !== version) return;
        }
        continue;
      }
      if ((await this.keepJobPage(errandId)) || this.errandPageHooks.hasViewer?.(errandId)) continue;
      if (this.activities || this.stopped || this.activityVersion !== version) return;
      await this.closeJob(errandId);
    }
    for (const errandId of [...this.orphanedGuestContexts.keys()]) {
      await this.disposeOrphanedGuestContextsForErrand(errandId, version);
      if (this.activities || this.stopped || this.activityVersion !== version) return;
    }
    for (const profile of PERSISTENT_PROFILES) {
      const slot = this.slots[profile];
      const windows = slot.windows;
      for (const jobId of windows?.jobs() ?? []) {
        if ((await this.keepJobPage(jobId)) || this.errandPageHooks.hasViewer?.(jobId)) continue;
        if (this.activities || this.stopped || slot.windows !== windows || this.activityVersion !== version) return;
        await windows?.closeJob(jobId);
      }
    }
  }

  private cancelIdleStop(slot: ProfileSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }

  private slotWindowCount(slot: ProfileSlot): number {
    const persistentCount = slot.windows?.size ?? 0;
    if (slot.profile !== 'assistant') return persistentCount;
    return persistentCount + this.liveGuestContextCount();
  }

  private slotOccupancy(slot: ProfileSlot): number {
    return this.slotWindowCount(slot) + slot.pendingPageCreations;
  }

  private scheduleIdleStop(slot: ProfileSlot): void {
    if (this.stopped || this.activities || this.slotOccupancy(slot) || !slot.attached || slot.idleTimer) return;
    const timer = setTimeout(() => {
      void this.exclusive(async () => {
        if (slot.idleTimer !== timer) return;
        slot.idleTimer = undefined;
        if (!this.activities && !this.slotOccupancy(slot)) await this.stopSlotChrome(slot);
      }).catch(() => {
        const failure = { reason: 'browser_unavailable' as const, at: new Date().toISOString() };
        slot.lastFailure = failure;
        this.lastFailure = failure;
        log.warn('Browser cleanup failed', { reason: 'browser_unavailable' });
      });
    }, this.idleGraceMs);
    slot.idleTimer = timer;
    timer.unref();
  }

  onDisconnected(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  private isLiveAttached(connection: ChromeConnection): boolean {
    if (this.stopped || !connection.browser.isConnected()) return false;
    return (
      (this.slots.assistant.attached === connection && !this.slots.assistant.closing) ||
      (this.slots.principal.attached === connection && !this.slots.principal.closing)
    );
  }

  private async closeCompositor(onlyForConnection?: ChromeConnection): Promise<void> {
    if (
      !onlyForConnection ||
      this.compositorConnection === onlyForConnection ||
      this.compositorPendingConnection === onlyForConnection
    ) {
      this.compositorAbort?.abort();
    }
    if (onlyForConnection && this.compositorConnection !== onlyForConnection) return;
    const comp = this.compositor;
    const compContext = this.compositorContext;
    this.compositor = undefined;
    this.compositorContext = undefined;
    this.compositorConnection = undefined;
    if (comp && !comp.isClosed()) await waitBestEffort(comp.close(), GUEST_SHUTDOWN_WAIT_MS);
    if (compContext) await waitBestEffort(compContext.close(), GUEST_SHUTDOWN_WAIT_MS);
  }

  private async createCompositorPage(attached: ChromeConnection): Promise<Page | undefined> {
    const prior = this.guestCreationTails.get(attached) ?? Promise.resolve();
    let releaseOwn!: () => void;
    const ownDone = new Promise<void>((resolve) => {
      releaseOwn = resolve;
    });
    const currentTail = Promise.all([prior, ownDone]).then(() => undefined);
    this.guestCreationTails.set(attached, currentTail);
    this.lastGuestCreationTail = currentTail;

    const abort = new AbortController();
    this.compositorAbort = abort;
    this.compositorPendingConnection = attached;
    const onDisconnect = (): void => abort.abort();
    attached.browser.once('disconnected', onDisconnect);
    // Bound shared compositor creation so a stalled newContext on a live Chrome connection cannot wedge guest setup.
    const createTimeout = setTimeout(() => abort.abort(), 10_000);
    createTimeout.unref?.();

    let context: BrowserContext | undefined;
    let pendingTailWait: Promise<unknown> | undefined;
    /* eslint-disable no-catch-all/no-catch-all -- compositor page unavailability degrades cleanly to caller fail-closed handling */
    try {
      await raceWithAbort(
        prior.catch(() => undefined),
        abort.signal,
      );
      if (!this.isLiveAttached(attached)) return undefined;
      if (this.compositor && !this.compositor.isClosed()) return this.compositor;
      const before = new Set(await listBrowserContextIds(attached, abort.signal));
      let captureState: 'pending' | 'captured' | 'aborted' = 'pending';
      let lateContextToClose: BrowserContext | undefined;
      const newContextPromise = attached.browser.newContext({ viewport: null, acceptDownloads: false });
      const newContextSettled = newContextPromise.then(
        async (lateContext) => {
          if (captureState === 'aborted') {
            await waitBestEffort(lateContext.close(), GUEST_SHUTDOWN_WAIT_MS);
          } else if (captureState === 'pending') {
            lateContextToClose = lateContext;
          }
        },
        () => undefined,
      );
      pendingTailWait = newContextSettled;
      try {
        context = await raceWithAbort(newContextPromise, abort.signal);
        captureState = 'captured';
        lateContextToClose = undefined;
      } catch (error) {
        captureState = 'aborted';
        if (lateContextToClose) {
          context = lateContextToClose;
          lateContextToClose = undefined;
        }
        throw error;
      }
      pendingTailWait = undefined;
      const after = await listBrowserContextIds(attached, abort.signal);
      const created = after.filter((id) => !before.has(id));
      if (created.length !== 1 || !created[0]) {
        throw new Error('Compositor browser context identity is ambiguous');
      }
      const browserContextId = created[0];
      await applyChromeContextPolicy(attached.session, browserContextId, { signal: abort.signal });
      const page = await raceWithAbort(createBackgroundPage(attached, context, browserContextId), abort.signal);
      if (!this.isLiveAttached(attached)) {
        await waitBestEffort(page.close(), GUEST_SHUTDOWN_WAIT_MS);
        await waitBestEffort(context.close(), GUEST_SHUTDOWN_WAIT_MS);
        context = undefined;
        return undefined;
      }
      const previousContext = this.compositorContext;
      const ownedContext = context;
      context = undefined;
      this.compositor = page;
      this.compositorContext = ownedContext;
      this.compositorConnection = attached;
      if (previousContext && previousContext !== ownedContext) {
        void previousContext.close().catch(() => undefined);
      }
      page.once('close', () => {
        if (this.compositor === page) {
          this.compositor = undefined;
          if (this.compositorContext === ownedContext) {
            this.compositorContext = undefined;
            this.compositorConnection = undefined;
          }
          void ownedContext.close().catch(() => undefined);
        }
      });
      return page;
    } catch {
      if (context) await waitBestEffort(context.close(), GUEST_SHUTDOWN_WAIT_MS);
      return undefined;
    } finally {
      clearTimeout(createTimeout);
      attached.browser.off('disconnected', onDisconnect);
      if (this.compositorAbort === abort) {
        this.compositorAbort = undefined;
        this.compositorPendingConnection = undefined;
      }
      if (!pendingTailWait) {
        releaseOwn();
      } else {
        this.holdGuestTailUntilSettled(attached, pendingTailWait, releaseOwn, GUEST_SHUTDOWN_WAIT_MS);
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  /** Lazy isolated `about:blank` page in a dedicated non-errand context for host-side judge JPEG compositing. */
  async compositorPage(profile: PersistentIdentityContext = 'assistant'): Promise<Page | undefined> {
    if (this.compositor && !this.compositor.isClosed()) return this.compositor;
    if (this.compositorPromise) return this.compositorPromise;
    const attached = this.slots[profile].attached ?? this.slots.assistant.attached ?? this.slots.principal.attached;
    if (!attached || !this.isLiveAttached(attached)) return undefined;
    const pending = this.createCompositorPage(attached);
    this.compositorPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.compositorPromise === pending) this.compositorPromise = undefined;
    }
  }

  /** Unlike shutdown(), the next reconcile or connection while Chrome is available restarts the proxy and Chrome. */
  stop(): Promise<void> {
    for (const profile of PERSISTENT_PROFILES) this.slots[profile].startup?.abort();
    return this.exclusive(() => this.stopOwned());
  }

  shutdown(): Promise<void> {
    this.closeAdmission();
    return this.stop();
  }

  closeAdmission(): void {
    this.stopped = true;
    for (const profile of PERSISTENT_PROFILES) {
      this.slots[profile].startup?.abort();
      this.cancelIdleStop(this.slots[profile]);
    }
  }

  private async stopOwned(): Promise<void> {
    try {
      for (const tokens of this.activeGuestCreations.values()) {
        for (const creation of tokens) {
          creation.cancelled = true;
          creation.abort.abort();
        }
      }
      await this.closeCompositor();
      this.retireGuestConnection(this.slots.assistant.attached);
      const pendingCreationTail = this.lastGuestCreationTail;
      this.lastGuestCreationTail = Promise.resolve();
      await waitBestEffort(pendingCreationTail, GUEST_SHUTDOWN_WAIT_MS);
      const guestEntries = [...this.guestContexts.entries()];
      this.guestContexts.clear();
      const disposals: Promise<void>[] = [...this.guestDisposals.values()];
      for (const [errandId, guest] of guestEntries) {
        disposals.push(this.trackGuestDisposal(errandId, guest));
      }
      disposals.push(...this.drainOrphanedGuestContexts());
      await waitBestEffort(Promise.allSettled(disposals), GUEST_SHUTDOWN_WAIT_MS);
      await Promise.allSettled(PERSISTENT_PROFILES.map((profile) => this.stopSlotChrome(this.slots[profile])));
    } finally {
      await this.proxy?.close();
      this.proxy = undefined;
    }
  }

  private async stopSlotChrome(slot: ProfileSlot): Promise<void> {
    const attached = slot.attached;
    const hadAttached = attached !== undefined;
    if (slot.profile === 'assistant') this.retireGuestConnection(attached);
    slot.closing = true;
    ++slot.generation;
    this.cancelIdleStop(slot);
    try {
      try {
        if (attached) await this.closeCompositor(attached);
        if (slot.profile === 'assistant' && attached) {
          const orphanDisposals = this.drainOrphanedGuestContexts(attached);
          if (orphanDisposals.length > 0) {
            await waitBestEffort(Promise.allSettled(orphanDisposals), GUEST_SHUTDOWN_WAIT_MS);
          }
        }
        await attached?.close();
      } finally {
        try {
          await slot.retiring;
        } finally {
          if (this.availability.available) {
            await retireChromeProfile(
              this.pathsForProfile(this.availability, slot.profile),
              this.availability.chromePath,
            );
          }
        }
      }
    } finally {
      if (slot.profile === 'assistant' && attached) {
        this.pruneOrphanedGuestContexts(attached);
      }
      slot.attached = undefined;
      slot.windows = undefined;
      slot.closing = false;
      if (hadAttached) {
        for (const listener of [...this.disconnectListeners]) listener();
      }
    }
  }

  private profileState(slot: ProfileSlot): ChromeProfileRuntimeState {
    if (slot.attached) {
      return {
        state: 'running',
        pid: slot.attached.child.pid,
        version: slot.attached.browser.version(),
        debuggerPort: slot.attached.debuggerPort,
      };
    }
    return { state: slot.starting ? 'starting' : slot.lastFailure ? 'unavailable' : 'stopped' };
  }

  state(): {
    configured: boolean;
    available: boolean;
    ready: boolean;
    reason?: string;
    proxy: { state: 'listening'; port: number } | { state: 'stopped' };
    chrome: ChromeProfileRuntimeState;
    profiles: Record<PersistentIdentityContext, ChromeProfileRuntimeState>;
    windows: number;
    lastFailure: { reason: 'browser_unavailable'; at: string } | null;
  } {
    const principal = this.profileState(this.slots.principal);
    const assistant = this.profileState(this.slots.assistant);
    const chrome: ChromeProfileRuntimeState =
      principal.state === 'running'
        ? principal
        : assistant.state === 'running'
          ? assistant
          : principal.state === 'starting' || assistant.state === 'starting'
            ? { state: 'starting' }
            : this.lastFailure
              ? { state: 'unavailable' }
              : { state: 'stopped' };

    return {
      configured: browserConfigured(this.root),
      available: this.availability.available,
      ready: this.admissionReady() && this.availability.available && this.proxy !== undefined && !this.stopped,
      ...(this.availability.available ? {} : { reason: browserUnavailableMessage(this.availability.reason) }),
      proxy: this.proxy ? { state: 'listening', port: this.proxy.port } : { state: 'stopped' },
      chrome,
      profiles: { principal, assistant },
      windows:
        (this.slots.principal.windows?.size ?? 0) +
        (this.slots.assistant.windows?.size ?? 0) +
        this.liveGuestContextCount(),
      lastFailure: this.lastFailure,
    };
  }
}
