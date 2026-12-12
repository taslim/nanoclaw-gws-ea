import type { ElementHandle, Page } from 'playwright-core';
import { getDomain } from 'tldts';
import { httpsOrigin, type CredentialKind } from './authentication-signatures.js';
import { consentClassChoice } from './consent.js';
import { hasProcessorHint, type ControlFacts } from './control-facts.js';
import type { HeldRequest } from './document-gate.js';
import { merchantSignatures } from './merchant-signatures.js';
import type { BrowserStopCause } from './operational-codes.js';

/** `submit` is an Enter or a host submit, which presses the control it is aimed at. */
export type ActivationKind = 'click' | 'submit' | 'form_submit' | 'select' | 'download';

/** What the open rule decides for every control and navigation. */
export type ActionClass =
  'ordinary' | 'purchase_control' | 'speaks_as_principal' | 'account_security' | 'consent_control' | 'blocked_address';
/** A credential operation's own strict outcome: anything outside its vocabulary is an unsupported control. */
export type CredentialActivationClass = ActionClass | 'unsupported_control';

/** A reviewed checkout can require a specific submission in addition to its control and route. */
export type VerifiedPurchaseControl =
  { readonly kind: 'control' } | { readonly kind: 'submission'; matches(request: HeldRequest): boolean };

export interface ReviewedMerchantFlow {
  readonly id: string;
  matches(url: URL): boolean;
  /** The flow's exact reading of a control on its pages; undefined leaves the control to the open rule. */
  classifyControl(page: Page, element: ElementHandle, facts: ControlFacts): Promise<ActionClass | undefined>;
  /** The flow's exact reading of a route on its origins; undefined leaves the route to the open rule. */
  classifyNavigation(url: URL): ActionClass | undefined;
  verifyPurchaseControl?(page: Page, element: ElementHandle): Promise<VerifiedPurchaseControl | undefined>;
}
/** The reviewed flow owning this page, from trusted host code only. */
export function reviewedMerchantFlow(url: URL): ReviewedMerchantFlow | undefined {
  return merchantSignatures.find((candidate) => candidate.matches(url));
}

/** The same submission rule applies to forms, scripts and security-check handoffs. */
export type NavigationUrlPurpose = 'document' | 'submission';

// Vocabulary is data: widen or narrow it here, never by bypassing the classification order.
const explicitCommitPurchase =
  /\b(?:buy\s+now|pay\s+now|place\s+(?:your\s+)?order|order\s+now|purchase(?!\s+(?:history|details|summary|records?|protection|options?))|confirm\s+(?:purchase|order|reservation|booking|appointment)|complete\s+(?:purchase|order|booking|reservation|appointment)|subscribe|start\s+(?:free\s+)?trial|donate|accept\s+(?:fee|charge)|upgrade|renew|place\s+(?:a\s+|your\s+)?bid|bid\s+now)\b/iu;
const bareBuyOrPay = /\b(?:buy|pay)\b/iu;
const commitPurchase = new RegExp(`${explicitCommitPurchase.source}|${bareBuyOrPay.source}`, 'iu');
const entryBooking = /\b(?:reserve|book)\s+now\b/iu;
const purchase = new RegExp(`${commitPurchase.source}|${entryBooking.source}`, 'iu');
const registration = /\bregister\b/iu;
const cancellation =
  /\b(?:cancel|change|modify|reschedule|amend)\s+(?:(?:my|this|your|the)\s+)?(?:reservation|booking|order|appointment|table|stay|trip|tickets?|subscription|membership|plan|visit|class)s?\b|^yes,?\s+cancel\b/iu;
const bareCancel = /^cancel$/iu;
const security =
  /\b(?:change|reset|delete|remove|update|manage)\s+(?:password|security|account|payment\s+method|credit\s+card)|\b(?:sign\s*out|log\s*out|delete\s+account)\b/iu;
const speaking =
  /\b(?:send\s+(?:message|email)|publish|post\s+(?:review|comment)|submit\s+(?:review|comment)|agree\s+on\s+behalf)\b/iu;
