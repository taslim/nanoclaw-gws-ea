import { captureBrowserDiagnosticRefusal, withoutBrowserDiagnosticRefusals } from './diagnostics.js';
import type { ElementHandle, Frame, Page, Request } from 'playwright-core';
import { getDomain } from 'tldts';
import { SiteLeaseStore } from './leases.js';
import { documentGate, type CapturedHold, type HeldRequest, type PausedDocument } from './document-gate.js';
import {
  pageTargetId,
  ensurePageTargets,
  onUncoveredPageTarget,
  pageTargetsReady,
  withinAllowance,
} from './page-targets.js';
import { browserOperationId, type BrowserOperationContext } from './actions.js';
import {
  approvedPress,
  approvedPressOn,
  BrowserActivationError,
  consentBeforeSubmission,
  DEFAULT_ACTION_BUDGET_MS,
  withApprovedPress,
  type PaymentAdmission,
} from './activation.js';
import { readPageControlFacts, withSuppressedFormSubmit, type ControlFacts } from './control-facts.js';
import {
  classifyControlFactsDetailed,
  defaultStopCause,
  classifyNavigationRoute,
  isConsentBackgroundPost,
  navigationClass,
  type NavigationRoute,
  pressesControl,
  reviewedMerchantFlow,
  submitsForm,
  type ActionClass,
  type ActivationKind,
  type NavigationUrlPurpose,
  type ReviewedMerchantFlow,
} from './control-policy.js';
import type { BrowserStopCause } from './operational-codes.js';
import { formHasPendingConsent, type ConsentScope } from './consent.js';
import {
  closeFreeDialog,
  currentFreeDialog,
  verifyFreeDialog,
  type BookingObserver,
  type FreeDialog,
  type FreePressAdmission,
  pressFreeCheckout,
  type FreePressAnswer,
  type FreePressScope,
} from './free-press.js';
import { readFreeCheckout } from './merchant-read.js';
import { pageFieldHoldsHostSecret } from './page-privacy.js';
import {
  createPlacedHold,
  headerTexts,
  holdRefusesDocument,
  holdRefusesRequest,
  readTexts,
  type PlacedHold,
  type SubmissionSite,
} from './submission-hold.js';

/** `site_busy`: another job holds the site; `read_only`: a read-only replay's non-GET document. */
export type NavigationRefusal = Exclude<ActionClass, 'ordinary'> | 'site_busy' | 'read_only';
/** The open rule for an action on this control, with any reviewed flow's exact reading of it. */
export async function classifyActivation(
  page: Page,
  element: ElementHandle,
  kind: ActivationIntent['kind'] = 'click',
): Promise<ActionClass> {
  return (await activationDispatch(page, element, kind)).classification;
}

async function activationDispatch(
  page: Page,
  element: ElementHandle,
  kind: ActivationIntent['kind'],
): Promise<{
  classification: ActionClass;
  cause?: BrowserStopCause;
  facts: ControlFacts;
  flow?: ReviewedMerchantFlow;
}> {
  const facts = await readPageControlFacts(page, element);
  const generic = classifyControlFactsDetailed(facts, kind);
  const flow = reviewedMerchantFlow(new URL(page.url()));
  // Every refusal of the open rule outranks a reviewed flow and a site's sign-in claim.
  if (generic.classification !== 'ordinary')
    return { classification: generic.classification, ...(generic.cause ? { cause: generic.cause } : {}), facts, flow };
  const reviewed = flow && (await flow.classifyControl(page, element, facts));
  if (reviewed) {
    const reviewedCause = defaultStopCause(reviewed, 'control');
    return { classification: reviewed, ...(reviewedCause ? { cause: reviewedCause } : {}), facts, flow };
  }
  return { classification: 'ordinary', facts };
}

/** The guard refused to start an operation: a page-target setting cannot reach a live frame, so nothing ran. */
export class BrowserFramesUnreadyError extends BrowserActivationError {
  constructor() {
    super('blocked_address', 'frames_unready', true);
  }
}

/** An executor's stop when the guard refused to start its operation: repeat-safe, since nothing ran. */
export function framesUnreadyStop(error: unknown): import('./actions.js').BrowserBatchResult | undefined {
  return error instanceof BrowserFramesUnreadyError
    ? { status: 'stopped', reason: error.reason, ...(error.cause ? { cause: error.cause } : {}), repeat_safe: true }
    : undefined;
}

export type PurchaseAuthorityPress = {
  /**
   * A generic checkout's origin, for a page no reviewed flow reads: its control must sit in a document of this
   * origin, and the press loads its own routes there (plus any bound processor origins/sites during payment commit).
   */
  readonly checkout?: {
    readonly origin: string;
    readonly allowedSites?: readonly string[];
  };
} & (
  | {
      /** Runs immediately before the press: the last re-read and the commit marker. */
      commitStarted(): Promise<void>;
      readonly commitAlreadyStarted?: never;
    }
  | {
      readonly commitAlreadyStarted: true;
      readonly commitStarted?: never;
      /** Runs immediately before the press when the commit marker was already persisted prior to filling. */
      verifyBeforePress?(): Promise<void>;
    }
);

