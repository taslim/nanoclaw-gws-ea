import { captureBrowserDiagnosticRefusal, withoutBrowserDiagnosticRefusals } from './diagnostics.js';
import type { CDPSession, ElementHandle, Frame, Page, Request } from 'playwright-core';
import { getDomain } from 'tldts';
import { SiteLeaseStore } from './leases.js';
import {
  documentGate,
  extractHeldRequestBody,
  type CapturedHold,
  type HeldRequest,
  type PausedDocument,
} from './document-gate.js';
import { coverPageTargets, ensurePageTargets, onUncoveredPageTarget, pageTargetsReady } from './page-targets.js';
import { browserOperationId, type BrowserOperationContext } from './actions.js';
import {
  approvedPress,
  approvedPressOn,
  BrowserActivationError,
  consentBeforeSubmission,
  DEFAULT_ACTION_BUDGET_MS,
  withApprovedPress,
  type ApprovedPress,
} from './activation.js';
import {
  paymentProcessorHost,
  readPageControlFacts,
  withSuppressedFormSubmit,
  type ControlFacts,
} from './control-facts.js';
import {
  classifyControlFactsDetailed,
  classifyNavigationUrl,
  defaultStopCause,
  isPurchaseSubmissionUrl,
  pressesControl,
  reviewedMerchantFlow,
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
    readonly allowedOrigins?: readonly string[];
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
 * payment processors and purchase routes are refused.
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
    const approved = await approvedPress(page, element, dispatch.flow, authority.checkout);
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
    await guard.runWithPolicy(
      {
        // Refuse all document requests (including cross-origin child-frame GET form submissions) during this window.
        classify: () => 'consent_control',
      },
      async () => {
        await guard.duringAction(budget, () => withSuppressedFormSubmit(page, element, operation), {
          blockNonGetScripts: true,
        });
        // Keep the policy and non-GET script block bound solely to this change window without leaking to the next action.
        await guard.actionsSettled();
      },
    );
  } else {
    await guard.duringAction(budget, operation);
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
   * Refuses any top-level non-GET document navigation as `purchase_control` unless it matches
   * the single-use `admitChallengePostOriginPath` challenge-interstitial allowance.
   */
  blockUnadmittedTopLevelPost?: boolean;
  /**
   * Optional exact `origin + pathname` whose single top-level POST challenge-interstitial verification
   * submission is admitted as ordinary during an active principal takeover while preserving blocked addresses,
   * account security, principal speech, checkout/commit routes, and purchase query actions.
   */
  admitChallengePostOriginPath?: string;
  /** Optional callback invoked once a single-use challenge POST has been admitted so the caller can disarm. */
  onChallengePostAdmitted?: () => void;
  /**
   * Optional abort predicate checked right before allowing a navigation so straddling pauses
   * abort atomically on teardown without updating `leasedSite`.
   */
  isAborted?: () => boolean;
  /**
   * Optional predicate returning true only while an authenticated principal has explicitly enabled
   * full control on an active streaming takeover. Lifts purchase, account-security, speaking, and
   * top-level POST guards while still enforcing blocked addresses, managed-login exclusions,
   * submission holds, site leases, and `isAborted`.
   */
  allowPrincipalNavigation?: () => boolean;
  /**
   * Optional predicate matching an endpoint `(origin, pathname, method)` explicitly allowed by the
   * authenticated principal during an active guarded takeover. Never lifts blocked addresses,
   * managed-login exclusions, submission holds, site leases, or `isAborted`.
   */
  isAllowedEndpoint?: (url: URL, method: string) => boolean;
  /** Optional observer invoked when a paused document is refused under this scope. */
  onRefused?: (classification: NavigationRefusal, document: PausedDocument) => void;
  /** Runs for each document the rules call ordinary, the page's own top-level one or a frame's. */
  beforeNavigate?(url: URL, document: NavigationDocument): Promise<'ordinary' | 'site_busy' | 'blocked_address'>;
}
export type ScriptRefusalRule = 'purchase_control' | 'account_security' | 'speaks_as_principal';

export interface TakeoverAllowedEndpoint {
  readonly origin: string;
  readonly pathname: string;
  readonly method: string;
}

export interface TakeoverScriptRefusal {
  readonly rule: ScriptRefusalRule;
  readonly method: string;
  readonly url: string;
  readonly resource: string;
}