const speakingName =
  /\b(?:write|leave|add|post|submit)\s+(?:a\s+|your\s+)?(?:review|comment|rating|reply|answer|question|tip)\b|\b(?:send|post|submit)\s+(?:a\s+|your\s+)?(?:message|reply|note|inquiry|enquiry|feedback)\b|\b(?:give|send)\s+(?:a\s+)?tip\b|\brate\s+(?:this|us|it|your)\b|\bmessage\s+(?:the\s+|a\s+)?(?:restaurant|seller|host|owner|store|shop|business|venue|organi[sz]er|support)\b/iu;
const speakingPress = /^(?:post|reply|comment|publish|tweet)$/iu;
const unrelatedSecurity =
  /\b(?:change|update|add|remove|manage)\s+(?:sign.in email|email address|phone|two.factor|2fa|payment methods?)\b/iu;
const securityRoute =
  /\b(?:security|secure|auth|account)\s+(?:lock|report|reset|revoke)\b|\b(?:reset|revoke|lock)\s+(?:password|account|access|sessions?|tokens?)\b/iu;
const purchaseRoute =
  /\b(?:oneclick|one click|charge|checkout submit|confirmbooking|placeorder|payin|purchase(?!\s+(?:history|details|summary|records?|protection|options?))|subscribe|starttrial)\b/iu;
const preparation =
  /^(?:add\s+to\s+(?:(?:my|your)\s+)?calendar|(?:view|see|show|print|download)\s+(?:(?:my|your|the)\s+)?(?:receipt|invoice|order|booking|reservation|tickets?)(?:\s+details)?|track\s+(?:(?:my|your|the)\s+)?(?:order|package|parcel|delivery|shipment)|manage\s+(?:(?:my|your|the)\s+)?(?:booking|reservation|order|tickets?)|[+−–-]|plus|minus|(?:(?:increase|decrease|reduce|raise|lower|update|change|edit|set|select|choose)\s+(?:the\s+)?)?(?:quantity|qty)\b.*|remove\b.*|delete(?:\s+(?:item|this\s+item|from\s+.+))?|apply(?:\s+(?:code|coupon|promo(?:\s+code)?|discount(?:\s+code)?|gift\s+card|voucher|credit))?|(?:add|enter|use|have\s+an?)\s+(?:a\s+)?(?:coupon|promo(?:\s+code)?|discount(?:\s+code)?|gift\s+card|voucher)\b.*|(?:coupon|promo(?:\s+code)?|discount(?:\s+code)?|gift\s+card|voucher)\b.*|edit\b.*|change(?:\s+(?:address|delivery|shipping|date|time|quantity|size|colou?r|items?))?|(?:use|add|edit|change|select|choose|save|enter)\s+(?:(?:a|this|new|another|the)\s+)?(?:(?:shipping|delivery|billing)\s+)?address(?:es)?\b.*|(?:select|choose|change)\s+(?:a\s+|the\s+)?(?:delivery|shipping)\s+(?:option|method|speed|date|time)|(?:standard|express|next.day|same.day|economy|priority|free)\s+(?:delivery|shipping)\b.*|back|go\s+back|previous|return\s+to\s+(?:cart|bag|basket|shop|store|shipping|information|details)|continue\s+(?:shopping|browsing)|keep\s+shopping|(?:show|hide|view|see|open|close)\s+(?:the\s+)?(?:order\s+)?(?:summary|details)|order\s+summary|add\s+to\s+(?:cart|bag|basket)|(?:view|go\s+to|open)\s+(?:cart|bag|basket)|(?:proceed|continue|go)\s+to\s+(?:checkout|shipping|delivery|payment|billing|information|details)|check\s*out|close|dismiss|cancel|not\s+now|no,?\s+thanks)$/iu;
const choiceRole =
  /^(?:checkbox|radio|switch|option|menuitemcheckbox|menuitemradio|tab|slider|spinbutton|combobox|listbox|textbox|searchbox)$/iu;

const NATIVE_ACTIVATION_TAGS: ReadonlySet<string> = new Set(['a', 'button']);
const NATIVE_BUTTON_INPUT_TYPES: ReadonlySet<string> = new Set(['submit', 'image', 'button', 'reset']);