export interface ActivationIntent {
  kind: ActivationKind;
  /** Consent stops and grants belong to this operation's job, never ambient page state. */
  scope?: ConsentScope;
  /** Facts and final policy decision already required for this activation; recording never re-reads the control. */
  onFacts?: (facts: ControlFacts, classification: ActionClass) => void;
  /** Host-only cancellation/deadline check, run by the consent pass and before a native authentication submit. */
  assertActive?: () => Promise<void>;
  /** Milliseconds left in the action's budget: its script-request window never outlasts it. */
  remaining?: () => number;
  /** A job that may press a free checkout itself; without one, every commit-class press is refused. */
  freePress?: FreePressScope;
}

export interface ActivationResult {
  /** An ordinary press ran, which may have bought something nobody approved. */
  readonly ordinaryPress: boolean;
  /** The commit-class press was a free checkout's, or a repeat of the one this job already pressed. */
  readonly freePress?: FreePressAnswer;
}

/**
 * The one boundary every activation passes. A fresh classification decides it: an approved purchase's press
 * runs only on a control its approval covers, a commit-class press on a checkout that charges nothing is pressed as
 * a free one, anything else commit-class is refused, and anything ordinary runs as `operation`, the native action
 * on the element, with Playwright's hit-target check kept. Before anything that can submit a form, the consent pass
 * makes every choice the consent engine owns; during an ordinary action, the page's non-GET script requests to
 * payment and card-saving routes are refused.
 */
export async function activateControl(
  page: Page,
  element: ElementHandle,
  operation: () => Promise<void>,
  authority?: PurchaseAuthorityPress,
  intent: ActivationIntent = { kind: 'click' },
): Promise<ActivationResult> {
  // An approved press makes the very payment requests an ordinary action's window refuses: it is read and
  // pressed only once every such window on the page has closed.
  if (authority) await (await ensureBrowserNavigationGuard(page)).actionsSettled();
  const recordRefusal = captureBrowserDiagnosticRefusal(page);
  const dispatch = await activationDispatch(page, element, intent.kind);
  const { classification, facts } = dispatch;
  try {
    intent.onFacts?.(structuredClone(facts), classification);
  } catch {
    // An optional evidence projection cannot veto this required policy decision or operation.
  }
  if (authority) {
    // An approval covers a commit's press: a control that no longer reads as one, or that its approval does not
    // cover, is refused before the commit marker, never pressed another way.
    if (classification !== 'purchase_control')
      throw new BrowserActivationError(classification === 'ordinary' ? 'purchase_control' : classification);
    const approved = await approvedPress(page, element, 'paid', dispatch.flow, authority.checkout);
    if (!approved) throw new BrowserActivationError('purchase_control');
    if (authority.commitStarted) await authority.commitStarted();
    else if (authority.verifyBeforePress) await authority.verifyBeforePress();
    // A press after an approved one is ordinary: no free dialog's admission carries past it.
    closeFreeDialog(page);
    await withApprovedPress(page, approved, operation);
    return { ordinaryPress: false };
  }
  const pressed = pressesControl(facts, intent.kind);
  // A commit-class press on a checkout that charges nothing is the host's own ordinary press of it.
  if (classification === 'purchase_control' && pressed && intent.freePress) {
    const checkout = await readFreeCheckout(page, element);
    if (checkout) {
      const freePress = await pressFreeCheckout(
        page,
        await ensureBrowserNavigationGuard(page),
        element,
        operation,
        checkout,
        {
          ...intent,
          freePress: intent.freePress,
        },
      );
      return { ordinaryPress: freePress.status === 'pressed', freePress };
    }
  }
  if (classification !== 'ordinary') {
    recordRefusal('action', undefined, classification, dispatch.cause);
    throw new BrowserActivationError(classification, dispatch.cause, true);
  }
  const maySubmitOnChange =
    pressed ||
    intent.kind === 'submit' ||
    intent.kind === 'form_submit' ||
    ((facts.inForm === true || facts.formAction !== undefined) &&
      (intent.kind === 'select' || facts.toggles !== undefined));
  let preventChangeSubmission = false;
  if (maySubmitOnChange) {
    // A script-driven group submits without a form, so a held value refuses every press, not only its own form's.
    if (await pageFieldHoldsHostSecret(page)) {
      recordRefusal('action', undefined, 'secret_field');
      throw new BrowserActivationError('secret_field', undefined, true);
    }
    if (pressed) {
      await consentBeforeSubmission(page, element, intent);
    } else if (facts.inForm === true || facts.formAction !== undefined) {
      preventChangeSubmission = await formHasPendingConsent(page, element, {
        scope: intent.scope,
        ignoreTargetChoice: facts.toggles?.cookiePreference === true && facts.toggles.checked === true,
      });
    }
  }
  const guard = await ensureBrowserNavigationGuard(page);
  const budget = intent.remaining?.() ?? DEFAULT_ACTION_BUDGET_MS;
  if (preventChangeSubmission) {
    await guard.actionsSettled();
    const ownerSite = registrableSite((await element.ownerFrame())?.url() ?? '');
    const actionSite = facts.formAction ? registrableSite(facts.formAction) : ownerSite;
    await guard.runWithPolicy(
      {
        // Refuse all document requests (including cross-origin child-frame GET form submissions) during this window.
        classify: () => 'consent_control',
      },
      async () => {
        await guard.duringAction(budget, () => withSuppressedFormSubmit(page, element, operation), {
          consentSites: ownerSite && actionSite ? new Set([ownerSite, actionSite]) : 'unknown',
        });
        // Keep the policy and non-GET script block bound solely to this change window without leaking to the next action.
        await guard.actionsSettled();
      },
    );
  } else {
    const verification =
      pressed && facts.region?.dialog && !facts.transaction && !facts.moneyTerms && !facts.feeTerms
        ? await verifyFreeDialog(page, element)
        : undefined;
    await guard.duringAction(budget, operation, {
      booking: verification,
      // A form can validate locally before starting its POST. Don't advance the batch on the old document.
      waitForForm: facts.formMethod?.toLowerCase() === 'post' && submitsForm(facts, intent.kind),
    });
  }
  return { ordinaryPress: pressed };
}

