import type { Browser, Page } from 'playwright-core';

import { blocksManagedLogins } from './management-url-policy.js';
import {
  ensurePageTargets,
  pageTargetFrameHosts,
  pageTargetId,
  PROTOCOL_READ_TIMEOUT_MS,
  withinTime,
} from './page-targets.js';

/** A paused document request as the gate hands it to its page. */
export interface PausedDocument {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** What a POST document sends: empty for none, undefined when Chrome did not hand the body over whole. */
  readonly body?: string;
  /**
   * The document is the guarded page's own top-level document. A frame's document, or a window's the page
   * opened, is not: its page decides it, by that page's site.
   */
  topLevel: boolean;
  /** True when the document is the main document of a popup page attributed to this guard. */
  readonly popup?: boolean;
}
/** A page's answer for one of its documents; `headers` replaces the request's headers when given. */
export type DocumentDecision = { allow: true; headers?: Array<{ name: string; value: string }> } | { allow: false };
/** A request as a credential hold judges it. */
export interface HeldRequest {
  readonly method: string;
  readonly url: string;
  /** What the request sends: empty for none, undefined when Chrome did not hand the body over whole. */
  readonly body?: string;
  /** Request headers as Chrome paused the request. */
  readonly headers?: Readonly<Record<string, string>>;
}
// Decide once. Only the owning page reports a refusal, after placement.
export type CapturedHold = (request: HeldRequest) => ((resource: string) => void) | undefined;
/** A page's policy as it stood when one request paused. */
export interface CapturedPolicy {
  /** Optional submission hold: returns a refusal callback when refusing a request during a credential or payment hold. */
  readonly hold?: CapturedHold;
  readonly blockPopups?: boolean;
  /** An ordinary action or security check covers script requests in every frame, including new targets. */
  readonly scriptHold?: CapturedHold;
  readonly stripReferrer?: boolean;
  decide(document: PausedDocument): Promise<DocumentDecision>;
  /** The gate refused this request because it could not tell whether the document was the page's. */
  refuse(): void;
}
/** A guarded job page decides its own documents, and those of every window it opens. */
export interface GuardedPage {
  /** Runs synchronously when a request pauses, so later scope changes cannot reach its decision. */
  capture(): CapturedPolicy;
}
export interface GuardedPageRegistrationOptions {
  readonly windowId?: number;
}
export interface DocumentGate {
  /** `targetId` is the page target id, which is also its main frame's id. Returns the unregistration. */
  register(targetId: string, page: GuardedPage, options?: GuardedPageRegistrationOptions): () => void;
}

interface TargetFacts {
  targetId: string;
  type: string;
  subtype?: string;
  openerId?: string;
  openerFrameId?: string;
  parentFrameId?: string;
}

/** A guard's own decision, its site lease included, is bounded too: no document waits forever. */
const DECISION_TIMEOUT_MS = 30_000;
/** Chrome can report a new target before Playwright surfaces its frames; placement re-reads for this long. */
const PLACEMENT_WAIT_MS = 1_000;
const PLACEMENT_INTERVAL_MS = 50;

interface PlacedOwner {
  readonly page: GuardedPage;
  readonly isPopup: boolean;
  readonly windowAttributed?: number;
}

interface PauseSnapshot {
  readonly hadGuards: boolean;
  readonly captured: ReadonlyMap<GuardedPage, CapturedPolicy>;
}

/** A placed document: its guarded page, no guard at all, or a refusal blaming the pages left uncertain. */
type Owner = PlacedOwner | 'unguarded' | { refuse: GuardedPage[] };
const gates = new WeakMap<Browser, Promise<DocumentGate>>();

/**
 * One browser-level Fetch session per Chrome connection excludes private saved-login mounts from
 * every request in every target. Each remaining document goes to the guard of the page it belongs to,
 * including cross-site frames and windows; a window decides under its opener's guard. A page without
 * a guard, opened by no guarded page, has its remaining documents continued; a document the gate
 * cannot place with certainty is refused.
 */