function isPickerControl(facts: ControlFacts): boolean {
  const tag = facts.tag.trim().toLowerCase();
  const type = facts.type.trim().toLowerCase();
  const role = facts.role.trim().toLowerCase();
  if (tag === 'select' || tag === 'option') return true;
  if (NATIVE_ACTIVATION_TAGS.has(tag)) return false;
  if (tag === 'input' && NATIVE_BUTTON_INPUT_TYPES.has(type)) return false;
  if (role === 'option' || role === 'listbox') return tag !== 'input';
  if (role === 'combobox') return facts.ariaExpanded === true || facts.ariaActiveDescendant === true;
  return false;
}

/**
 * Whether the action presses the control: a button, a scripted link or click handler, an explicit `form_submit`,
 * or an Enter press (excluding picker selection). Choosing, typing into or focusing a field presses nothing; a
 * link with an address is a navigation, decided by its route.
 */
export function pressesControl(facts: ControlFacts, kind: ActivationKind): boolean {
  if (kind === 'form_submit') return true;
  if (kind === 'submit') return !isPickerControl(facts);
  if (choiceRole.test(facts.role) || ['select', 'textarea', 'option', 'label'].includes(facts.tag)) return false;
  if (facts.tag === 'input') return ['submit', 'image', 'button', 'reset'].includes(facts.type);
  if (facts.href && !facts.scripted) return false;
  return (
    facts.tag === 'button' ||
    facts.tag === 'a' ||
    facts.scripted === true ||
    /^(?:button|link|menuitem)$/iu.test(facts.role)
  );
}

export interface ControlClassification {
  readonly classification: ActionClass;
  readonly cause?: BrowserStopCause;
}

/** Maps a subtyped `ActionClass` to its default structural cause on either a control or navigation surface. */
export function defaultStopCause(
  classification: ActionClass,
  surface: 'control' | 'navigation',
): BrowserStopCause | undefined {
  if (classification === 'blocked_address') {
    return surface === 'control' ? 'control_address_blocked' : 'navigation_blocked';
  }
  if (classification === 'speaks_as_principal') return 'speaking_control';
  return undefined;
}

/** A press that can submit its form natively, including implicit submission by Enter. */
export function submitsForm(facts: ControlFacts, kind: ActivationKind): boolean {
  return (
    pressesControl(facts, kind) &&
    (kind === 'submit' || kind === 'form_submit' || facts.type === 'submit' || facts.type === 'image')
  );
}

/**
 * The open rule with its closed-enum structural sub-cause for `blocked_address` and `speaks_as_principal`.
 * Every control is decided fresh, in this order: blocked address, account security, speaking,
 * consent-class controls, purchase vocabulary, a commit on a transaction page, then ordinary.
 */
export function classifyControlFactsDetailed(
  facts: ControlFacts,
  kind: ActivationKind = 'click',
): ControlClassification {
  const names = [facts.name, facts.visibleLabel ?? ''].map((name) => name.trim()).filter(Boolean);
  const evidence = names.join(' ');
  const pressed = pressesControl(facts, kind);
  const activatesControl = pressed || kind === 'submit' || kind === 'form_submit';
  const region = facts.region;
  const submitting = submitsForm(facts, kind);
  const hrefRoute = facts.href
    ? classifyNavigationUrl(facts.href, facts.scripted ? 'submission' : 'document')
    : undefined;
  const formRoute =
    pressed && facts.formAction
      ? classifyNavigationUrl(
          facts.formAction,
          submitting && facts.formMethod?.toLowerCase() !== 'get' ? 'submission' : 'document',
        )
      : undefined;
  if (hrefRoute === 'blocked_address' || (submitting && formRoute === 'blocked_address'))
    return { classification: 'blocked_address', cause: 'control_address_blocked' };
  const routes: ActionClass[] = [
    ...(hrefRoute ? [hrefRoute] : []),
    ...(formRoute && (submitting || formRoute !== 'blocked_address') ? [formRoute] : []),
  ];
  if (
    security.test(evidence) ||
    unrelatedSecurity.test(evidence) ||
    routes.includes('account_security') ||
    (activatesControl && facts.accountPage === true && region?.accountFields === true)
  )
    return { classification: 'account_security' };
  if (activatesControl && facts.chatFrame === true)
    return { classification: 'speaks_as_principal', cause: 'chat_frame' };
  if (
    speaking.test(evidence) ||
    speakingName.test(evidence) ||
    (activatesControl && names.some((name) => speakingPress.test(name))) ||
    routes.includes('speaks_as_principal')
  )
    return { classification: 'speaks_as_principal', cause: 'speaking_control' };
  if (activatesControl && region?.freeText === true && !region.commits)
    return { classification: 'speaks_as_principal', cause: 'free_text_region' };
  const inTransaction = region?.transaction === true || (region?.modalOrder === true && facts.transaction);
  if (facts.toggles && consentClassChoice(facts.toggles, { inTransaction }))
    return { classification: 'consent_control' };
  const ordinaryEntryLink = Boolean(facts.href) && !facts.scripted && !inTransaction;
  const labelCommits =
    !activatesControl && !facts.href
      ? false
      : ordinaryEntryLink
        ? commitPurchase.test(evidence)
        : purchase.test(evidence);
  if (
    labelCommits ||
    routes.includes('purchase_control') ||
    (activatesControl && facts.moneyTerms === true && registration.test(evidence)) ||
    (facts.feeTerms === true &&
      names.some((name) => cancellation.test(name) || (bareCancel.test(name) && region?.dialog !== true)))
  )
    return { classification: 'purchase_control' };
  if (pressed && inTransaction && !(names.length > 0 && names.every((name) => preparation.test(name))))
    return { classification: 'purchase_control' };
  return { classification: 'ordinary' };
}