export type NavigationDocument = Pick<PausedDocument, 'method' | 'topLevel'>;

export interface BrowserNavigationPolicy {
  /**
   * A complete classification that replaces the generic one, even where that refuses; undefined leaves the
   * generic rules. Only an authorized credential operation installs one, for its activation.
   */
  decide?(url: URL): ActionClass | undefined;
  /**
   * A refusal here replaces the generic class; `ordinary` replaces only an approved press's refusal of a route its
   * flow does not know.
   */
  classify?(url: URL, document?: NavigationDocument): ActionClass;
  stripReferrer?: boolean;
  /** Every document the scope loads must be a GET, or it is refused as `read_only`. */
  readOnly?: boolean;
  /** The site the scope's job leased for the page's current document as the scope began. */
  leasedSite?: string;
  /**
   * Optional abort predicate checked right before allowing a navigation so straddling pauses
   * abort atomically on teardown without updating `leasedSite`.
   */
  isAborted?: () => boolean;
  /** Reports a document or script refusal to the viewer who owned the request at pause time. */
  onRefused?: (classification: NavigationRefusal) => void;
  /** Runs for each document the rules call ordinary, the page's own top-level one or a frame's. */
  beforeNavigate?(url: URL, document: NavigationDocument): Promise<'ordinary' | 'site_busy' | 'blocked_address'>;
}
export interface BrowserNavigationGuard {
  reason(): NavigationRefusal | undefined;
  cause(): BrowserStopCause | undefined;
  clearReason(): void;
  /**
   * Refuses the page's HTTP requests and documents, its frames' and windows' included, until this authority allows
   * them, so a page's input handlers cannot submit a filled credential. With `onSite`, the hold refuses only a
   * document that is not a GET and leaves that site, and any other request to another site whose address or body
   * carries a filled value, so the site's own sign-in, its captcha, its reads and its telemetry go ahead.
   */
  holdSubmissions(authority: string, onSite?: SubmissionSite): void;
  /** Lifts only this authority's hold; another authority's keeps refusing. */
  allowSubmissions(authority: string): void;
  /** True while any submission hold is active on this page. */
  hasSubmissionHold(): boolean;
  /** Pushes a long-lived policy scope until `pop()` is invoked (idempotent). */
  pushPolicyScope(policy: BrowserNavigationPolicy): { readonly pop: () => void };
  /** Enables or disables browser-level payment and purchase script blocking for an active takeover. */
  setTakeoverScriptBlocking(enabled: boolean): void;
  runWithPolicy<T>(policy: BrowserNavigationPolicy, operation: () => Promise<T>): Promise<T>;
  /**
   * Runs one ordinary action inside its script-request window: from the action's start, through a short settle,
   * until any navigation it started commits, capped by `budgetMs`. Inside the window, the page's and every
   * out-of-process frame's non-GET fetch, XHR and beacon requests to payment or card-saving routes are
   * refused. The caller goes on once every navigation the action started has
   * committed and, unless the page's own document was replaced, its requests have gone quiet or the settle has
   * ended; the rest of the window runs on in the background. `waitForRequests` lets credential callers wait
   * for pending requests past that short settle, still bounded by the action deadline.
   */
  duringAction<T>(
    budgetMs: number,
    action: () => Promise<T>,
    options?: {
      readonly waitForRequests?: boolean;
      /** Give a native form submission the full settle to start navigating. */
      readonly waitForForm?: boolean;
      readonly booking?: FreePressAdmission | FreeDialog;
      /** Pending consent blocks submissions except recognized background POSTs outside these sites. */
      readonly consentSites?: ReadonlySet<string> | 'unknown';
    },
  ): Promise<T>;
  /** Resolves once every ordinary action's script-request window on the page has closed. */
  actionsSettled(): Promise<void>;
  /**
   * Runs an auxiliary host action (such as rejecting a cookie banner) isolated from the caller's refusal state:
   * awaits prior action windows, runs `operation`, awaits its own windows, and restores the prior refusal reason
   * unless an uncovered page target occurred meanwhile.
   */
  runIsolated<T>(operation: () => Promise<T>): Promise<T>;
}
const navigationGuards = new WeakMap<Page, Promise<BrowserNavigationGuard>>();

