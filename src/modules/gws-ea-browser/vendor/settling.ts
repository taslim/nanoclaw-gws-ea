/**
 * Bounded post-action settling adapted from two Apache-2.0 OSS helpers:
 *  - Microsoft Playwright MCP (`waitForCompletion`: 500ms settle, 10s document load cap, 5s XHR/fetch cap)
 *  - Chrome DevTools MCP `WaitForHelper.ts` (`waitForStableDom`: 100ms MutationObserver quiet, 3s cap)
 *
 * See `./NOTICE` for full third-party attribution and license terms.
 */
import type { Frame, Page, Request } from 'playwright-core';

export const DEFAULT_SETTLE_DELAY_MS = 500;
export const DEFAULT_LOAD_CAP_MS = 10_000;
export const DEFAULT_REQUEST_CAP_MS = 5_000;
export const DEFAULT_DOM_QUIET_MS = 100;
export const DEFAULT_DOM_STABLE_CAP_MS = 3_000;

export interface WaitForCompletionOptions {
  readonly settleMs?: number;
  readonly loadCapMs?: number;
  readonly requestCapMs?: number;
  readonly signal?: AbortSignal;
}

export interface WaitForStableDomOptions {
  readonly quietMs?: number;
  readonly capMs?: number;
  readonly signal?: AbortSignal;
}

export interface SettleOutcome {
  readonly navigated: boolean;
  readonly pendingRequestsTimedOut: boolean;
  readonly domSettled: boolean;
  readonly elapsedMs: number;
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => finish(() => resolve(undefined));
    const timer = setTimeout(() => finish(() => resolve(undefined)), ms);
    timer.unref?.();
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function isTrackedNetworkRequest(request: Request): boolean {
  const type = request.resourceType();
  return type === 'document' || type === 'xhr' || type === 'fetch';
}

/**
 * Adapted from Playwright MCP's `waitForCompletion`: runs `action`, tracks document/XHR/fetch
 * requests triggered during the action, waits for navigation load (capped at `loadCapMs`),
 * waits for tracked requests to finish (capped at `requestCapMs`), and waits a bounded
 * post-completion settle window (`settleMs`).
 */
export async function waitForCompletion<T>(
  page: Page,
  action: () => Promise<T>,
  options: WaitForCompletionOptions = {},
): Promise<{ readonly value: T; readonly navigated: boolean; readonly pendingRequestsTimedOut: boolean }> {
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_DELAY_MS;
  const loadCapMs = options.loadCapMs ?? DEFAULT_LOAD_CAP_MS;
  const requestCapMs = options.requestCapMs ?? DEFAULT_REQUEST_CAP_MS;

  const inflight = new Set<Request>();
  let sentByReplacedDocument: readonly Request[] = [];
  let navigated = false;
  let navigationWait: Promise<void> | undefined;
  let allDoneResolve: (() => void) | undefined;

  const checkDrained = (): void => {
    if (inflight.size === 0 && allDoneResolve) {
      const done = allDoneResolve;
      allDoneResolve = undefined;
      done();
    }
  };

  const onRequest = (req: Request): void => {
    if (!isTrackedNetworkRequest(req)) return;
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) sentByReplacedDocument = [...inflight];
    inflight.add(req);
  };
  const onRequestDone = (req: Request): void => {
    if (inflight.delete(req)) checkDrained();
  };
  // Chrome may never report how a replaced document's requests ended. A same-document navigation does not come here, and
  // its requests are still waited for.
  const onNewDocument = (): void => {
    for (const req of sentByReplacedDocument) inflight.delete(req);
    checkDrained();
  };
  const onFrameNavigated = (frame: Frame): void => {
    if (frame !== page.mainFrame()) return;
    navigated = true;
    if (!navigationWait && typeof page.waitForLoadState === 'function') {
      navigationWait = page.waitForLoadState('load', { timeout: loadCapMs }).catch(() => undefined);
    }
  };

  const hasEvents = typeof page.on === 'function' && typeof page.off === 'function';
  if (hasEvents) {
    page.on('request', onRequest);
    page.on('requestfinished', onRequestDone);
    page.on('requestfailed', onRequestDone);
    page.on('framenavigated', onFrameNavigated);
    page.on('domcontentloaded', onNewDocument);
  }