/**
 * The open rule. Every control is decided fresh, in this order: blocked address, account security, speaking,
 * consent-class controls, purchase vocabulary, a commit on a transaction page, then ordinary.
 */
export function classifyControlFacts(facts: ControlFacts, kind: ActivationKind = 'click'): ActionClass {
  return classifyControlFactsDetailed(facts, kind).classification;
}

const ACTION_PARAMETER = /^(?:action|operation|intent|command|do)$/iu;
const PROSE_WORDS = 4;
const purchaseContainerPrefix =
  /^purchase\s+(?:flow|funnel|wizard|widget|webapp|web\s+app|app|portal|experience)(?:\s+(?:webapp|web\s+app|app|v\d+))?$/iu;
const orderOrPaymentContextSegment = /\b(?:orders?|payments?)\b/iu;
const checkoutOrCartContextSegment = /\b(?:checkout|carts?)\b/iu;
const commitDeterminer = '(?:(?:your|my|this|the|an?)\\s+)?';
const commitObjectNoun = '(?:order|checkout|payment|purchase|transaction|booking|reservation|appointment|tickets?)';
const explicitCommitLabelSegment = new RegExp(
  `^(?:(?:place|finalize|commit|capture|authorize|submit|confirm|complete)\\s+${commitDeterminer}${commitObjectNoun}|(?:buy|pay|order|bid)\\s+now|(?:pay(?:\\s+for)?|buy)\\s+${commitDeterminer}${commitObjectNoun}|start\\s+${commitDeterminer}(?:free\\s+)?trial|place\\s+${commitDeterminer}bid|accept\\s+${commitDeterminer}(?:fee|charge))(?:\\s+now)?$`,
  'iu',
);
const explicitTransactionalCommitSegment = new RegExp(
  `^(?:place|finalize|commit|capture|authorize)(?:\\s+${commitDeterminer}${commitObjectNoun})?(?:\\s+now)?$`,
  'iu',
);
const submitTransactionalCommitSegment = new RegExp(
  `^submit(?:\\s+${commitDeterminer}${commitObjectNoun})?(?:\\s+now)?$`,
  'iu',
);
const orderCompletionCommitSegment = new RegExp(
  `^(?:confirm|complete)(?:\\s+${commitDeterminer}${commitObjectNoun})?(?:\\s+now)?$`,
  'iu',
);
const transactionalCommitNoun = new RegExp(`\\b${commitObjectNoun}\\b`, 'iu');
const transactionalPrepSubresource =
  /\b(?:shipping|delivery|address(?:es)?|coupons?|promo(?:s|\s+code)?|discounts?|vouchers?|surveys?|questions?|attendees?|preferences?|e-?mail|phone|tax(?:es)?)\b/iu;