/** One guard per page, deciding its documents at the browser's document gate until the page closes. */
export function ensureBrowserNavigationGuard(page: Page): Promise<BrowserNavigationGuard> {
  let guard = navigationGuards.get(page);
  if (!guard) {
    guard = installNavigationGuard(page);
    navigationGuards.set(page, guard);
  }
  return guard;
}

/** True when a navigation guard is installed on `page` and currently holds submissions. */
export async function hasPageSubmissionHold(page: Page): Promise<boolean> {
  const existing = navigationGuards.get(page);
  if (!existing) return false;
  return (await existing).hasSubmissionHold();
}

/** The registrable domain an address belongs to, or undefined for anything but a public HTTP(S) address. */
export function registrableSite(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) return undefined;
  return getDomain(url.hostname, { allowPrivateDomains: true }) ?? undefined;
}

/**
 * A document no operation asked for: page script acting between operations. It loads only when it is a GET the
 * open rule calls ordinary, on the site the job's lease admitted the page to; a frame's document, or a window's,
 * is judged by its page's site. Anything else is refused, and the next operation navigates again.
 */
function decideIdleDocument(
  url: string,
  document: NavigationDocument,
  pageUrl: string,
  leasedSite: string | undefined,
): ActionClass {
  const site = registrableSite(document.topLevel ? url : pageUrl);
  return document.method === 'GET' && site !== undefined && site === leasedSite ? 'ordinary' : 'blocked_address';
}

interface NavigationDecision {
  readonly classification: ActionClass | 'site_busy' | 'read_only';
  readonly cause?: BrowserStopCause;
}

function paymentCause(route: NavigationRoute): BrowserStopCause | undefined {
  if (route === 'card_save_request') return route;
  if (route === 'pay_request' || route === 'purchase_control') return 'pay_request';
  // A reviewed press can refuse an unknown route without evidence of a payment.
  return undefined;
}

/**
 * One paused document's class under the scopes and approved press that were current when it paused. A
 * document no operation and no approved press asked for takes the `idle` rule.
 */
async function decideNavigation(
  url: string,
  document: PausedDocument,
  scopes: readonly BrowserNavigationPolicy[],
  approved: PaymentAdmission | undefined,
  purpose: NavigationUrlPurpose,
  idle: () => ActionClass,
): Promise<NavigationDecision> {
  const route = classifyNavigationRoute(url, purpose, document.method);
  let classification = navigationClass(route);
  const target = URL.canParse(url) ? new URL(url) : undefined;
  // Whether the approved press refused a route its flow does not know: a sign-in scope's own reading replaces it.
  let pressRefused = false;
  if (
    approved &&
    target &&
    classification !== 'blocked_address' &&
    classification !== 'account_security' &&
    classification !== 'speaks_as_principal' &&
    (approved.kind === 'paid' || (route !== 'pay_request' && route !== 'card_save_request')) &&
    approved.matches(target, 'document', document)
  ) {
    // During its approved press the flow's own purchase route is ordinary; a route it does not know is refused.
    const known = approved.classify(target, classification);
    classification = known === 'purchase_control' ? 'ordinary' : (known ?? 'purchase_control');
    pressRefused = known === undefined;
  } else if (!scopes.length && classification === 'ordinary') classification = idle();
  for (const policy of scopes) {
    let decided: ActionClass | undefined;
    try {
      decided = policy.decide?.(new URL(url));
      // eslint-disable-next-line no-catch-all/no-catch-all -- a scope that cannot classify a document blocks it
    } catch (_error) {
      decided = 'blocked_address';
    }
    if (decided) classification = decided;
  }
  for (const policy of scopes) {
    if (!policy.classify) continue;
    let scoped: ActionClass;
    try {
      scoped = policy.classify(new URL(url), document);
    } catch (_error) {
      scoped = 'blocked_address';
    }
    if (scoped !== 'ordinary' || pressRefused) classification = scoped;
  }
  if (classification !== 'ordinary') {
    const cause =
      classification === 'purchase_control' && document.method !== 'GET'
        ? paymentCause(route)
        : defaultStopCause(classification, 'navigation');
    return { classification, cause };
  }
  if (document.method !== 'GET' && scopes.some((policy) => policy.readOnly)) return { classification: 'read_only' };
  let admitted: 'ordinary' | 'site_busy' | 'blocked_address' = 'ordinary';
  for (const policy of scopes)
    if (admitted === 'ordinary' && policy.beforeNavigate)
      admitted = await policy.beforeNavigate(new URL(url), document);
  return { classification: admitted, cause: admitted === 'blocked_address' ? 'navigation_blocked' : undefined };
}