export function documentGate(browser: Browser): Promise<DocumentGate> {
  let gate = gates.get(browser);
  if (!gate) {
    const opening = openDocumentGate(browser);
    gate = opening;
    gates.set(browser, opening);
    browser.once('disconnected', () => {
      if (gates.get(browser) === opening) gates.delete(browser);
    });
    void opening.catch(() => {
      if (gates.get(browser) === opening) gates.delete(browser);
    });
  }
  return gate;
}

/** A paused request's body as Chrome handed it over, or undefined when part of it was left out. */
function extractHeldRequestBody(request: {
  postData?: string;
  hasPostData?: boolean;
  postDataEntries?: Array<{ bytes?: string }>;
}): string | undefined {
  if (request.postData !== undefined) return request.postData;
  const entries = request.postDataEntries ?? [];
  if (entries.length && entries.every((entry) => entry.bytes !== undefined))
    return entries.map((entry) => Buffer.from(entry.bytes ?? '', 'base64').toString('utf8')).join('');
  return request.hasPostData ? undefined : '';
}

/**
 * The request's headers with an empty Referer. Chrome keeps a request's referrer apart from its
 * headers and restores the Referer when an override merely leaves it out; only an empty one clears it.
 */
function withoutReferrer(headers: Record<string, string>): Array<{ name: string; value: string }> {
  return [
    ...Object.entries(headers)
      .filter(([name]) => !/^(?:referer|referrer)$/iu.test(name))
      .map(([name, value]) => ({ name, value: String(value) })),
    { name: 'Referer', value: '' },
  ];
}

function serviceWorkerScript(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(([name, value]) => name.toLowerCase() === 'service-worker' && value === 'script');
}