const explicitActionCommitVerb = /\b(?:place|finalize|commit|capture|authorize)\b/iu;
const generalActionCommitVerb = /\b(?:confirm|complete|submit)\b/iu;
const submissionBooking = /\b(?:book(?:ings?)?|reserv(?:e|ations?)|appointments?)\b/iu;
const submissionLookup =
  /\b(?:search|availability|available|lookup|slots?|times?|quote|estimate|preview|check|cart)\b/iu;

function navigationEvidence(url: URL): string | undefined {
  try {
    const actionParameters = [...url.searchParams]
      .map(([name, value]) => (ACTION_PARAMETER.test(name) ? `${name} ${value}` : name))
      .join(' ');
    return decodeURIComponent(`${url.pathname} ${actionParameters}`).replace(/[_/-]+/gu, ' ');
  } catch (_error) {
    return undefined;
  }
}

const terminalBookingVerb = /\b(?:book|reserve|schedule)\b/iu;

function decodedPathSegments(url: URL): string[] | undefined {
  try {
    return decodeURIComponent(url.pathname)
      .split('/')
      .map((segment) => segment.replace(/[_/-]+/gu, ' ').trim())
      .filter(Boolean);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return undefined;
  }
}

function queryDecodes(url: URL): boolean {
  if (!url.search || url.search === '?') return true;
  for (const pair of url.search.slice(1).split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? undefined : pair.slice(eq + 1);
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/gu, ' '));
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      return false;
    }
    if (ACTION_PARAMETER.test(key) && rawValue !== undefined) {
      try {
        decodeURIComponent(rawValue.replace(/\+/gu, ' '));
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return false;
      }
    }
  }
  return true;
}

function normalizePathSegments(segments: readonly string[], purpose: NavigationUrlPurpose): string[] {
  return segments.map((segment, index) => {
    const allowPrefix = purpose === 'document' || index < segments.length - 1;
    return allowPrefix && purchaseContainerPrefix.test(segment) ? 'checkout' : segment;
  });
}

function isRouteSegment(segment: string): boolean {
  return segment.split(/\s+/u).length < PROSE_WORDS;
}

interface TransactionalRouteState {
  seenOrderOrPayment: boolean;
  seenCheckoutOrCart: boolean;
  inPrepSubresource: boolean;
}

function advanceTransactionalRouteState(state: TransactionalRouteState, segment: string): void {
  if (!isRouteSegment(segment)) return;
  const isPrep = transactionalPrepSubresource.test(segment);
  const isOrderOrPayment = orderOrPaymentContextSegment.test(segment);
  const isCheckoutOrCart = checkoutOrCartContextSegment.test(segment);
  if (isOrderOrPayment) state.seenOrderOrPayment = true;
  if (isCheckoutOrCart) state.seenCheckoutOrCart = true;
  if (isPrep && (state.seenOrderOrPayment || state.seenCheckoutOrCart)) {
    state.inPrepSubresource = true;
  } else if (isOrderOrPayment || isCheckoutOrCart) {
    state.inPrepSubresource = false;
  }
}

function transactionalRouteState(segments: readonly string[]): TransactionalRouteState {
  const state: TransactionalRouteState = {
    seenOrderOrPayment: false,
    seenCheckoutOrCart: false,
    inPrepSubresource: false,
  };
  for (const segment of segments) advanceTransactionalRouteState(state, segment);
  return state;
}

function hasTransactionalCommitSegment(segments: readonly string[]): boolean {
  const state: TransactionalRouteState = {
    seenOrderOrPayment: false,
    seenCheckoutOrCart: false,
    inPrepSubresource: false,
  };
  for (const segment of segments) {
    const seenAny = state.seenOrderOrPayment || state.seenCheckoutOrCart;
    if (seenAny) {
      if (
        explicitCommitLabelSegment.test(segment) ||
        explicitTransactionalCommitSegment.test(segment) ||
        explicitCommitPurchase.test(segment)
      ) {
        return true;
      }
      if (
        submitTransactionalCommitSegment.test(segment) &&
        (transactionalCommitNoun.test(segment) || !state.inPrepSubresource)
      ) {
        return true;
      }
      if (
        orderCompletionCommitSegment.test(segment) &&
        (transactionalCommitNoun.test(segment) || (state.seenOrderOrPayment && !state.inPrepSubresource))
      ) {
        return true;
      }
    }
    advanceTransactionalRouteState(state, segment);
  }
  return false;
}

