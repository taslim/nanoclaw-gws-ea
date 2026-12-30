import type { Page } from 'playwright-core';
import { getDomain } from 'tldts';

import { captureBrowserDiagnosticRefusal } from './diagnostics.js';
import { documentGate, type CapturedHold, type DocumentDecision, type PausedDocument } from './document-gate.js';
import type { BrowserIdentityContext } from './errands.js';
import { SiteLeaseStore } from './leases.js';
import { ensurePageTargets, pageTargetId, pageTargetsReady } from './page-targets.js';
import {
  allowedSitesOf,
  createPlacedHold,
  headerTexts,
  holdRefusesDocument,
  holdRefusesRequest,
  isAllowedSite,
  readTexts,
  type PlacedHold,
  type SubmissionHoldGuard,
  type SubmissionSite,
} from './submission-hold.js';
import { SocketHold } from './socket-hold.js';

/** The registrable domain an address belongs to, or undefined for anything other than HTTP(S). */
export function registrableSite(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  return getDomain(url.hostname, { allowPrivateDomains: true }) ?? undefined;
}

export interface LeanNavigationPolicy {
  readonly readOnly?: boolean;
  readonly stripReferrer?: boolean;
  readonly hold?: CapturedHold;
  readonly scriptHold?: CapturedHold;
  readonly leasedSite?: string;
  /** `deny` means the document may not leave the operation's site. */
  readonly beforeNavigate?: (url: URL, document: PausedDocument) => Promise<'allow' | 'site_busy' | 'deny'>;
}

export interface ErrandLeaseContext {
  readonly errandId: string;
  readonly identityContext: BrowserIdentityContext;
  readonly leases: SiteLeaseStore;
}

export interface LeanNavigationGuard extends SubmissionHoldGuard {
  hasSubmissionHold(): boolean;
  setTakeoverActive(active: boolean): void;
  setLeaseContext(context: ErrandLeaseContext): void;
  runWithPolicy<T>(policy: LeanNavigationPolicy, operation: () => Promise<T>): Promise<T>;
  dispose(): void;
}

const leanGuards = new WeakMap<Page, Promise<LeanNavigationGuard>>();
const resolvedLeanGuards = new WeakMap<Page, LeanNavigationGuard>();