  let value: T;
  let pendingRequestsTimedOut = false;
  try {
    value = await action();
    if (options.signal?.aborted || page.isClosed()) {
      return { value, navigated, pendingRequestsTimedOut: false };
    }

    if (navigationWait) {
      await raceWithTimeout(navigationWait, loadCapMs, options.signal);
    }

    if (inflight.size > 0 && !options.signal?.aborted && !page.isClosed()) {
      let drained = false;
      const drainPromise = new Promise<void>((resolve) => {
        allDoneResolve = () => {
          drained = true;
          resolve();
        };
        checkDrained();
      });
      await raceWithTimeout(drainPromise, requestCapMs, options.signal);
      pendingRequestsTimedOut = !drained && inflight.size > 0;
    }

    if (!options.signal?.aborted && !page.isClosed() && (navigated || pendingRequestsTimedOut || settleMs > 0)) {
      await abortableDelay(settleMs, options.signal);
    }
    return { value, navigated, pendingRequestsTimedOut };
  } finally {
    if (hasEvents) {
      page.off('request', onRequest);
      page.off('requestfinished', onRequestDone);
      page.off('requestfailed', onRequestDone);
      page.off('framenavigated', onFrameNavigated);
      page.off('domcontentloaded', onNewDocument);
    }
  }
}

/**
 * Adapted from Chrome DevTools MCP's `WaitForHelper.ts` (`waitForStableDom`): observes DOM
 * mutations in the page via `MutationObserver` and resolves once mutations stay quiet for
 * `quietMs` (default 100ms) or the hard ceiling `capMs` (default 3s) elapses.
 */
export async function waitForStableDom(page: Page, options: WaitForStableDomOptions = {}): Promise<boolean> {
  if (options.signal?.aborted || page.isClosed()) return false;
  if (typeof page.evaluate !== 'function') return true;
  const quietMs = Math.max(10, options.quietMs ?? DEFAULT_DOM_QUIET_MS);
  const capMs = Math.max(quietMs, options.capMs ?? DEFAULT_DOM_STABLE_CAP_MS);

  const script = `new Promise((resolve) => {
    const quietMs = ${JSON.stringify(quietMs)};
    const capMs = ${JSON.stringify(capMs)};
    const root = document.body || document.documentElement;
    if (!root || typeof MutationObserver !== 'function') {
      resolve(true);
      return;
    }
    let finished = false;
    let quietTimer = null;
    const capTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      observer.disconnect();
      resolve(false);
    }, capMs);
    const armQuiet = () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        if (finished) return;
        finished = true;
        clearTimeout(capTimer);
        observer.disconnect();
        resolve(true);
      }, quietMs);
    };
    const observer = new MutationObserver(() => {
      armQuiet();
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    armQuiet();
  })`;

  /* eslint-disable no-catch-all/no-catch-all -- navigation mid-observer resolves cleanly without aborting action */
  try {
    const evalPromise = (page.evaluate(script) as Promise<boolean>).then(
      (settled) => Boolean(settled),
      () => false,
    );
    const raced = await raceWithTimeout(evalPromise, capMs + 250, options.signal);
    return raced === true;
  } catch {
    return false;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Combined bounded settle after a mutating action: `waitForCompletion` followed by `waitForStableDom`. */
export async function settleAfterAction<T>(
  page: Page,
  action: () => Promise<T>,
  options: WaitForCompletionOptions & WaitForStableDomOptions = {},
): Promise<{ readonly value: T; readonly settle: SettleOutcome }> {
  const startedAt = Date.now();
  const completed = await waitForCompletion(page, action, options);
  const domSettled =
    !options.signal?.aborted && !page.isClosed()
      ? await waitForStableDom(page, {
          quietMs: options.quietMs,
          capMs: options.capMs,
          signal: options.signal,
        })
      : false;
  return {
    value: completed.value,
    settle: {
      navigated: completed.navigated,
      pendingRequestsTimedOut: completed.pendingRequestsTimedOut,
      domSettled,
      elapsedMs: Date.now() - startedAt,
    },
  };
}