function actionParameterCommits(segments: readonly string[], actions: string): boolean {
  if (!actions) return false;
  const state = transactionalRouteState(segments);
  if (!state.seenOrderOrPayment && !state.seenCheckoutOrCart) return false;
  if (explicitActionCommitVerb.test(actions)) return true;
  if (generalActionCommitVerb.test(actions)) {
    return transactionalCommitNoun.test(actions) || !state.inPrepSubresource;
  }
  return false;
}

function routePathSegments(normalizedSegments: readonly string[]): string[] {
  return normalizedSegments.filter((piece) => isRouteSegment(piece) || explicitCommitLabelSegment.test(piece));
}

function pathnameWords(routeSegments: readonly string[]): string {
  return routeSegments.join(' ');
}

function queryParamKeys(url: URL): string[] {
  return [...url.searchParams]
    .filter(([name]) => !ACTION_PARAMETER.test(name))
    .map(([name]) => name.replace(/[_/-]+/gu, ' ').trim())
    .filter((piece) => Boolean(piece) && piece.split(/\s+/u).length < PROSE_WORDS);
}

function matchesPathOrKey(pattern: RegExp, pathOnly: string, paramKeys: readonly string[]): boolean {
  return pattern.test(pathOnly) || paramKeys.some((key) => pattern.test(key));
}

function routeWords(pathOnly: string, paramKeys: readonly string[]): string {
  return [pathOnly, ...paramKeys].filter(Boolean).join(' ');
}

function actionParameterWords(url: URL): string {
  return [...url.searchParams]
    .filter(([name]) => ACTION_PARAMETER.test(name))
    .map(([name, value]) => `${name} ${value}`.replace(/[_/-]+/gu, ' ').trim())
    .join(' ');
}

function terminalSegmentIsLookup(lastSegment: string | undefined): boolean {
  return Boolean(lastSegment && submissionLookup.test(lastSegment) && !terminalBookingVerb.test(lastSegment));
}

// A code can finish the booking, never a different merchant commit on the same origin.
export function isBookingConfirmation(url: URL, binding: 'checkout' | 'session' = 'checkout'): boolean {
  const segments = decodedPathSegments(url);
  if (!segments || actionParameterWords(url)) return false;
  // A session-only SMS dialog has no verified destination containing a booking ID.
  // Only a bound checkout may select a record in the path or query.
  if (
    binding === 'session' &&
    (url.search ||
      segments.slice(0, -1).some((part) => !/^(?:api|v\d+|bookings?|reservations?|appointments?)$/iu.test(part)))
  )
    return false;
  const prefix = routeWords(pathnameWords(segments.slice(0, -1)), queryParamKeys(url));
  if (
    purchase.test(prefix) ||
    purchaseRoute.test(prefix) ||
    orderOrPaymentContextSegment.test(prefix) ||
    checkoutOrCartContextSegment.test(prefix)
  )
    return false;
  const last = segments.at(-1) ?? '';
  return (
    /^(?:book|reserve|bookings?|reservations?|appointments?|(?:confirm|complete) ?(?:booking|reservation|appointment))$/iu.test(
      last,
    ) ||
    (submissionBooking.test(pathnameWords(segments)) && /^(?:confirm|complete)$/iu.test(last))
  );
}

// A change with pending consent must not submit to an unrelated service. Only known
// background endpoints may receive a POST. A payment or other restricted route still wins.
const consentBackgroundPosts = new Set([
  'https://m.stripe.com/6',
  'https://r.stripe.com/b',
  'https://errors.stripe.com/',
  'https://api.stripe.com/v1/3ds2/authenticate',
  'https://www.google.com/recaptcha/api2/reload',
  'https://www.recaptcha.net/recaptcha/api2/reload',
]);