/** The site a held value may go to by this address: its registrable domain over HTTPS, else none. */
function heldSiteOf(url: string): string | undefined {
  return URL.canParse(url) && new URL(url).protocol === 'https:' ? registrableSite(url) : undefined;
}

function evaluateSubmissionHolds(
  holds: readonly (PlacedHold | undefined)[],
  request: HeldRequest,
): { readonly refused: boolean; readonly sited: boolean } {
  const site = heldSiteOf(request.url);
  let read: readonly string[] | undefined;
  const texts = (): readonly string[] =>
    (read ??= readTexts([request.url, request.body ?? '', ...headerTexts(request.headers)]));
  const refusing = holds.filter((held) => holdRefusesRequest(held, request, site, texts));
  return { refused: refusing.length > 0, sited: refusing.some((held) => held !== undefined) };
}

/** How long an action's window stays open after it: enough for a handler that awaits one round trip, then posts. */
const ACTION_SETTLE_MS = 1_000;
/**
 * How long the page must stay quiet before the action's caller goes on: after the action, and after each request
 * the action set off. A native submit or a link navigates at once, and page script that submits by fetch navigates
 * as its response returns. A page that keeps sending holds the caller only until the settle ends; a navigation
 * that begins after the caller went on is still inside the window.
 */
const NAVIGATION_START_MS = 250;
const NAVIGATION_POLL_MS = 50;

interface ActionWindow {
  readonly generation: number;
  grant:
    | { readonly kind: 'none' }
    | { readonly kind: 'preparing' }
    | { readonly kind: 'active'; readonly booking: PaymentAdmission<'free'> | FreeDialog; until: number };
  readonly consentSites?: ReadonlySet<string> | 'unknown';
}

function bookingAdmission(
  window: ActionWindow | undefined,
  dialog: FreeDialog | undefined,
): PaymentAdmission<'free'> | undefined {
  const grant = window?.grant;
  if (grant?.kind !== 'active' || Date.now() >= grant.until) return undefined;
  if (grant.booking.kind === 'free') return grant.booking;
  return grant.booking === dialog ? dialog.admission : undefined;
}

function scriptRefusal(
  request: HeldRequest,
  admission: PaymentAdmission | undefined,
  windows: readonly ActionWindow[],
): { reason: NavigationRefusal; cause?: BrowserStopCause } | undefined {
  const route = classifyNavigationRoute(request.url, 'submission', request.method);
  switch (route) {
    case 'blocked_address':
      return { reason: route, cause: 'navigation_blocked' };
    case 'account_security':
    case 'speaks_as_principal':
      return { reason: route, cause: 'script_request_blocked' };
    case 'pay_request':
    case 'card_save_request':
    case 'purchase_control': {
      if (route !== 'purchase_control' && admission?.kind !== 'paid')
        return { reason: 'purchase_control', cause: route };
      const url = new URL(request.url);
      if (
        admission?.matches(url, 'script', request) &&
        admission.classify(url, 'purchase_control') === 'purchase_control'
      )
        break;
      return { reason: 'purchase_control', cause: paymentCause(route) };
    }
    case 'consent_control':
      return { reason: route };
    case 'ordinary':
      break;
  }
  if (
    windows.some(
      ({ consentSites }) =>
        consentSites === 'unknown' ||
        (consentSites !== undefined &&
          (consentSites.has(registrableSite(request.url) ?? '') ||
            !isConsentBackgroundPost(request.method, request.url))),
    )
  )
    return { reason: 'consent_control' };
  return undefined;
}

function notifyRefusal(scopes: readonly BrowserNavigationPolicy[], reason: NavigationRefusal): void {
  for (const policy of scopes) {
    try {
      policy.onRefused?.(reason);
      // eslint-disable-next-line no-catch-all/no-catch-all -- A disconnected viewer must not override a refusal.
    } catch (_error) {
      continue;
    }
  }
}