async function installLeanNavigationGuard(page: Page, windowId?: number): Promise<LeanNavigationGuard> {
  const browser = page.context().browser();
  if (!browser) throw new Error('Browser connection unavailable for navigation guard');
  const gate = await documentGate(browser);
  await ensurePageTargets(page);
  const targetId = pageTargetId(page);
  if (!targetId) throw new Error('Page target id unavailable for navigation guard');

  const stack: LeanNavigationPolicy[] = [];
  const submissionHolds = new Map<string, PlacedHold | undefined>();
  const sockets = new SocketHold(page);
  let leaseContext: ErrandLeaseContext | undefined;
  let admittedSite: string | undefined;
  let takeoverActive = false;
  let disposed = false;

  const capturePlacedHolds = (
    recordRefusedDocument: (document: PausedDocument, rule?: string) => void,
  ):
    | {
        readonly hold: CapturedHold;
        readonly refusesDocument: (document: PausedDocument) => boolean;
      }
    | undefined => {
    if (submissionHolds.size === 0) return undefined;
    const holds = [...submissionHolds.values()];
    return {
      refusesDocument(document: PausedDocument): boolean {
        const site = registrableSite(document.url);
        let cachedRead: readonly string[] | undefined;
        const read = (): readonly string[] => {
          cachedRead ??= readTexts([document.url, document.body ?? '', ...headerTexts(document.headers)]);
          return cachedRead;
        };
        for (const placed of holds) {
          if (holdRefusesDocument(placed, document, site, read)) {
            if (placed) {
              // On an allowed site it was refused for carrying the value in its address or headers.
              recordRefusedDocument(document, isAllowedSite(placed.onSite, site) ? undefined : 'origin_mismatch');
              placed.onSite.departed?.();
            }
            return true;
          }
        }
        return false;
      },
      hold(request) {
        const site = registrableSite(request.url);
        const read = (): readonly string[] =>
          readTexts([request.url, request.body ?? '', ...headerTexts(request.headers)]);
        for (const placed of holds) {
          if (holdRefusesRequest(placed, request, site, read)) {
            return () => undefined;
          }
        }
        return undefined;
      },
    };
  };

  const unregister = gate.register(
    targetId,
    {
      capture() {
        const snapshot = [...stack];
        const top = snapshot.at(-1);
        const recordRefusal = captureBrowserDiagnosticRefusal(page);
        const recordRefusedDocument = (document: PausedDocument, rule?: string): void =>
          recordRefusal('document', { url: document.url, method: document.method, resource: 'document' }, rule);
        const placed = capturePlacedHolds(recordRefusedDocument);
        const hold = placed?.hold ?? [...snapshot].reverse().find((entry) => entry.hold !== undefined)?.hold;
        const scriptHold =
          placed?.hold ?? [...snapshot].reverse().find((entry) => entry.scriptHold !== undefined)?.scriptHold;
        const stripReferrer = snapshot.some((entry) => entry.stripReferrer === true);
        const capturedPageUrl = page.url();
        const capturedLeaseContext = leaseContext;
        const capturedAdmittedSite = admittedSite;
        const capturedTakeoverActive = takeoverActive;
        return {
          ...(hold ? { hold, blockPopups: true } : {}),
          ...(scriptHold ? { scriptHold } : {}),
          ...(stripReferrer ? { stripReferrer: true } : {}),
          async decide(document: PausedDocument): Promise<DocumentDecision> {
            if (!URL.canParse(document.url)) return { allow: false };
            if (placed?.refusesDocument(document)) return { allow: false };
            const parsed = new URL(document.url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'about:') {
              return { allow: false };
            }
            if (!top) {
              if (capturedTakeoverActive) {
                if (
                  document.topLevel &&
                  document.popup !== true &&
                  (parsed.protocol === 'http:' || parsed.protocol === 'https:')
                ) {
                  admittedSite = registrableSite(document.url) ?? admittedSite;
                }
                return { allow: true };
              }
              if (document.method.toUpperCase() !== 'GET') return { allow: false };
              if (capturedLeaseContext?.identityContext === 'guest') return { allow: true };
              const isTopOrPopup = document.topLevel || document.popup === true;
              const site = registrableSite(isTopOrPopup ? document.url : capturedPageUrl);
              if (site === undefined || !capturedLeaseContext || site !== capturedAdmittedSite) {
                return { allow: false };
              }
              const owned = await capturedLeaseContext.leases.owned(
                capturedLeaseContext.errandId,
                site,
                capturedLeaseContext.identityContext,
              );
              return owned ? { allow: true } : { allow: false };
            }
            if (top.readOnly && document.method.toUpperCase() !== 'GET' && document.method.toUpperCase() !== 'HEAD') {
              return { allow: false };
            }
            if (top.beforeNavigate && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
              const verdict = await top.beforeNavigate(parsed, document);
              if (verdict === 'deny') recordRefusedDocument(document, 'origin_mismatch');
              if (verdict !== 'allow') return { allow: false };
            }
            if (
              document.topLevel &&
              document.popup !== true &&
              (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            ) {
              admittedSite = registrableSite(document.url) ?? admittedSite;
            }
            return { allow: true };
          },
          refuse() {
            // Structural refusal is already enforced by Fetch.failRequest in document-gate.
          },
        };
      },
    },
    windowId === undefined ? undefined : { windowId },
  );

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    resolvedLeanGuards.delete(page);
    leanGuards.delete(page);
  };
  page.once('close', dispose);

  const guard: LeanNavigationGuard = {
    async holdSubmissions(authority: string, onSite?: SubmissionSite): Promise<void> {
      submissionHolds.set(authority, onSite ? createPlacedHold(onSite) : undefined);
      if (!onSite) return;
      try {
        await sockets.place(authority, onSite.socketSites ?? allowedSitesOf(onSite));
      } catch (error) {
        submissionHolds.delete(authority);
        throw error;
      }
    },
    allowSubmissions(authority: string): void {
      submissionHolds.delete(authority);
      sockets.release(authority);
    },
    hasSubmissionHold(): boolean {
      return submissionHolds.size > 0 || stack.some((entry) => entry.hold !== undefined);
    },
    setTakeoverActive(active: boolean): void {
      takeoverActive = active;
    },
    setLeaseContext(context: ErrandLeaseContext): void {
      leaseContext = context;
    },
    async runWithPolicy<T>(policy: LeanNavigationPolicy, operation: () => Promise<T>): Promise<T> {
      if (policy.leasedSite !== undefined) admittedSite = policy.leasedSite;
      stack.push(policy);
      try {
        if (!(await pageTargetsReady(page))) throw new ErrandFramesUnreadyError();
        return await operation();
      } finally {
        const index = stack.lastIndexOf(policy);
        if (index !== -1) stack.splice(index, 1);
      }
    },
    dispose,
  };
  resolvedLeanGuards.set(page, guard);
  return guard;
}