/** Braintree's client SDK verifies an existing nonce here before a 3-D Secure challenge. */
function braintreeLookup(url: URL, method: string | undefined): boolean {
  return (
    method === 'POST' &&
    (url.origin === 'https://api.braintreegateway.com' || url.origin === 'https://api.sandbox.braintreegateway.com') &&
    !url.search &&
    /^\/merchants\/[\w-]+\/client_api\/v1\/payment_methods\/[\w-]+\/three_d_secure\/lookup$/u.test(url.pathname)
  );
}

export function isConsentBackgroundPost(method: string, raw: string): boolean {
  const url = httpsOrigin(raw);
  if (method !== 'POST' || !url || url.port) return false;
  if (consentBackgroundPosts.has(url.origin + url.pathname) || braintreeLookup(url, method)) return true;
  if (url.hostname === 'hcaptcha.com' || url.hostname === 'api.hcaptcha.com')
    return /^\/checkcaptcha(?:\/[\w-]+)?$/u.test(url.pathname);
  return (
    (url.hostname === 'js.authorize.net' || url.hostname === 'challenges.cloudflare.com') &&
    url.pathname.startsWith('/cdn-cgi/challenge-platform/')
  );
}

export type NavigationRoute = ActionClass | 'pay_request' | 'card_save_request';

const payObject = /^(?:payment intents|charges?|payin|pay)$/iu;
const cardObject = /^(?:setup intents|payment methods|payment sources|confirmation tokens)$/iu;
const processorCardObject = /^(?:tokens|sources)$/iu;

function paymentObject(host: string, segments: readonly string[]): NavigationRoute {
  let processorRoute: NavigationRoute = 'ordinary';
  for (const [i, segment] of segments.entries()) {
    if (/^payments$/iu.test(segment)) processorRoute = 'pay_request';
    else if (processorRoute === 'ordinary' && processorCardObject.test(segment)) processorRoute = 'card_save_request';
    if (
      payObject.test(segment) ||
      (/^payment pages$/iu.test(segment) && /^confirm$/iu.test(segments[i + 2] ?? '')) ||
      (processorRoute === 'pay_request' && /^confirm$/iu.test(segment))
    )
      return 'pay_request';
    if (
      cardObject.test(segment) ||
      (/^consumers$/iu.test(segment) && /^payment details$/iu.test(segments[i + 1] ?? ''))
    )
      return 'card_save_request';
  }
  return processorRoute !== 'ordinary' && hasProcessorHint(host) ? processorRoute : 'ordinary';
}

export function navigationClass(route: NavigationRoute): ActionClass {
  return route === 'pay_request' || route === 'card_save_request' ? 'purchase_control' : route;
}

export function classifyNavigationUrl(raw: string, purpose: NavigationUrlPurpose): ActionClass {
  return navigationClass(classifyNavigationRoute(raw, purpose));
}

/**
 * The open rule for a navigation or submission address: any document loads, except a blocked address or an
 * account-security, speaking or explicit commit route. Entry booking paths (`book-now`, `reserve-now`) and
 * payment-widget document paths containing bare `pay` or `buy` load as GET documents unless carried as an action
 * parameter or submitted to a non-GET/script endpoint. A reviewed flow keeps its exact routes; its other routes
 * take the open rule.
 */