async function installNavigationGuard(page: Page): Promise<BrowserNavigationGuard> {
  let blocked: { readonly reason: NavigationRefusal; readonly cause?: BrowserStopCause } | undefined;
  const policies: BrowserNavigationPolicy[] = [];
  const submissionHolds = new Map<string, PlacedHold | undefined>();
  let takeoverScriptBlocking = false;
  const windows = new Set<ActionWindow>();
  const revokeBookings = (): void => {
    for (const window of windows) window.grant = { kind: 'none' };
  };
  const settling = new Map<Promise<void>, number>();
  // Each outermost operation, and each span between them, is its own generation. A decision is
  // reported only to the generation its request paused in; a late one is still enforced, not reported.
  let generation = 0;
  // The site the job's lease admitted the page's top-level document to: what a document between operations is judged by.
  let leasedSite: string | undefined;
  let isolatedDepth = 0;
  // Any page-target setting that cannot reach a later frame stops the operation in progress.
  onUncoveredPageTarget(page, () => {
    blocked = { reason: 'blocked_address', cause: 'frames_unready' };
    captureBrowserDiagnosticRefusal(page)('document', undefined, 'blocked_address', 'frames_unready');
  });
  const browser = page.context().browser();
  if (!browser) throw new Error('A navigation guard needs its Chrome connection');
  const gate = await documentGate(browser);
  // The gate places a same-process child frame through these sessions' frame trees.
  await ensurePageTargets(page);
  const targetId = pageTargetId(page);
  if (!targetId) throw new BrowserFramesUnreadyError();
  const unregister = gate.register(targetId, {
    capture() {
      const recordRefusal = captureBrowserDiagnosticRefusal(page);
      const isolatedCapture = isolatedDepth > 0;
      const scopes = [...policies];
      const holds = [...submissionHolds.values()];
      const takeover = takeoverScriptBlocking;
      const active = [...windows];
      const pausedIn = generation;
      const currentWindow = active.every((window) => window.generation === pausedIn);
      const paid = approvedPressOn(page);
      const dialog = currentFreeDialog(page);
      // Documents and scripts use the same permission captured at pause. A dialog
      // alone never authorizes a request, even on the original document.
      // Reporting follows the operation generation. The checkout itself can still
      // submit after its caller returns, until revocation or the original deadline.
      const free = takeover ? undefined : bookingAdmission(active.at(-1), dialog);
      const approved = takeover ? undefined : (paid ?? free);
      // A document between operations is judged by the page as it stood when the document paused.
      const pageUrl = page.url();
      const leased = leasedSite;
      const record = (classification: NavigationRefusal, cause?: BrowserStopCause): void => {
        if (!isolatedCapture && pausedIn === generation && blocked?.cause !== 'frames_unready') {
          blocked = { reason: classification, ...(cause ? { cause } : {}) };
        }
      };
      const hold: CapturedHold | undefined = holds.length
        ? (request) => {
            const verdict = evaluateSubmissionHolds(holds, request);
            if (!verdict.refused) return undefined;
            return (resource) => {
              if (verdict.sited)
                recordRefusal('action', { url: request.url, method: request.method, resource }, 'origin_mismatch');
            };
          }
        : undefined;
      const scriptHold: CapturedHold | undefined =
        takeover || active.length || (dialog && !paid) || approved?.scripts === 'guarded'
          ? (request) => {
              const refusal = scriptRefusal(request, approved, takeover ? [] : active);
              if (!refusal) return undefined;
              return (resource) => {
                const { reason, cause } = refusal;
                if (!takeover && currentWindow) record(reason, cause);
                if (takeover || currentWindow) {
                  recordRefusal('action', { url: request.url, method: request.method, resource }, reason, cause);
                  if (takeover) notifyRefusal(scopes, reason);
                }
              };
            }
          : undefined;
      return {
        hold,
        scriptHold,
        stripReferrer: scopes.some((policy) => policy.stripReferrer),
        async decide(document) {
          const site = heldSiteOf(document.url);
          let docRead: readonly string[] | undefined;
          const docTexts = (): readonly string[] =>
            (docRead ??= readTexts([document.url, document.body ?? '', ...headerTexts(document.headers)]));
          const refusing = holds.filter((held) => holdRefusesDocument(held, document, site, docTexts));
          if (refusing.length) {
            const sited = refusing.filter((held): held is PlacedHold => held !== undefined);
            if (sited.length) {
              for (const held of sited) held.onSite.departed?.();
              record('blocked_address', 'navigation_blocked');
              recordRefusal(
                'document',
                { url: document.url, method: document.method, resource: 'document' },
                'origin_mismatch',
                'navigation_blocked',
              );
            }
            return { allow: false };
          }
          let decision: NavigationDecision;
          try {
            decision = await decideNavigation(
              document.url,
              document,
              scopes,
              approved,
              document.method?.toUpperCase() === 'GET' ? 'document' : 'submission',
              () => decideIdleDocument(document.url, document, pageUrl, leased),
            );
            // eslint-disable-next-line no-catch-all/no-catch-all -- A decision that cannot complete refuses its request.
          } catch (_error) {
            decision = { classification: 'blocked_address' };
          }
          if (scopes.some((policy) => policy.isAborted?.())) {
            record('blocked_address');
            return { allow: false };
          }
          const { classification, cause: docCause } = decision;
          if (classification === 'ordinary' || document.url === 'about:blank') {
            // An operation's top-level document was admitted by its job's lease.
            if (classification === 'ordinary' && scopes.length && document.topLevel)
              leasedSite = registrableSite(document.url) ?? leasedSite;
            return { allow: true };
          }
          record(classification, docCause);
          recordRefusal(
            'document',
            { url: document.url, method: document.method, resource: 'document' },
            classification,
            docCause,
          );
          notifyRefusal(scopes, classification);
          return { allow: false };
        },
        refuse: () => {
          record('blocked_address', 'navigation_blocked');
          recordRefusal('document', undefined, 'blocked_address', 'navigation_blocked');
        },
      };
    },
  });
  /** A closed page ends every wait. */
  const waitWhile = async (open: () => boolean, until: number): Promise<void> => {
    while (open() && !page.isClosed() && Date.now() < until)
      await sleep(Math.min(NAVIGATION_POLL_MS, until - Date.now()));
  };
  page.once('close', () => {
    unregister();
    navigationGuards.delete(page);
  });
  return {
    reason: () => blocked?.reason,
    cause: () => blocked?.cause,
    clearReason() {
      blocked = undefined;
    },
    holdSubmissions(authority, onSite) {
      submissionHolds.set(authority, onSite && createPlacedHold(onSite));
    },
    allowSubmissions(authority) {
      submissionHolds.delete(authority);
    },
    hasSubmissionHold: () => submissionHolds.size > 0,
    pushPolicyScope(scope) {
      const outermost = !policies.length;
      if (outermost) {
        revokeBookings();
        blocked = undefined;
        ++generation;
      }
      if (scope.leasedSite !== undefined) leasedSite = scope.leasedSite;
      policies.push(scope);
      let popped = false;
      return {
        pop() {
          if (popped) return;
          popped = true;
          const index = policies.lastIndexOf(scope);
          if (index !== -1) policies.splice(index, 1);
          if (!policies.length) ++generation;
        },
      };
    },
    setTakeoverScriptBlocking(enabled) {
      takeoverScriptBlocking = enabled;
      if (enabled) {
        closeFreeDialog(page);
        revokeBookings();
      }
    },
    async runWithPolicy(scope, operation) {
      const outermost = !policies.length;
      const resetsGeneration = outermost && isolatedDepth === 0;
      if (resetsGeneration) {
        // A new operation starts clean, before readiness can report a frame it could not reach.
        revokeBookings();
        blocked = undefined;
        ++generation;
      }
      if (scope.leasedSite !== undefined) leasedSite = scope.leasedSite;
      policies.push(scope);
      try {
        // An operation can act only in frames that exist now, so every page-target setting covers each first.
        if (!(await pageTargetsReady(page))) {
          blocked = { reason: 'blocked_address', cause: 'frames_unready' };
          captureBrowserDiagnosticRefusal(page)('document', undefined, 'blocked_address', 'frames_unready');
          throw new BrowserFramesUnreadyError();
        }
        return await operation();
      } finally {
        const index = policies.lastIndexOf(scope);
        if (index !== -1) policies.splice(index, 1);
        if (resetsGeneration) ++generation;
      }
    },
    async duringAction(budgetMs, action, options) {
      const deadline = Date.now() + budgetMs;
      revokeBookings();
      // Drain settle windows left over from an earlier operation so a delayed script POST from
      // an older action cannot collide with this operation's active generation or admissions.
      const priorSettling = (): Promise<void>[] =>
        [...settling.entries()].filter(([, gen]) => gen !== generation).map(([promise]) => promise);
      while (priorSettling().length && !page.isClosed() && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await Promise.race([Promise.all(priorSettling()), sleep(remaining)]);
      }
      // The navigations the action starts, until each commits or ends.
      const navigations = new Set<Request>();
      // Every request it sets off, a frame's included, until each finishes or fails; and when the last one did.
      const requests = new Set<Request>();
      let lastEnded = 0;
      // Whether a navigation it started replaced the page's own document.
      let replaced = false;
      const isMainFrameRequest = (request: Request): boolean => {
        try {
          return request.frame() === page.mainFrame();
        } catch (error) {
          if (error instanceof Error && /Service Worker|Frame for this request is not available/iu.test(error.message))
            return false;
          throw error;
        }
      };
      const started = (request: Request): void => {
        requests.add(request);
        // Once the main document has been replaced, ignore destination child-frame navigations,
        // while continuing to track any subsequent main-frame navigation.
        if (request.isNavigationRequest() && (!replaced || isMainFrameRequest(request))) navigations.add(request);
      };
      const ended = (request: Request): void => {
        navigations.delete(request);
        if (requests.delete(request)) lastEnded = Date.now();
      };
      const committed = (frame: Frame): void => {
        if (frame === page.mainFrame()) window.grant = { kind: 'none' };
        let mainCommitted = false;
        for (const request of navigations) {
          let requestFrame: Frame | undefined;
          try {
            requestFrame = request.frame();
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !/Service Worker|Frame for this request is not available/iu.test(error.message)
            )
              throw error;
          }
          if (requestFrame === frame) {
            navigations.delete(request);
            if (frame === page.mainFrame()) mainCommitted = true;
          }
        }
        if (mainCommitted) {
          replaced = true;
          for (const pendingNav of navigations) if (!isMainFrameRequest(pendingNav)) navigations.delete(pendingNav);
        }
      };
      page.on('request', started);
      page.on('requestfailed', ended);
      page.on('requestfinished', ended);
      page.on('framenavigated', committed);
      const booking = options?.booking;
      const window: ActionWindow = {
        generation,
        consentSites: options?.consentSites,
        grant: booking && !takeoverScriptBlocking ? { kind: 'preparing' } : { kind: 'none' },
      };
      windows.add(window);
      const close = (): void => {
        windows.delete(window);
        page.off('request', started);
        page.off('requestfailed', ended);
        page.off('requestfinished', ended);
        page.off('framenavigated', committed);
      };
      let result: Awaited<ReturnType<typeof action>>;
      let observe: BookingObserver | undefined;
      try {
        if (booking) {
          if (booking.kind === 'free' && booking.beforePress) observe = await booking.beforePress();
          if (window.grant.kind !== 'preparing' || page.isClosed() || Date.now() >= deadline)
            throw new BrowserActivationError('not_actionable');
          window.grant = { kind: 'active', booking, until: deadline };
        }
        result = await action();
      } catch (error) {
        close();
        throw error;
      }
      const done = Date.now();
      // Pending navigation can keep interception armed, never the booking grant.
      if (window.grant.kind === 'active') window.grant.until = Math.min(window.grant.until, done + ACTION_SETTLE_MS);
      // Credential cleanup waits for a handler's pending token requests, bounded by this action's deadline.
      const pending = (): boolean => options?.waitForRequests === true && !replaced && requests.size > 0;
      // The caller goes on once every navigation the action started has committed or ended, and the page's
      // document was replaced or the action's requests have stayed quiet for a moment, at most until the settle ends.
      const busy = (): boolean =>
        !replaced &&
        (pending() ||
          (Date.now() < done + ACTION_SETTLE_MS &&
            (options?.waitForForm ||
              requests.size > 0 ||
              Date.now() < Math.max(done, lastEnded) + NAVIGATION_START_MS)));
      try {
        const grant = window.grant;
        if (observe && grant.kind === 'active' && done < grant.until) {
          const observer = observe;
          await withinAllowance(grant.until - done, undefined, (signal) =>
            observer(() => !signal.aborted && window.grant === grant && !page.isClosed() && Date.now() < grant.until),
          );
        }
        await waitWhile(() => navigations.size > 0 || busy(), deadline);
      } catch (error) {
        close();
        throw error;
      }
      // The window itself stays open through the settle and until each navigation it saw commits or ends; an
      // action that starts meanwhile keeps the requests paused without a gap.
      const rest: Promise<void> = waitWhile(
        () => navigations.size > 0 || pending() || Date.now() < done + ACTION_SETTLE_MS,
        deadline,
      )
        .then(close)
        .catch(() => undefined)
        .finally(() => settling.delete(rest));
      settling.set(rest, window.generation);
      return result;
    },
    async actionsSettled() {
      while (settling.size) await Promise.all(settling.keys());
    },
    async runIsolated<T>(operation: () => Promise<T>): Promise<T> {
      while (settling.size) await Promise.all(settling.keys());
      ++isolatedDepth;
      try {
        return await withoutBrowserDiagnosticRefusals(page, async () => {
          try {
            return await operation();
          } finally {
            while (settling.size) await Promise.all(settling.keys());
          }
        });
      } finally {
        --isolatedDepth;
      }
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export type BrowserSiteAccess = (url: URL) => Promise<'ordinary' | 'site_busy' | 'blocked_address'>;

export interface BrowserJobAccess {
  /** A signed-out replay's own site access, in place of the job's site leases. */
  readonly siteAccess?: BrowserSiteAccess;
  readonly readOnly?: boolean;
}

/**
 * Use around every host browser executor; nested secret scopes share this same page guard. The job leases each
 * top-level document's site; a frame's document is classified, but never takes or waits on a lease.
 */
export async function withBrowserJobNavigation<T>(
  context: BrowserOperationContext,
  page: Page,
  operation: () => Promise<T>,
  access: BrowserJobAccess = {},
): Promise<T> {
  const { siteAccess, readOnly } = access;
  const guard = await ensureBrowserNavigationGuard(page);
  const leases = new SiteLeaseStore(context.store.db);
  let leasedSite: string | undefined;
  if (/^https?:/u.test(page.url())) {
    const lease = siteAccess
      ? { acquired: (await siteAccess(new URL(page.url()))) === 'ordinary', waitingJobs: [] }
      : await leases.acquire(context.job.id, page.url());
    await context.wakeWaiters(lease.waitingJobs, `${browserOperationId(context)}:lease-release`);
    if (!lease.acquired) {
      // A regular activation exception carries the same closed vocabulary as a tool stop.
      throw new BrowserSiteBusyError();
    }
    leasedSite = registrableSite(page.url());
  }
  return guard.runWithPolicy(
    {
      ...(readOnly ? { readOnly } : {}),
      ...(leasedSite !== undefined ? { leasedSite } : {}),
      async beforeNavigate(url, document) {
        await context.assertActive();
        if (!document.topLevel) return 'ordinary';
        if (siteAccess) return siteAccess(url);
        const lease = await leases.acquire(context.job.id, url.href);
        await context.wakeWaiters(lease.waitingJobs, `${browserOperationId(context)}:redirect-release`);
        return lease.acquired ? 'ordinary' : 'site_busy';
      },
    },
    operation,
  );
}

export class BrowserSiteBusyError extends Error {
  readonly reason = 'site_busy';
  constructor() {
    super('site_busy');
  }
}