/** Installs or reuses the structural-only navigation guard on an errand page (no semantic intent regexes). */
export function ensureLeanNavigationGuard(page: Page, windowId?: number): Promise<LeanNavigationGuard> {
  let guard = leanGuards.get(page);
  if (!guard) {
    guard = installLeanNavigationGuard(page, windowId).catch((error: unknown) => {
      leanGuards.delete(page);
      throw error;
    });
    leanGuards.set(page, guard);
  }
  return guard;
}

export function hasLeanSubmissionHoldSync(page: Page): boolean {
  const resolved = resolvedLeanGuards.get(page);
  if (resolved) return resolved.hasSubmissionHold();
  return leanGuards.has(page);
}

export async function hasLeanSubmissionHold(page: Page): Promise<boolean> {
  const resolved = resolvedLeanGuards.get(page);
  if (resolved) return resolved.hasSubmissionHold();
  const existing = leanGuards.get(page);
  if (!existing) return false;
  return (await existing).hasSubmissionHold();
}

/** Lets principal live takeover navigate freely while preserving idle-document refusal when control returns. */
export async function setPageTakeoverNavigation(page: Page, active: boolean): Promise<void> {
  if (page.isClosed()) return;
  const existing = leanGuards.get(page);
  if (!existing) return;
  (await existing).setTakeoverActive(active);
}

export class ErrandSiteBusyError extends Error {
  readonly reason = 'site_busy';
  constructor() {
    super('site_busy');
  }
}

export class ErrandFramesUnreadyError extends Error {
  readonly reason = 'blocked_address';
  readonly cause = 'frames_unready';
  constructor() {
    super('frames_unready');
  }
}

/**
 * Wraps an errand page operation with structural URL/scheme checks and profile-scoped site leases
 * (exempting ephemeral guest contexts from persistent site serialization).
 */
export async function withErrandNavigationGuard<T>(
  input: {
    readonly errandId: string;
    readonly identityContext: BrowserIdentityContext;
    readonly leases: SiteLeaseStore;
    readonly windowId?: number;
    readonly onWakeWaiters?: (waiterIds: readonly string[]) => Promise<void>;
  },
  page: Page,
  operation: () => Promise<T>,
): Promise<T> {
  const guard = await ensureLeanNavigationGuard(page, input.windowId);
  guard.setLeaseContext({
    errandId: input.errandId,
    identityContext: input.identityContext,
    leases: input.leases,
  });
  let leasedSite: string | undefined;
  const currentSite = registrableSite(page.url());
  if (input.identityContext !== 'guest' && currentSite) {
    const lease = await input.leases.acquire(input.errandId, page.url(), input.identityContext);
    if (lease.waitingJobs.length > 0 && input.onWakeWaiters) {
      await input.onWakeWaiters(lease.waitingJobs);
    }
    if (!lease.acquired) throw new ErrandSiteBusyError();
    leasedSite = currentSite;
  }
  return guard.runWithPolicy(
    {
      ...(leasedSite ? { leasedSite } : {}),
      async beforeNavigate(url, document) {
        if ((!document.topLevel && !document.popup) || input.identityContext === 'guest' || !registrableSite(url.href))
          return 'allow';
        const lease = await input.leases.acquire(input.errandId, url.href, input.identityContext);
        if (lease.waitingJobs.length > 0 && input.onWakeWaiters) {
          await input.onWakeWaiters(lease.waitingJobs);
        }
        return lease.acquired ? 'allow' : 'site_busy';
      },
    },
    operation,
  );
}