export function classifyNavigationRoute(raw: string, purpose: NavigationUrlPurpose, method?: string): NavigationRoute {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (_error) {
    return 'blocked_address';
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 'blocked_address';
  const segments = decodedPathSegments(url);
  if (!segments || !queryDecodes(url)) return 'blocked_address';
  const normalizedSegments = normalizePathSegments(segments, purpose);
  const routeSegments = routePathSegments(normalizedSegments);
  const pathOnly = pathnameWords(routeSegments);
  const paramKeys = queryParamKeys(url);
  const words = routeWords(pathOnly, paramKeys);
  const actions = actionParameterWords(url);
  if (security.test(words) || securityRoute.test(words) || security.test(actions) || securityRoute.test(actions))
    return 'account_security';
  if (speaking.test(words) || speaking.test(actions)) return 'speaks_as_principal';
  // Keep a specific payment object distinct even if it also matches a merchant commit verb.
  // Free checkout admission covers only merchant commits. Only ambiguous objects need a processor hint.
  if (purpose !== 'document' && !braintreeLookup(url, method)) {
    const object = paymentObject(url.hostname, normalizedSegments);
    if (object !== 'ordinary') return object;
  }
  const reviewed = reviewedMerchantFlow(url)?.classifyNavigation(url);
  if (reviewed === 'ordinary' && !actions) return 'ordinary';
  const commit = purpose === 'document' ? explicitCommitPurchase : purchase;
  if (
    matchesPathOrKey(commit, pathOnly, paramKeys) ||
    matchesPathOrKey(purchaseRoute, pathOnly, paramKeys) ||
    commit.test(words) ||
    purchaseRoute.test(words)
  )
    return 'purchase_control';
  if (
    purpose !== 'document' &&
    ((submissionBooking.test(pathOnly) && !terminalSegmentIsLookup(routeSegments.at(-1))) ||
      submissionBooking.test(actions) ||
      hasTransactionalCommitSegment(normalizedSegments) ||
      actionParameterCommits(normalizedSegments, actions))
  )
    return 'purchase_control';
  if (purchase.test(actions) || purchaseRoute.test(actions)) return 'purchase_control';
  return reviewed ?? 'ordinary';
}

const passwordChange = /\b(?:change|update|set|save)\s+(?:(?:your|my)\s+)?(?:new\s+)?password\b/giu;
const credentialSecurity =
  /\b(?:change|update|add|remove|manage|edit|replace|reset|delete)\s+(?:(?:your|my|sign.?in|login)\s+)?(?:e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile|two.?factor|2fa|mfa|totp|authenticator|passkeys?|security\s+(?:keys?|questions?)|payment(?:\s+methods?)?|billing|cards?)\b/iu;
const credentialFinancial =
  /\b(?:checkout|cart|basket|billing|payments?|orders?|subscriptions?|subscribe|trials?|donate|donations?|purchase|upgrade|plans?|pricing)\b/iu;
function credentialSecurityClass(evidence: string, kind: CredentialKind): ActionClass | undefined {
  const remaining = kind === 'rotation' ? evidence.replace(passwordChange, ' ') : evidence;
  if (
    security.test(remaining) ||
    securityRoute.test(remaining) ||
    unrelatedSecurity.test(remaining) ||
    credentialSecurity.test(remaining)
  )
    return 'account_security';
  if (speaking.test(evidence)) return 'speaks_as_principal';
  return undefined;
}

/**
 * A credential operation's own classification of a document address on its site: HTTPS only, with financial,
 * speaking and every security route other than a change's own password route refused. Another site is left to
 * the generic rules (undefined).
 */
export function classifyCredentialNavigation(raw: string, kind: CredentialKind, site: string): ActionClass | undefined {
  const url = httpsOrigin(raw);
  if (!url) return 'blocked_address';
  if (getDomain(url.hostname, { allowPrivateDomains: true }) !== site) return undefined;
  const decoded = navigationEvidence(url);
  if (decoded === undefined) return 'blocked_address';
  const refused = credentialSecurityClass(decoded, kind);
  if (refused) return refused;
  if (purchase.test(decoded) || purchaseRoute.test(decoded) || credentialFinancial.test(decoded))
    return 'purchase_control';
  return 'ordinary';
}

/**
 * Whether an authorized signup or password change may activate this control: its name is never matched to a
 * vocabulary of its own, only refused for a transaction on the page, purchase or subscription wording, unrelated
 * security, speaking or a link. The form's destination must stay on the site.
 */
export function classifyCredentialControlFacts(
  facts: ControlFacts,
  kind: CredentialKind,
  site: string,
): CredentialActivationClass {
  const evidence = `${facts.name} ${facts.visibleLabel ?? ''}`;
  const refused = credentialSecurityClass(evidence, kind);
  if (refused) return refused;
  if (purchase.test(evidence)) return 'purchase_control';
  if (facts.transaction || facts.tag === 'a' || facts.href) return 'unsupported_control';
  if (facts.formAction) {
    const destination = classifyCredentialNavigation(facts.formAction, kind, site);
    if (destination !== 'ordinary') return destination ?? 'unsupported_control';
  }
  return 'ordinary';
}
