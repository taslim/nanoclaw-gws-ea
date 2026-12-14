import type { Page } from 'playwright-core';
import { getDomain } from 'tldts';

import { documentGate, type CapturedHold, type DocumentDecision, type PausedDocument } from './document-gate.js';
import type { BrowserIdentityContext } from './errands.js';
import { SiteLeaseStore } from './leases.js';
import { pageTargetId } from './page-targets.js';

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
  readonly beforeNavigate?: (url: URL, document: PausedDocument) => Promise<'allow' | 'site_busy' | 'deny'>;
}

export interface ErrandLeaseContext {
  readonly errandId: string;
  readonly identityContext: BrowserIdentityContext;
  readonly leases: SiteLeaseStore;
}

export interface LeanNavigationGuard {
  hasSubmissionHold(): boolean;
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
  const targetId = pageTargetId(page);
  if (!targetId) throw new Error('Page target id unavailable for navigation guard');

  const stack: LeanNavigationPolicy[] = [];
  let leaseContext: ErrandLeaseContext | undefined;
  let disposed = false;

  const unregister = gate.register(
    targetId,
    {
      capture() {
        const snapshot = [...stack];
        const top = snapshot.at(-1);
        const hold = [...snapshot].reverse().find((entry) => entry.hold !== undefined)?.hold;
        const scriptHold = [...snapshot].reverse().find((entry) => entry.scriptHold !== undefined)?.scriptHold;
        const stripReferrer = snapshot.some((entry) => entry.stripReferrer === true);
        const capturedPageUrl = page.url();
        const capturedLeaseContext = leaseContext;
        return {
          ...(hold ? { hold, blockPopups: true } : {}),
          ...(scriptHold ? { scriptHold } : {}),
          ...(stripReferrer ? { stripReferrer: true } : {}),
          async decide(document: PausedDocument): Promise<DocumentDecision> {
            if (!URL.canParse(document.url)) return { allow: false };
            const parsed = new URL(document.url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'about:') {
              return { allow: false };
            }
            if (!top) {
              if (document.method.toUpperCase() !== 'GET') return { allow: false };
              if (capturedLeaseContext?.identityContext === 'guest') return { allow: true };
              const isTopOrPopup = document.topLevel || document.popup === true;
              const site = registrableSite(isTopOrPopup ? document.url : capturedPageUrl);
              if (site === undefined || !capturedLeaseContext) return { allow: false };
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
              if (verdict !== 'allow') return { allow: false };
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
    hasSubmissionHold(): boolean {
      return stack.some((entry) => entry.hold !== undefined);
    },
    setLeaseContext(context: ErrandLeaseContext): void {
      leaseContext = context;
    },
    async runWithPolicy<T>(policy: LeanNavigationPolicy, operation: () => Promise<T>): Promise<T> {
      stack.push(policy);
      try {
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

export class ErrandSiteBusyError extends Error {
  readonly reason = 'site_busy';
  constructor() {
    super('site_busy');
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
    readonly readOnly?: boolean;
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
  if (input.identityContext !== 'guest' && /^https?:/u.test(page.url())) {
    const lease = await input.leases.acquire(input.errandId, page.url(), input.identityContext);
    if (lease.waitingJobs.length > 0 && input.onWakeWaiters) {
      await input.onWakeWaiters(lease.waitingJobs);
    }
    if (!lease.acquired) throw new ErrandSiteBusyError();
    leasedSite = registrableSite(page.url());
  }
  return guard.runWithPolicy(
    {
      ...(input.readOnly ? { readOnly: true } : {}),
      ...(leasedSite ? { leasedSite } : {}),
      async beforeNavigate(url, document) {
        if ((!document.topLevel && !document.popup) || input.identityContext === 'guest') return 'allow';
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