async function openDocumentGate(browser: Browser): Promise<DocumentGate> {
  const session = await browser.newBrowserCDPSession();
  const pages = new Map<string, GuardedPage>();
  const windowOwners = new Map<number, Set<GuardedPage>>();
  // Frames already traced to their guarded page. Pruned to what some page still hosts after each full read.
  const frames = new Map<string, PlacedOwner>();
  const guarded = (): GuardedPage[] => [...new Set(pages.values())];
  const isValidCachedOwner = (entry: PlacedOwner): boolean => {
    if (entry.windowAttributed === undefined) return true;
    const owners = windowOwners.get(entry.windowAttributed);
    return owners !== undefined && owners.size === 1 && owners.has(entry.page);
  };
  const cachedFrameOwner = (frameId: string): PlacedOwner | undefined => {
    const entry = frames.get(frameId);
    if (!entry) return undefined;
    if (!isValidCachedOwner(entry)) {
      frames.delete(frameId);
      return undefined;
    }
    return entry;
  };
  const invalidateWindowFrames = (windowId: number): void => {
    for (const [frameId, entry] of frames) {
      if (entry.windowAttributed === windowId) frames.delete(frameId);
    }
  };
  const targetInfo = async (targetId: string): Promise<TargetFacts> =>
    (await withinTime(session.send('Target.getTargetInfo', { targetId }), PROTOCOL_READ_TIMEOUT_MS)).targetInfo;
  const windowForTarget = async (targetId: string): Promise<number | undefined> => {
    try {
      const response = await withinTime(
        session.send('Browser.getWindowForTarget', { targetId }),
        PROTOCOL_READ_TIMEOUT_MS,
      );
      return typeof response.windowId === 'number' ? response.windowId : undefined;
      // eslint-disable-next-line no-catch-all/no-catch-all -- Unavailable window lookup fails closed when guarded pages exist.
    } catch {
      return undefined;
    }
  };

  const ownerOfTarget = async (
    info: TargetFacts,
    visited: Set<string>,
    search: boolean,
    pauseSnapshot?: PauseSnapshot,
  ): Promise<Owner> => {
    if (info.type === 'page') {
      // A prerendered page is refused, so its activation falls back to a navigation the gate decides.
      if (info.subtype === 'prerender') return { refuse: [] };
      const opener = info.openerFrameId ?? info.openerId;
      if (opener) {
        const base = await ownerOf(opener, visited, search, pauseSnapshot);
        if (typeof base !== 'string' && 'page' in base) {
          return {
            page: base.page,
            isPopup: true,
            ...(base.windowAttributed !== undefined ? { windowAttributed: base.windowAttributed } : {}),
          };
        }
        return base;
      }
      if (pages.size === 0 && !pauseSnapshot?.hadGuards) return 'unguarded';
      // Same-window rel="noopener" popups inherit their window's sole guarded errand; ambiguous or foreign targets fail closed.
      const windowId = await windowForTarget(info.targetId);
      if (windowId !== undefined) {
        const owners = windowOwners.get(windowId);
        if (owners && owners.size === 1) {
          const sole = owners.values().next().value;
          if (sole && (!pauseSnapshot || pauseSnapshot.captured.has(sole))) {
            return { page: sole, isPopup: true, windowAttributed: windowId };
          }
        }
      }
      return { refuse: guarded() };
    }
    if (info.type === 'iframe' && info.parentFrameId) {
      const base = await ownerOf(info.parentFrameId, visited, search, pauseSnapshot);
      if (typeof base !== 'string' && 'page' in base) {
        return {
          page: base.page,
          isPopup: false,
          ...(base.windowAttributed !== undefined ? { windowAttributed: base.windowAttributed } : {}),
        };
      }
      return base;
    }
    // A worker, or any other target, is no page's frame.
    return { refuse: info.type === 'iframe' ? guarded() : [] };
  };

  const ownerOf = async (
    frameId: string,
    visited = new Set<string>(),
    search = true,
    pauseSnapshot?: PauseSnapshot,
  ): Promise<Owner> => {
    const direct = pages.get(frameId);
    if (direct) return { page: direct, isPopup: false };
    const cached = cachedFrameOwner(frameId);
    if (cached) return cached;
    if (visited.has(frameId)) return { refuse: [] };
    visited.add(frameId);
    let info: TargetFacts | undefined;
    try {
      info = await targetInfo(frameId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- Any other lookup failure leaves the owner uncertain, which refuses.
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('No target with given id found')))
        // No answer about this frame: none of the guarded pages can be ruled out.
        return { refuse: guarded() };
      if (!search) return { refuse: [] };
    }
    const owner = info
      ? await ownerOfTarget(info, visited, search, pauseSnapshot)
      : await hostOf(frameId, visited, pauseSnapshot);
    // A frame id names one frame for its lifetime, so a frame placed on a guarded page stays placed unless window ownership changes.
    if (typeof owner !== 'string' && 'page' in owner && isValidCachedOwner(owner)) frames.set(frameId, owner);
    return owner;
  };

  // A same-process child frame is no target. Every open page's frame trees are read, guarded or not,
  // so the frame is placed with the target that hosts it; it is never taken as unguarded by absence.
  const hostOf = async (frameId: string, visited: Set<string>, pauseSnapshot?: PauseSnapshot): Promise<Owner> => {
    const started = Date.now();
    for (;;) {
      const open = browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((page) => !page.isClosed());
      // Each page's read is bounded as a whole: covering its frames, then reading their trees.
      const reads = await Promise.all(
        open.map((page) =>
          withinTime(
            ensurePageTargets(page).then(() => pageTargetFrameHosts(page)),
            PROTOCOL_READ_TIMEOUT_MS,
          ).catch(() => undefined),
        ),
      );
      const unread = open.filter((_page, index) => !reads[index]);
      if (!unread.length) {
        const hosted = new Set(reads.flatMap((hosts) => (hosts ? [...hosts.keys()] : [])));
        for (const cached of frames.keys()) if (!hosted.has(cached)) frames.delete(cached);
      }
      const host = reads.find((hosts) => hosts?.has(frameId))?.get(frameId);
      if (host) {
        const base = await ownerOf(host, visited, true, pauseSnapshot);
        if (typeof base !== 'string' && 'page' in base) {
          return {
            page: base.page,
            isPopup: false,
            ...(base.windowAttributed !== undefined ? { windowAttributed: base.windowAttributed } : {}),
          };
        }
        return base;
      }
      const covered = new Set(reads.flatMap((hosts) => (hosts ? [...hosts.values()] : [])));
      // Only a target Chrome runs that Playwright has not surfaced yet is worth waiting for.
      const pending = await uncoveredTargets(covered);
      if (!pending.length || Date.now() - started >= PLACEMENT_WAIT_MS) return { refuse: await blame(unread, pending) };
      await new Promise((resolve) => setTimeout(resolve, PLACEMENT_INTERVAL_MS));
    }
  };
  // Pages and frames Chrome runs that no read covered yet; none known when Chrome cannot say.
  const uncoveredTargets = async (covered: Set<string>): Promise<string[]> => {
    try {
      const { targetInfos } = await withinTime(session.send('Target.getTargets'), PROTOCOL_READ_TIMEOUT_MS);
      return targetInfos
        .filter((info) => (info.type === 'page' || info.type === 'iframe') && !covered.has(info.targetId))
        .map((info) => info.targetId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- Without a target list only the unread pages stay uncertain.
    } catch (_error) {
      return [];
    }
  };
  // Uncertainty blames only the guarded pages an unread page or an uncovered target belongs to. A frame
  // no guarded page hosts, with every page read, is refused blaming nobody: it is no job's document.
  const blame = async (unread: Page[], pending: string[]): Promise<GuardedPage[]> => {
    const owners = await Promise.all([
      ...unread.map((page) => {
        const id = pageTargetId(page);
        // A page whose own target is unknown cannot be traced to any guard.
        return id ? ownerOf(id, new Set(), false) : Promise.resolve<Owner>({ refuse: [] });
      }),
      ...pending.map((id) => ownerOf(id, new Set(), false)),
    ]);
    return [
      ...new Set(
        owners.flatMap((owner) => (typeof owner === 'string' ? [] : 'page' in owner ? [owner.page] : owner.refuse)),
      ),
    ];
  };

  const answer = (requestId: string, decision: DocumentDecision): void => {
    const fail = (): Promise<unknown> =>
      session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
    void (
      decision.allow
        ? session
            .send('Fetch.continueRequest', { requestId, ...(decision.headers ? { headers: decision.headers } : {}) })
            .catch(fail)
        : fail()
    ).catch(() => undefined);
  };
  session.on('Fetch.requestPaused', (event) => {
    // Every guard's policy is taken as it stood at the pause, before placement can await.
    // A page's target id is its main frame's id: only a document there is the page's own top-level document.
    const topOf = pages.get(event.frameId);
    const cachedFrame = topOf ? undefined : cachedFrameOwner(event.frameId);
    const known: PlacedOwner | undefined = topOf ? { page: topOf, isPopup: false } : cachedFrame;
    const captured = new Map<GuardedPage, CapturedPolicy>();
    const script =
      (event.resourceType === 'XHR' || event.resourceType === 'Fetch' || event.resourceType === 'Ping') &&
      event.request.method.toUpperCase() !== 'GET';
    let strip = false;
    let held = false;
    for (const page of known ? [known.page] : guarded()) {
      const policy = page.capture();
      captured.set(page, policy);
      strip ||= policy.stripReferrer === true;
      held ||= Boolean(policy.hold || (script && policy.scriptHold));
    }
    const pauseSnapshot: PauseSnapshot = { hadGuards: captured.size > 0, captured };
    const decide = async (): Promise<DocumentDecision> => {
      // This browser-wide exclusion precedes every page, worker and subresource allowance.
      if (await blocksManagedLogins(event.request.url)) return { allow: false };
      if (event.resourceType !== 'Document') {
        if (serviceWorkerScript(event.request.headers)) return { allow: false };
        // Workers cannot own secret-bearing traffic, and a new frame or popup must not outrun a page-target
        // session. Decide HTTP requests here, on the browser session, using the holds captured at request time.
        if (!held && !strip) return { allow: true };
        // Only a hold that reads a request to another site needs its body, so it is decoded once, on first read.
        let body: { readonly value: string | undefined } | undefined;
        const request: HeldRequest = {
          method: event.request.method,
          url: event.request.url,
          headers: event.request.headers,
          get body() {
            body ??= { value: extractHeldRequestBody(event.request) };
            return body.value;
          },
        };
        const refusals = new Map<GuardedPage, (resource: string) => void>();
        for (const [page, policy] of captured) {
          const refuse = policy.hold?.(request) ?? (script ? policy.scriptHold?.(request) : undefined);
          if (refuse) refusals.set(page, refuse);
        }
        // A worker can have no frame. If no policy refuses, stripping an uncertain referrer is safe.
        if (!refusals.size && !strip) return { allow: true };
        const owner =
          known ?? (event.frameId ? await ownerOf(event.frameId, new Set(), true, pauseSnapshot) : undefined);
        if (owner === 'unguarded') return { allow: true };
        if (!owner || 'refuse' in owner) {
          return refusals.size ? { allow: false } : { allow: true, headers: withoutReferrer(event.request.headers) };
        }
        const refused = refusals.get(owner.page);
        if (refused) {
          refused(event.resourceType.toLowerCase());
          return { allow: false };
        }
        return captured.get(owner.page)?.stripReferrer
          ? { allow: true, headers: withoutReferrer(event.request.headers) }
          : { allow: true };
      }
      const owner = known ?? (await ownerOf(event.frameId, new Set(), true, pauseSnapshot));
      if (owner === 'unguarded') return { allow: true };
      if ('refuse' in owner) {
        for (const page of owner.refuse) captured.get(page)?.refuse();
        return { allow: false };
      }
      // Block non-HTTP(S)/about/data document schemes fail-closed.
      if (URL.canParse(event.request.url)) {
        const protocol = new URL(event.request.url).protocol;
        if (!['http:', 'https:', 'about:', 'data:', 'blob:'].includes(protocol)) return { allow: false };
      }
      // Only a page that registered its own guard after pausing while no guards existed at pause time continues unguarded.
      const policy = captured.get(owner.page);
      if (!policy) {
        return !pauseSnapshot.hadGuards && pages.get(event.frameId) === owner.page ? { allow: true } : { allow: false };
      }
      let docBody: { readonly value: string | undefined } | undefined;
      const readDocBody = (): string | undefined => {
        docBody ??= { value: extractHeldRequestBody(event.request) };
        return docBody.value;
      };
      if (owner.isPopup && (policy.blockPopups || policy.hold)) {
        const popupRefused =
          policy.blockPopups === true ||
          Boolean(
            policy.hold?.({
              method: event.request.method,
              url: event.request.url,
              headers: event.request.headers,
              get body() {
                return readDocBody();
              },
            }),
          );
        if (popupRefused) return { allow: false };
      }
      const document: PausedDocument = {
        url: event.request.url,
        method: event.request.method,
        headers: event.request.headers,
        get body() {
          return readDocBody();
        },
        topLevel: topOf === owner.page,
        ...(owner.isPopup ? { popup: true } : {}),
      };
      const decision = await policy.decide(document);
      return decision.allow && policy.stripReferrer
        ? { allow: true, headers: withoutReferrer(document.headers) }
        : decision;
    };
    // A paused request is always answered: a decision that fails or never comes refuses it.
    void withinTime(decide(), DECISION_TIMEOUT_MS).then(
      (decision) => answer(event.requestId, decision),
      () => answer(event.requestId, { allow: false }),
    );
  });
  await session.send('Fetch.enable', {
    patterns: [{ requestStage: 'Request' }],
  });
  return {
    register(targetId, page, options) {
      pages.set(targetId, page);
      frames.delete(targetId);
      const windowId = options?.windowId;
      if (windowId !== undefined) {
        let owners = windowOwners.get(windowId);
        if (!owners) {
          owners = new Set();
          windowOwners.set(windowId, owners);
        }
        owners.add(page);
        invalidateWindowFrames(windowId);
      }
      return () => {
        if (pages.get(targetId) === page) pages.delete(targetId);
        if (windowId !== undefined) {
          const owners = windowOwners.get(windowId);
          if (owners) {
            owners.delete(page);
            if (owners.size === 0) windowOwners.delete(windowId);
          }
          invalidateWindowFrames(windowId);
        }
        for (const [frameId, owner] of frames) if (owner.page === page) frames.delete(frameId);
      };
    },
  };
}