export interface TakeoverScriptBlockingOptions {
  readonly allowedEndpoints?: readonly TakeoverAllowedEndpoint[];
  /**
   * When true (Principal Full Control), bypasses script commit/security/speaking blocking while
   * `isOverrideValid` returns true and no revocation has occurred. Never disables managed-login
   * exclusions, service-worker blocking, or credential submission holds.
   */
  readonly allowAll?: boolean;
  /**
   * Live predicate rechecked at script decision time (e.g. active viewer, matching mode, takeover not expired).
   * Returning false enforces strict script blocking immediately even if asynchronous settlement has not run.
   */
  readonly isOverrideValid?: () => boolean;
  readonly onRefused?: (refusal: TakeoverScriptRefusal) => void;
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
  setTakeoverScriptBlocking(enabled: boolean, options?: TakeoverScriptBlockingOptions): void;
  runWithPolicy<T>(policy: BrowserNavigationPolicy, operation: () => Promise<T>): Promise<T>;
  /**
   * Runs one ordinary action inside its script-request window: from the action's start, through a short settle,
   * until any navigation it started commits, capped by `budgetMs`. Inside the window, the page's and every
   * out-of-process frame's non-GET fetch, XHR and beacon requests to payment processors and purchase routes are
   * refused; outside it nothing is paused. The caller goes on once every navigation the action started has
   * committed and, unless the page's own document was replaced, its requests have gone quiet or the settle has
   * ended; the rest of the window runs on in the background. `waitForRequests` lets credential callers wait
   * for pending requests past that short settle, still bounded by the action deadline. `purchaseAdmission` admits
   * the purchase routes of its own checkout, as a free checkout's press and the dialog it opened do; a payment
   * processor stays refused.
   */
  duringAction<T>(
    budgetMs: number,
    action: () => Promise<T>,
    options?: {
      readonly waitForRequests?: boolean;
      readonly purchaseAdmission?: ApprovedPress;
      readonly blockNonGetScripts?: boolean;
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

function documentPurpose(method: string | undefined): NavigationUrlPurpose {
  return method?.toUpperCase() === 'GET' ? 'document' : 'submission';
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
  const classification = classifyNavigationUrl(url, documentPurpose(document.method));
  if (classification !== 'ordinary') return classification;
  const site = registrableSite(document.topLevel ? url : pageUrl);
  return document.method === 'GET' && site !== undefined && site === leasedSite ? 'ordinary' : 'blocked_address';
}

const CHALLENGE_POST_QUERY_KEY = /^(?:__)?cf_chl_[a-z0-9_]+$|^(?:awswaf|dd_chl|px_chl)_[a-z0-9_]+$/iu;
const consumedChallengePostPolicies = new WeakSet<BrowserNavigationPolicy>();

/**
 * True only for top-level challenge-interstitial POSTs carrying a recognized WAF/challenge token parameter
 * whose GET document route and query parameters carry no purchase/commit route or action vocabulary.
 */
function isChallengeInterstitialPost(url: string, target: URL): boolean {
  let hasMarker = false;
  for (const key of target.searchParams.keys()) {
    if (CHALLENGE_POST_QUERY_KEY.test(key)) {
      hasMarker = true;
      break;
    }
  }
  if (!hasMarker) return false;
  if (classifyNavigationUrl(url, 'document') !== 'ordinary') return false;
  return classifyNavigationUrl(`${target.origin}/${target.search}`, 'submission') === 'ordinary';
}

interface ChallengePostClaim {
  readonly policy: BrowserNavigationPolicy;
  readonly originPath: string;
}

interface NavigationDecision {
  readonly classification: ActionClass | 'site_busy' | 'read_only';
  readonly challengePostClaim?: ChallengePostClaim;
}

/**
 * One paused document's class under the scopes and approved press that were current when it paused. A
 * document no operation and no approved press asked for takes the `idle` rule.
 */
async function decideNavigation(
  url: string,
  document: NavigationDocument,
  scopes: readonly BrowserNavigationPolicy[],
  approved: ApprovedPress | undefined,
  idle: () => ActionClass,
): Promise<NavigationDecision> {
  let classification: ActionClass = classifyNavigationUrl(url, documentPurpose(document.method));
  const target = URL.canParse(url) ? new URL(url) : undefined;
  // Whether the approved press refused a route its flow does not know: a sign-in scope's own reading replaces it.
  let pressRefused = false;
  if (
    approved &&
    target &&
    classification !== 'blocked_address' &&
    classification !== 'account_security' &&
    classification !== 'speaks_as_principal' &&
    (approved.matchesDocument
      ? approved.matchesDocument(target)
      : target.origin === approved.origin && approved.matches(target))
  ) {
    // During its approved press the flow's own purchase route is ordinary; a route it does not know is refused.
    const known = approved.classify(target);
    classification = known === 'purchase_control' ? 'ordinary' : (known ?? 'purchase_control');
    pressRefused = known === undefined;
  } else if (!scopes.length) classification = idle();
  const method = (document.method ?? 'GET').toUpperCase();
  if (
    classification === 'ordinary' &&
    document.topLevel &&
    method !== 'GET' &&
    scopes.some((policy) => policy.blockUnadmittedTopLevelPost)
  ) {
    classification = 'purchase_control';
  }
  let challengePostClaim: ChallengePostClaim | undefined;
  if (
    classification === 'purchase_control' &&
    document.topLevel &&
    method === 'POST' &&
    target &&
    isChallengeInterstitialPost(url, target)
  ) {
    const originPath = `${target.origin}${target.pathname}`;
    const matchedPolicy = scopes.find(
      (policy) => !consumedChallengePostPolicies.has(policy) && policy.admitChallengePostOriginPath === originPath,
    );
    if (matchedPolicy) {
      challengePostClaim = { policy: matchedPolicy, originPath };
      classification = 'ordinary';
    }
  }
  let principalOverrideSource:
    | { readonly kind: 'full_control'; readonly original: ActionClass }
    | { readonly kind: 'endpoint'; readonly original: ActionClass; readonly url: URL; readonly method: string }
    | undefined;
  if (
    classification === 'purchase_control' ||
    classification === 'account_security' ||
    classification === 'speaks_as_principal'
  ) {
    if (scopes.some((policy) => policy.allowPrincipalNavigation?.() === true)) {
      principalOverrideSource = { kind: 'full_control', original: classification };
      classification = 'ordinary';
    } else if (target !== undefined && scopes.some((policy) => policy.isAllowedEndpoint?.(target, method) === true)) {
      principalOverrideSource = { kind: 'endpoint', original: classification, url: target, method };
      classification = 'ordinary';
    }
  }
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
  if (classification !== 'ordinary') return { classification };
  if (document.method !== 'GET' && scopes.some((policy) => policy.readOnly)) return { classification: 'read_only' };
  let admitted: 'ordinary' | 'site_busy' | 'blocked_address' = 'ordinary';
  for (const policy of scopes)
    if (admitted === 'ordinary' && policy.beforeNavigate)
      admitted = await policy.beforeNavigate(new URL(url), document);
  if (admitted === 'ordinary' && principalOverrideSource) {
    const stillAllowed =
      principalOverrideSource.kind === 'full_control'
        ? scopes.some((policy) => policy.allowPrincipalNavigation?.() === true)
        : scopes.some(
            (policy) =>
              policy.isAllowedEndpoint?.(principalOverrideSource.url, principalOverrideSource.method) === true,
          );
    if (!stillAllowed) return { classification: principalOverrideSource.original };
  }
  return admitted === 'ordinary' ? { classification: admitted, challengePostClaim } : { classification: admitted };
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

/** What page script sends, a beacon (`Ping`) included. */
const SCRIPT_REQUEST_TYPES = ['XHR', 'Fetch', 'Ping'] as const;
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

function refusedScriptRule(
  request: { method: string; url: string },
  admissions: Iterable<ApprovedPress> = [],
): ScriptRefusalRule | undefined {
  if (request.method.toUpperCase() === 'GET') return undefined;
  if (!URL.canParse(request.url)) return 'purchase_control';
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  if (paymentProcessorHost(host)) return 'purchase_control';
  const nav = classifyNavigationUrl(url.href, 'submission');
  if (nav === 'account_security' || nav === 'speaks_as_principal') return nav;
  if (!isPurchaseSubmissionUrl(url.href)) return undefined;
  for (const admission of admissions)
    if (admission.matches(url) && admission.classify(url) === 'purchase_control') return undefined;
  return 'purchase_control';
}

function matchesAllowedTakeoverEndpoint(
  rawUrl: string,
  method: string,
  allowed: readonly TakeoverAllowedEndpoint[],
): boolean {
  if (!allowed.length || !URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return false;
  }
  const upper = method.toUpperCase();
  return allowed.some(
    (entry) => entry.method === upper && entry.origin === parsed.origin && entry.pathname === parsed.pathname,
  );
}

/** A payment processor or security/speaking route is always refused; a purchase route only without an admission. */
export function refusedScriptRequest(
  request: { method: string; url: string },
  admissions: Iterable<ApprovedPress> = [],
): boolean {
  return refusedScriptRule(request, admissions) !== undefined;
}

// Every request type but Document: documents are decided, and stripped, at the document gate. These are
// the types Chrome's Fetch filter accepts (it refuses TextTrack, Prefetch, Manifest and others by name);
// Chrome files every other request under one of them, a text track as Media and a prefetch as Fetch.
const SUBRESOURCE_TYPES = [
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'XHR',
  'Fetch',
  'EventSource',
  'Ping',
  'CSPViolationReport',
  'Other',
] as const;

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

async function installNavigationGuard(page: Page): Promise<BrowserNavigationGuard> {
  let blocked: { readonly reason: NavigationRefusal; readonly cause?: BrowserStopCause } | undefined;
  const policies: BrowserNavigationPolicy[] = [];
  const submissionHolds = new Map<string, PlacedHold | undefined>();
  let takeoverScriptBlocking = false;
  let takeoverAllowAll = false;
  let takeoverAllowedEndpoints: readonly TakeoverAllowedEndpoint[] = [];
  let takeoverIsOverrideValid: (() => boolean) | undefined;
  let takeoverScriptRevocationEpoch = 0;
  let onTakeoverScriptRefused: ((refusal: TakeoverScriptRefusal) => void) | undefined;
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
  // The gate decides documents. While a sign-in scope asks, this session pauses the page's other
  // requests, never a document, to strip their Referer.
  const pageSession = await page.context().newCDPSession(page);
  pageSession.on('Fetch.requestPaused', (event) => {
    void pageSession
      .send('Fetch.continueRequest', { requestId: event.requestId, headers: withoutReferrer(event.request.headers) })
      .catch(() =>
        pageSession.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }),
      )
      .catch(() => undefined);
  });
  const { targetInfo } = await pageSession.send('Target.getTargetInfo');
  const unregister = gate.register(targetInfo.targetId, {
    capture() {
      const recordRefusal = captureBrowserDiagnosticRefusal(page);
      const isolatedCapture = isolatedDepth > 0;
      const scopes = [...policies];
      const holds = [...submissionHolds.values()];
      // Inside an operation, a free press's dialog admits its checkout origin's routes as the press did.
      const approved = approvedPressOn(page) ?? (scopes.length ? currentFreeDialog(page)?.admission : undefined);
      const pausedIn = generation;
      // A document between operations is judged by the page as it stood when the document paused.
      const pageUrl = page.url();
      const leased = leasedSite;
      const record = (classification: NavigationRefusal, cause?: BrowserStopCause): void => {
        if (!isolatedCapture && pausedIn === generation && blocked?.cause !== 'frames_unready') {
          blocked = { reason: classification, ...(cause ? { cause } : {}) };
        }
      };
      // A hold without a site refuses everything quietly; one with a site records what tried to leave it. The gate
      // asks about one request more than once, so each request's verdict is reached once.
      const verdicts = new WeakMap<HeldRequest, { readonly refused: boolean; readonly sited: boolean }>();
      const verdict = (request: HeldRequest): { readonly refused: boolean; readonly sited: boolean } => {
        let known = verdicts.get(request);
        if (!known) {
          known = evaluateSubmissionHolds(holds, request);
          verdicts.set(request, known);
        }
        return known;
      };
      const hold: CapturedHold | undefined = holds.length
        ? {
            refuses: (request) => verdict(request).refused,
            refused(request, resource) {
              if (!verdict(request).sited) return;
              recordRefusal('action', { url: request.url, method: request.method, resource }, 'origin_mismatch');
            },
          }
        : undefined;
      const takeoverObserver = onTakeoverScriptRefused;
      const capturedAllowAll = takeoverAllowAll;
      const allowedEndpoints = [...takeoverAllowedEndpoints];
      const capturedIsOverrideValid = takeoverIsOverrideValid;
      const capturedRevocationEpoch = takeoverScriptRevocationEpoch;
      const overrideStillValid = (): boolean =>
        takeoverScriptRevocationEpoch === capturedRevocationEpoch &&
        (capturedIsOverrideValid ? capturedIsOverrideValid() : true);
      const takeoverScriptHold: CapturedHold | undefined = takeoverScriptBlocking
        ? {
            refuses: (request) => {
              if (refusedScriptRule(request) === undefined) return false;
              if (!overrideStillValid()) return true;
              if (capturedAllowAll) return false;
              return !matchesAllowedTakeoverEndpoint(request.url, request.method, allowedEndpoints);
            },
            refused(request, resource) {
              const rule = refusedScriptRule(request) ?? 'purchase_control';
              recordRefusal('action', { url: request.url, method: request.method, resource }, rule);
              /* eslint-disable no-catch-all/no-catch-all -- observer callbacks must not disrupt refusal enforcement */
              try {
                takeoverObserver?.({ rule, method: request.method, url: request.url, resource });
              } catch {
                // no-op
              }
              /* eslint-enable no-catch-all/no-catch-all */
            },
          }
        : undefined;
      return {
        ...(hold ? { hold } : {}),
        ...(takeoverScriptHold ? { takeoverScriptHold } : {}),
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
            decision = await decideNavigation(document.url, document, scopes, approved, () =>
              decideIdleDocument(document.url, document, pageUrl, leased),
            );
            // eslint-disable-next-line no-catch-all/no-catch-all -- A decision that cannot complete refuses its request.
          } catch (_error) {
            decision = { classification: 'blocked_address' };
          }
          if (scopes.some((policy) => policy.isAborted?.())) {
            record('blocked_address');
            return { allow: false };
          }
          let classification = decision.classification;
          if (classification === 'ordinary' && decision.challengePostClaim) {
            const { policy, originPath } = decision.challengePostClaim;
            if (consumedChallengePostPolicies.has(policy) || policy.admitChallengePostOriginPath !== originPath) {
              classification = 'purchase_control';
            } else {
              consumedChallengePostPolicies.add(policy);
              policy.onChallengePostAdmitted?.();
            }
          }
          if (classification === 'ordinary' || document.url === 'about:blank') {
            // An operation's top-level document was admitted by its job's lease.
            if (classification === 'ordinary' && scopes.length && document.topLevel)
              leasedSite = registrableSite(document.url) ?? leasedSite;
            return scopes.some((policy) => policy.stripReferrer)
              ? { allow: true, headers: withoutReferrer(document.headers) }
              : { allow: true };
          }
          const docCause =
            classification === 'site_busy' || classification === 'read_only'
              ? undefined
              : defaultStopCause(classification, 'navigation');
          record(classification, docCause);
          recordRefusal(
            'document',
            { url: document.url, method: document.method, resource: 'document' },
            classification,
            docCause,
          );
          for (const policy of scopes) {
            /* eslint-disable no-catch-all/no-catch-all -- observer callbacks must not disrupt refusal enforcement */
            try {
              policy.onRefused?.(classification, document);
            } catch {
              // no-op
            }
            /* eslint-enable no-catch-all/no-catch-all */
          }
          return { allow: false };
        },
        refuse: () => {
          record('blocked_address', 'navigation_blocked');
          recordRefusal('document', undefined, 'blocked_address', 'navigation_blocked');
        },
      };
    },
  });
  // Script requests during an ordinary action, on the page and on every out-of-process frame, since a payment
  // frame sends its own. Their sessions are set up on the first action; outside every action's window nothing
  // pauses. Credential holds instead use the browser-level gate, which covers a new target's first request.
  const scriptSessions = new Set<CDPSession>();
  let actions = 0;
  let blockedNonGetScriptActions = 0;
  // Generations with an active `duringAction` window. Earlier generations' settle windows are drained before a
  // new generation opens, and refusals only set `blocked` when the current generation is the sole active window.
  const activeScriptGenerations = new Map<number, number>();
  // The checkouts whose own purchase routes the open windows admit, each counted by the windows admitting it.
  const admissions = new Map<ApprovedPress, number>();
  let covering: Promise<void> | undefined;
  // Each window that outlasts its action's return mapped to the generation that opened it.
  const settling = new Map<Promise<void>, number>();
  /** A closed page ends every wait. */
  const waitWhile = async (open: () => boolean, until: number): Promise<void> => {
    while (open() && !page.isClosed() && Date.now() < until)
      await sleep(Math.min(NAVIGATION_POLL_MS, until - Date.now()));
  };
  const pauseScripts = (session: CDPSession): Promise<unknown> =>
    session.send('Fetch.enable', {
      patterns: SCRIPT_REQUEST_TYPES.map((resourceType) => ({ requestStage: 'Request' as const, resourceType })),
    });
  const coverScripts = (): Promise<void> => {
    covering ??= coverPageTargets(page, async (session) => {
      session.on('Fetch.requestPaused', (event) => {
        // Target-level Fetch.enable preempts the browser-level document gate for XHR/Fetch/Ping while an action
        // window is open; enforce active submission holds (credential & payment destination holds) here as well.
        if (submissionHolds.size > 0) {
          let body: { readonly value: string | undefined } | undefined;
          const heldRequest: HeldRequest = {
            method: event.request.method,
            url: event.request.url,
            headers: event.request.headers,
            get body() {
              body ??= { value: extractHeldRequestBody(event.request) };
              return body.value;
            },
          };
          const result = evaluateSubmissionHolds([...submissionHolds.values()], heldRequest);
          if (result.refused) {
            if (result.sited) {
              captureBrowserDiagnosticRefusal(page)(
                'action',
                { url: event.request.url, method: event.request.method, resource: event.resourceType.toLowerCase() },
                'origin_mismatch',
              );
            }
            void session
              .send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
              .catch(() => undefined);
            return;
          }
        }
        // While a principal takeover owns this page, defer script interception to the browser-level
        // takeoverScriptHold so a leftover agent action-settle tail cannot silently swallow principal
        // requests or bypass live allowlists/expiry checks.
        if (takeoverScriptBlocking) {
          void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
          return;
        }
        const rule =
          refusedScriptRule(event.request, admissions.keys()) ??
          (blockedNonGetScriptActions > 0 && event.request.method.toUpperCase() !== 'GET'
            ? 'consent_control'
            : undefined);
        if (rule) {
          const cause: BrowserStopCause | undefined = rule === 'consent_control' ? undefined : 'script_request_blocked';
          if (
            isolatedDepth === 0 &&
            blocked?.cause !== 'frames_unready' &&
            activeScriptGenerations.size === 1 &&
            (activeScriptGenerations.get(generation) ?? 0) > 0
          ) {
            blocked = { reason: rule, ...(cause ? { cause } : {}) };
          }
          captureBrowserDiagnosticRefusal(page)(
            'action',
            { url: event.request.url, method: event.request.method, resource: event.resourceType.toLowerCase() },
            rule,
            cause,
          );
        }
        const answered = rule
          ? session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
          : session.send('Fetch.continueRequest', { requestId: event.requestId });
        void answered.catch(() => undefined);
      });
      session.once('close', () => scriptSessions.delete(session));
      scriptSessions.add(session);
      // A frame that appears during an action is checked from its setup on.
      if (actions > 0) await pauseScripts(session);
    }).catch((error: unknown) => {
      covering = undefined;
      throw error;
    });
    return covering;
  };
  page.once('close', () => {
    unregister();
    navigationGuards.delete(page);
    void pageSession.detach().catch(() => undefined);
  });
  let stripping = 0;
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
    setTakeoverScriptBlocking(enabled, options) {
      const nextAllowAll = enabled && options?.allowAll === true;
      const nextAllowed = enabled ? [...(options?.allowedEndpoints ?? [])] : [];
      const revoked =
        !enabled ||
        (takeoverAllowAll && !nextAllowAll) ||
        takeoverAllowedEndpoints.some(
          (prev) =>
            !nextAllowed.some(
              (next) => next.method === prev.method && next.origin === prev.origin && next.pathname === prev.pathname,
            ),
        );
      if (revoked) takeoverScriptRevocationEpoch += 1;
      takeoverScriptBlocking = enabled;
      takeoverAllowAll = nextAllowAll;
      takeoverAllowedEndpoints = nextAllowed;
      takeoverIsOverrideValid = enabled ? options?.isOverrideValid : undefined;
      onTakeoverScriptRefused = enabled ? options?.onRefused : undefined;
    },
    async runWithPolicy(scope, operation) {
      const outermost = !policies.length;
      const resetsGeneration = outermost && isolatedDepth === 0;
      if (resetsGeneration) {
        // A new operation starts clean, before readiness can report a frame it could not reach.
        blocked = undefined;
        ++generation;
      }
      if (scope.leasedSite !== undefined) leasedSite = scope.leasedSite;
      policies.push(scope);
      const strips = Boolean(scope.stripReferrer);
      try {
        if (strips && stripping++ === 0)
          await pageSession.send('Fetch.enable', {
            patterns: SUBRESOURCE_TYPES.map((resourceType) => ({ requestStage: 'Request' as const, resourceType })),
          });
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
        if (strips && --stripping === 0) await pageSession.send('Fetch.disable').catch(() => undefined);
        if (resetsGeneration) ++generation;
      }
    },
    async duringAction(budgetMs, action, options) {
      const deadline = Date.now() + budgetMs;
      await coverScripts();
      // Drain settle windows left over from an earlier operation so a delayed script POST from
      // an older action cannot collide with this operation's active generation or admissions.
      const priorSettling = (): Promise<void>[] =>
        [...settling.entries()].filter(([, gen]) => gen !== generation).map(([promise]) => promise);
      while (priorSettling().length && !page.isClosed() && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await Promise.race([Promise.all(priorSettling()), sleep(remaining)]);
      }
      const admission = options?.purchaseAdmission ?? currentFreeDialog(page)?.admission;
      if (admission) admissions.set(admission, (admissions.get(admission) ?? 0) + 1);
      const unadmit = (): void => {
        if (!admission) return;
        const count = (admissions.get(admission) ?? 1) - 1;
        if (count > 0) admissions.set(admission, count);
        else admissions.delete(admission);
      };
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
      // A session that cannot take the setting is closing with its target.
      const startedIn = generation;
      activeScriptGenerations.set(startedIn, (activeScriptGenerations.get(startedIn) ?? 0) + 1);
      if (options?.blockNonGetScripts) blockedNonGetScriptActions++;
      if (actions++ === 0)
        await Promise.all([...scriptSessions].map((session) => pauseScripts(session).catch(() => undefined)));
      const close = async (): Promise<void> => {
        unadmit();
        const remainingInGen = (activeScriptGenerations.get(startedIn) ?? 1) - 1;
        if (remainingInGen > 0) activeScriptGenerations.set(startedIn, remainingInGen);
        else activeScriptGenerations.delete(startedIn);
        if (options?.blockNonGetScripts) blockedNonGetScriptActions--;
        page.off('request', started);
        page.off('requestfailed', ended);
        page.off('requestfinished', ended);
        page.off('framenavigated', committed);
        if (--actions === 0)
          await Promise.all([...scriptSessions].map((session) => session.send('Fetch.disable').catch(() => undefined)));
      };
      let result: Awaited<ReturnType<typeof action>>;
      try {
        result = await action();
      } catch (error) {
        await close();
        throw error;
      }
      const done = Date.now();
      // Credential cleanup waits for a handler's pending token requests, bounded by this action's deadline.
      const pending = (): boolean => options?.waitForRequests === true && !replaced && requests.size > 0;
      // The caller goes on once every navigation the action started has committed or ended, and the page's
      // document was replaced or the action's requests have stayed quiet for a moment, at most until the settle ends.
      const busy = (): boolean =>
        !replaced &&
        (pending() ||
          (Date.now() < done + ACTION_SETTLE_MS &&
            (requests.size > 0 || Date.now() < Math.max(done, lastEnded) + NAVIGATION_START_MS)));
      await waitWhile(() => navigations.size > 0 || busy(), deadline);
      // The window itself stays open through the settle and until each navigation it saw commits or ends; an
      // action that starts meanwhile keeps the requests paused without a gap.
      const rest: Promise<void> = waitWhile(
        () => navigations.size > 0 || pending() || Date.now() < done + ACTION_SETTLE_MS,
        deadline,
      )
        .then(close)
        .catch(() => undefined)
        .finally(() => settling.delete(rest));
      settling.set(rest, startedIn);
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
