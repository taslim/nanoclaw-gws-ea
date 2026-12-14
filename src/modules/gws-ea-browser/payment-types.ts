import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { BrowserErrandMandate } from './errands.js';
import type { BrowserJudgeVerdict, PinnedHandleSnapshot, TargetBox } from './judge.js';
import type { BrowserRef } from './observe.js';
import type { PaymentRecurringTerms } from './payment-provider.js';

export const PAYMENT_FLOW_ID = 'errand-payment-v1';
export const PAYMENT_CARD_LIFE_MS = 10 * 60_000;
export const ERRAND_PAYMENT_ORIGIN_LINE = 'Opened from a browser errand you started.';
/** to: principal */
export const BROWSER_HOLD_SETTLED_LINE = 'This browser hold has already been settled.';

export interface DeclaredPaymentSummary {
  readonly merchant: string;
  readonly total: string;
  readonly totalMinor: number;
  readonly currency: string;
  readonly items: readonly string[];
  readonly recurring?: PaymentRecurringTerms;
  readonly cancellationTerms?: string;
}

export interface PaymentEntryFacts {
  readonly kind: 'card_form' | 'steering_token' | 'saved_card' | 'free_booking';
  readonly providerId?: string;
  readonly merchantAccountId?: string;
  readonly recurring?: PaymentRecurringTerms;
}

export interface PaymentFacts {
  readonly flowId?: string;
  readonly site: string;
  readonly origin: string;
  readonly merchant: string;
  readonly currency: string;
  readonly totalMinor: number;
  readonly dueNowMinor: number;
  readonly items: readonly string[];
  readonly cancellationTerms?: string;
  readonly controlLabel: string;
  readonly targetRef?: BrowserRef;
  readonly pinnedTargetDigest?: PinnedHandleSnapshot;
  readonly controlEpoch?: number;
  readonly mandateRevision?: number;
  readonly platform?: string;
  readonly paymentEntry?: PaymentEntryFacts;
  readonly watchId?: string;
}

export interface PaymentBounds {
  readonly deliveryWindow?: { readonly start: string; readonly end: string };
  readonly neededBy?: string;
  readonly principalTimeZone?: string;
  readonly watchMaxTotalMinor?: number;
  readonly watchCurrency?: string;
}

export interface ResolvedPaymentAuthorizationTerms {
  readonly amountMinor: number;
  readonly currency: string;
  readonly recurring?: PaymentRecurringTerms;
}

const SUPPORTED_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const CURRENCY_PRECISIONS = new Map<string, number>();

export function currencyExponent(currency: string): number | undefined {
  const code = currency.toUpperCase();
  if (!SUPPORTED_CURRENCIES.has(code)) return undefined;
  let precision = CURRENCY_PRECISIONS.get(code);
  if (precision === undefined) {
    precision = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions()
      .maximumFractionDigits;
    if (precision === undefined) return undefined;
    CURRENCY_PRECISIONS.set(code, precision);
  }
  return precision;
}

/** Convert exact major units into integer minor units without rounding. */
export function amountToMinor(value: string | number, currency: string): number | undefined {
  const precision = currencyExponent(currency);
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(String(value).trim());
  if (precision === undefined || !match) return undefined;
  const fraction = match[2] ?? '';
  if (/[^0]/u.test(fraction.slice(precision))) return undefined;
  const minor = Number(match[1]) * 10 ** precision + Number(fraction.slice(0, precision).padEnd(precision, '0'));
  return Number.isSafeInteger(minor) && minor >= 0 ? minor : undefined;
}

export function formatMoney(minor: number, currency: string): string {
  const code = currency.toUpperCase();
  const precision = currencyExponent(code);
  if (precision === undefined) throw new RangeError(`Unsupported currency ${currency}`);
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(minor / 10 ** precision);
}

/** A repeating charge's cadence as the principal reads it: "every month", "every 2 weeks". */
export function recurringCadence(recurring: PaymentRecurringTerms): string {
  return recurring.intervalCount === 1
    ? `every ${recurring.interval}`
    : `every ${recurring.intervalCount} ${recurring.interval}s`;
}

/**
 * Extracts positive authorization terms from stored `PaymentFacts`.
 * Returns undefined for zero/negative amounts or unsupported currencies.
 */
export function resolvedPaymentTerms(facts: PaymentFacts): ResolvedPaymentAuthorizationTerms | undefined {
  const code = facts.currency.toUpperCase();
  if (currencyExponent(code) === undefined) return undefined;
  if (!Number.isSafeInteger(facts.totalMinor) || facts.totalMinor <= 0) return undefined;
  const recurring = facts.paymentEntry?.recurring;
  return {
    amountMinor: facts.totalMinor,
    currency: code,
    ...(recurring ? { recurring } : {}),
  };
}

function parseTargetBox(raw: unknown): TargetBox | null | undefined {
  if (raw === null) return null;
  if (
    !isRecord(raw) ||
    typeof raw.x !== 'number' ||
    typeof raw.y !== 'number' ||
    typeof raw.width !== 'number' ||
    typeof raw.height !== 'number' ||
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height)
  ) {
    return undefined;
  }
  return { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
}

export function parsePinnedHandleSnapshot(raw: unknown): PinnedHandleSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.navigationEpoch !== 'number' ||
    !Number.isFinite(raw.navigationEpoch) ||
    typeof raw.documentLoaderId !== 'string' ||
    typeof raw.frameUrl !== 'string' ||
    typeof raw.tag !== 'string' ||
    typeof raw.role !== 'string' ||
    typeof raw.accessibleName !== 'string' ||
    typeof raw.href !== 'string' ||
    typeof raw.formAction !== 'string' ||
    typeof raw.textContentHash !== 'string' ||
    typeof raw.digest !== 'string'
  ) {
    return undefined;
  }
  const box = parseTargetBox(raw.box);
  if (box === undefined) return undefined;
  return {
    navigationEpoch: raw.navigationEpoch,
    documentLoaderId: raw.documentLoaderId,
    frameUrl: raw.frameUrl,
    tag: raw.tag,
    role: raw.role,
    accessibleName: raw.accessibleName,
    href: raw.href,
    formAction: raw.formAction,
    textContentHash: raw.textContentHash,
    box,
    digest: raw.digest,
  };
}

/** Normalizes serialized `PaymentFacts` rows in `gws_ea_browser_payment_intents`. */
export function parseStoredPaymentFacts(raw: string): PaymentFacts | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(parsed) || typeof parsed.site !== 'string' || typeof parsed.origin !== 'string') return undefined;
  const generic = isRecord(parsed.generic) ? parsed.generic : undefined;
  const rawItems = Array.isArray(parsed.items)
    ? parsed.items
        .map((item) =>
          typeof item === 'string' ? item : isRecord(item) && typeof item.title === 'string' ? item.title : '',
        )
        .filter(Boolean)
    : [];
  const genericItems =
    generic && Array.isArray(generic.items)
      ? generic.items.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
  const items = rawItems.length > 0 ? rawItems : genericItems;
  const rawEntry = isRecord(parsed.paymentEntry)
    ? parsed.paymentEntry
    : generic && isRecord(generic.paymentEntry)
      ? generic.paymentEntry
      : undefined;
  const entryKind = rawEntry?.kind;
  const paymentEntry: PaymentEntryFacts | undefined =
    entryKind === 'card_form' ||
    entryKind === 'steering_token' ||
    entryKind === 'saved_card' ||
    entryKind === 'free_booking'
      ? {
          kind: entryKind,
          ...(typeof rawEntry?.providerId === 'string' ? { providerId: rawEntry.providerId } : {}),
          ...(typeof rawEntry?.merchantAccountId === 'string' ? { merchantAccountId: rawEntry.merchantAccountId } : {}),
          ...(isRecord(rawEntry?.recurring) &&
          (rawEntry.recurring.interval === 'day' ||
            rawEntry.recurring.interval === 'week' ||
            rawEntry.recurring.interval === 'month' ||
            rawEntry.recurring.interval === 'year') &&
          typeof rawEntry.recurring.intervalCount === 'number'
            ? {
                recurring: {
                  interval: rawEntry.recurring.interval,
                  intervalCount: rawEntry.recurring.intervalCount,
                },
              }
            : {}),
        }
      : undefined;
  const control = isRecord(parsed.control) ? parsed.control : undefined;
  const controlLabel =
    typeof parsed.controlLabel === 'string'
      ? parsed.controlLabel
      : typeof control?.label === 'string'
        ? control.label
        : 'Pay';
  const currency = typeof parsed.currency === 'string' ? parsed.currency.toUpperCase() : '';
  const totalMinor = typeof parsed.totalMinor === 'number' ? parsed.totalMinor : 0;
  const dueNowMinor = typeof parsed.dueNowMinor === 'number' ? parsed.dueNowMinor : totalMinor;
  const platform =
    typeof parsed.platform === 'string'
      ? parsed.platform
      : typeof generic?.platform === 'string'
        ? generic.platform
        : undefined;
  const cancellationTerms = typeof parsed.cancellationTerms === 'string' ? parsed.cancellationTerms : undefined;
  const pinnedTargetDigest = parsePinnedHandleSnapshot(parsed.pinnedTargetDigest);
  return {
    ...(typeof parsed.flowId === 'string' ? { flowId: parsed.flowId } : {}),
    site: parsed.site,
    origin: parsed.origin,
    merchant: typeof parsed.merchant === 'string' && parsed.merchant.trim() ? parsed.merchant.trim() : parsed.site,
    currency,
    totalMinor,
    dueNowMinor,
    items,
    ...(cancellationTerms ? { cancellationTerms } : {}),
    controlLabel,
    ...(isRecord(parsed.targetRef) &&
    typeof parsed.targetRef.ref === 'string' &&
    typeof parsed.targetRef.generation === 'number'
      ? { targetRef: { ref: parsed.targetRef.ref, generation: parsed.targetRef.generation } }
      : {}),
    ...(pinnedTargetDigest ? { pinnedTargetDigest } : {}),
    ...(typeof parsed.controlEpoch === 'number' ? { controlEpoch: parsed.controlEpoch } : {}),
    ...(typeof parsed.mandateRevision === 'number' ? { mandateRevision: parsed.mandateRevision } : {}),
    ...(platform ? { platform } : {}),
    ...(paymentEntry ? { paymentEntry } : {}),
    ...(typeof parsed.watchId === 'string' ? { watchId: parsed.watchId } : {}),
  };
}

/** Validates the browser agent's declared `pay.summary` object. */
export function parseDeclaredPaymentSummary(raw: unknown): DeclaredPaymentSummary {
  if (!isRecord(raw)) throw invalidArgs('summary must be an object describing merchant, total, currency, and items.');
  const allowed = new Set(['merchant', 'total', 'currency', 'items', 'recurring', 'cancellation_terms']);
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    throw invalidArgs('Unknown pay summary field.');
  }
  const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
  if (!merchant || merchant.length > 160) {
    throw invalidArgs('summary.merchant must be a non-empty string up to 160 characters.');
  }
  const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/u.test(currency) || currencyExponent(currency) === undefined) {
    throw invalidArgs('summary.currency must be a supported 3-letter ISO-4217 currency code.');
  }
  const totalRaw = typeof raw.total === 'string' ? raw.total.trim() : '';
  const totalMinor = amountToMinor(totalRaw, currency);
  if (totalMinor === undefined) {
    throw invalidArgs(`summary.total must be a non-negative decimal amount matching ${currency} precision.`);
  }
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 20) {
    throw invalidArgs('summary.items must be a non-empty array of 1 to 20 item descriptions.');
  }
  const items: string[] = [];
  for (const entry of raw.items) {
    if (typeof entry !== 'string' || !entry.trim() || entry.trim().length > 120) {
      throw invalidArgs('Each summary.items entry must be a non-empty string up to 120 characters.');
    }
    items.push(entry.trim());
  }
  let recurring: PaymentRecurringTerms | undefined;
  if (raw.recurring !== undefined) {
    if (!isRecord(raw.recurring)) throw invalidArgs('summary.recurring must be an object.');
    const recKeys = new Set(['interval', 'interval_count']);
    if (Object.keys(raw.recurring).some((key) => !recKeys.has(key))) {
      throw invalidArgs('Unknown summary.recurring field.');
    }
    const interval = raw.recurring.interval;
    if (interval !== 'day' && interval !== 'week' && interval !== 'month' && interval !== 'year') {
      throw invalidArgs('summary.recurring.interval must be day, week, month, or year.');
    }
    const intervalCount = raw.recurring.interval_count === undefined ? 1 : raw.recurring.interval_count;
    if (
      typeof intervalCount !== 'number' ||
      !Number.isInteger(intervalCount) ||
      intervalCount < 1 ||
      intervalCount > 365
    ) {
      throw invalidArgs('summary.recurring.interval_count must be an integer between 1 and 365.');
    }
    recurring = { interval, intervalCount };
  }
  let cancellationTerms: string | undefined;
  if (raw.cancellation_terms !== undefined) {
    if (typeof raw.cancellation_terms !== 'string' || raw.cancellation_terms.length > 500) {
      throw invalidArgs('summary.cancellation_terms must be a string up to 500 characters.');
    }
    if (raw.cancellation_terms.trim()) cancellationTerms = raw.cancellation_terms.trim();
  }
  return {
    merchant,
    total: totalRaw,
    totalMinor,
    currency,
    items,
    ...(recurring ? { recurring } : {}),
    ...(cancellationTerms ? { cancellationTerms } : {}),
  };
}

/**
 * Deterministic check verifying a payment amount against an errand's spend mandate (`none` or `up_to` cap).
 */
export function checkSpendMandateAllowance(
  mandate: BrowserErrandMandate,
  expected: { readonly currency: string; readonly totalMinor: number; readonly totalText?: string },
): { readonly ok: true } | { readonly ok: false; readonly reason: 'spend_forbidden'; readonly detail: string } {
  if (mandate.spend.mode === 'none') {
    return { ok: false, reason: 'spend_forbidden', detail: PAY_MESSAGES.spendForbiddenShort };
  }
  if (mandate.spend.mode === 'up_to') {
    const currency = expected.currency.toUpperCase();
    const capCurrency = mandate.spend.currency.toUpperCase();
    if (currency !== capCurrency || expected.totalMinor > mandate.spend.maxMinor) {
      const display =
        expected.totalText ??
        (currencyExponent(currency) !== undefined
          ? formatMoney(expected.totalMinor, currency)
          : String(expected.totalMinor));
      return {
        ok: false,
        reason: 'spend_forbidden',
        detail: PAY_MESSAGES.spendCeilingExceeded(display, currency, mandate.spend.maxMinor, capCurrency),
      };
    }
  }
  return { ok: true };
}

const UNAMBIGUOUS_CURRENCY_SYMBOLS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['€', new Set(['EUR'])],
  ['£', new Set(['GBP'])],
  ['₦', new Set(['NGN'])],
  ['¥', new Set(['JPY', 'CNY'])],
  ['₹', new Set(['INR'])],
  ['₩', new Set(['KRW'])],
];

const NON_DOLLAR_CURRENCIES: ReadonlySet<string> = new Set([
  'EUR',
  'GBP',
  'NGN',
  'JPY',
  'CNY',
  'INR',
  'KRW',
  'CHF',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
  'ZAR',
]);

function detectConflictingCurrencyHint(visibleTotal: string, expectedCurrency: string): string | undefined {
  for (const [symbol, allowed] of UNAMBIGUOUS_CURRENCY_SYMBOLS) {
    if (visibleTotal.includes(symbol) && !allowed.has(expectedCurrency)) return symbol;
  }
  if (visibleTotal.includes('$') && NON_DOLLAR_CURRENCIES.has(expectedCurrency)) return '$';
  for (const match of visibleTotal.matchAll(/\b([A-Z]{3})\b/gu)) {
    const code = match[1];
    if (code && SUPPORTED_CURRENCIES.has(code) && code !== expectedCurrency) return code;
  }
  return undefined;
}

function parseVisibleTotalMinor(visibleTotal: string, currency: string): number | undefined {
  const precision = currencyExponent(currency);
  if (precision === undefined) return undefined;
  const match = /\d(?:[\d.,\s\u00A0']*\d)?/u.exec(visibleTotal);
  if (!match) return undefined;
  const token = match[0].replace(/[\s\u00A0']/gu, '');
  const dotIdx = token.lastIndexOf('.');
  const commaIdx = token.lastIndexOf(',');

  let normalized: string;
  if (dotIdx !== -1 && commaIdx !== -1) {
    if (commaIdx > dotIdx) {
      // European format: 1.234,50 -> 1234.50
      normalized = `${token.slice(0, commaIdx).replace(/[.,]/gu, '')}.${token.slice(commaIdx + 1)}`;
    } else {
      // US/UK format: 1,234.50 -> 1234.50
      normalized = `${token.slice(0, dotIdx).replace(/[.,]/gu, '')}.${token.slice(dotIdx + 1)}`;
    }
  } else if (commaIdx !== -1) {
    const parts = token.split(',');
    const head = parts[0] ?? '';
    const tail = parts[parts.length - 1] ?? '';
    const looksLikeSingleGroupThousands = parts.length === 2 && tail.length === 3 && /^[1-9]\d{0,2}$/u.test(head);
    // Reject ambiguous single-comma 3-digit totals (e.g. "1,234 KWD") on 3-decimal currencies.
    if (precision === 3 && looksLikeSingleGroupThousands) {
      return undefined;
    }
    const isThousandsGrouping = parts.length > 2 || (looksLikeSingleGroupThousands && precision !== 3);
    normalized = isThousandsGrouping ? parts.join('') : `${parts.slice(0, -1).join('')}.${tail}`;
  } else if (dotIdx !== -1) {
    const parts = token.split('.');
    const head = parts[0] ?? '';
    const tail = parts[parts.length - 1] ?? '';
    const looksLikeSingleGroupThousands = parts.length === 2 && tail.length === 3 && /^[1-9]\d{0,2}$/u.test(head);
    // Reject ambiguous single-dot 3-digit totals (e.g. "1.000 EUR", "1.234 KWD") on decimal currencies,
    // while allowing unambiguous values like "1234.500 EUR" or "0.234 KWD".
    if (precision !== 0 && looksLikeSingleGroupThousands) {
      return undefined;
    }
    const isThousandsGrouping = parts.length > 2 || (precision === 0 && looksLikeSingleGroupThousands);
    normalized = isThousandsGrouping ? parts.join('') : `${parts.slice(0, -1).join('')}.${tail}`;
  } else {
    normalized = token;
  }
  return amountToMinor(normalized, currency);
}

/**
 * Deterministic check verifying a judge verdict's structured payment fields against declared/approved terms.
 * Fails closed on missing verdicts, unparseable visible totals, currency mismatches, total increases,
 * and undisclosed recurring subscriptions.
 */
export function checkPaymentVerdictAlignment(
  verdict: BrowserJudgeVerdict | undefined,
  expected: {
    readonly currency: string;
    readonly totalMinor: number;
    readonly recurring?: PaymentRecurringTerms;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (!verdict) {
    return {
      ok: false,
      reason: 'judge_unavailable',
      detail: 'Checkout visual verification did not return a structured verdict.',
    };
  }
  if (verdict.recurring_terms_visible === true && !expected.recurring) {
    return {
      ok: false,
      reason: 'recurring_terms_drift',
      detail: 'Checkout shows recurring billing terms that were not declared or approved.',
    };
  }
  const expectedCurrency = expected.currency.toUpperCase();
  const visibleCurrency =
    typeof verdict.visible_currency === 'string' ? verdict.visible_currency.trim().toUpperCase() : '';
  if (/^[A-Z]{3}$/u.test(visibleCurrency) && visibleCurrency !== expectedCurrency) {
    return {
      ok: false,
      reason: 'currency_drift',
      detail: `Checkout currency (${visibleCurrency}) does not match declared currency (${expectedCurrency}).`,
    };
  }
  const visibleTotal = typeof verdict.visible_total === 'string' ? verdict.visible_total.trim() : '';
  if (!visibleTotal) {
    return {
      ok: false,
      reason: 'unparseable_total',
      detail: `Checkout visual verification did not report a readable total for ${expectedCurrency}.`,
    };
  }
  const conflicting = detectConflictingCurrencyHint(visibleTotal, expectedCurrency);
  if (conflicting) {
    return {
      ok: false,
      reason: 'currency_drift',
      detail: `Checkout total (${visibleTotal}) uses ${conflicting}, which does not match declared currency (${expectedCurrency}).`,
    };
  }
  const parsedMinor = parseVisibleTotalMinor(visibleTotal, expectedCurrency);
  if (parsedMinor === undefined) {
    return {
      ok: false,
      reason: 'unparseable_total',
      detail: `Checkout total (${visibleTotal}) could not be parsed for ${expectedCurrency}.`,
    };
  }
  if (parsedMinor > expected.totalMinor) {
    return {
      ok: false,
      reason: 'total_increased',
      detail: `Checkout total (${visibleTotal}) exceeds declared/approved total (${formatMoney(expected.totalMinor, expectedCurrency)} ${expectedCurrency}).`,
    };
  }
  return { ok: true };
}

/**
 * Reader-tagged messages returned to the sealed `browser` agent from the `pay` flow.
 * to: browser
 */
export const PAY_MESSAGES = {
  liveErrandRequired: 'Payments require a live browser errand session.',
  noLiveErrand: 'No live browser errand exists for this payment.',
  browserUnavailable: 'Browser is unavailable.',
  principalApprovalRequired: 'Principal approval is required before charging or committing.',
  isoTimestampExpected: 'Expected an ISO-8601 date or timestamp.',
  unknownField: 'Unknown pay field.',
  invalidOperation: 'pay operation must be commit or reconcile.',
  reconcileRequiresAttempt: 'pay reconcile requires attempt_id.',
  invalidTargetRef: 'target must be a current element ref from observe.',
  attemptIdOnlyOnReconcile: 'attempt_id is only allowed when operation is reconcile.',
  invalidDeliveryWindow: 'delivery_window must have start and end calendar dates.',
  invertedDeliveryWindow: 'delivery_window.start must not be after delivery_window.end.',
  approvalNotHeld: 'Payment approval could not be held.',
  paymentNoLongerActive: 'Payment request is no longer active.',
  spendForbiddenDetail:
    'This errand forbids spending (spend mode is none). Collect payment instructions or ask the principal via request_principal.',
  spendForbiddenShort: 'This errand forbids spending.',
  effectUnknownDetail:
    'A previous action or manual takeover may already have submitted an order; confirm outcome before paying.',
  reconciliationRequiredDetail: 'Observe the page and call exit_reconciliation before attempting payment.',
  insecureCheckoutDetail: 'Payments require a public HTTPS checkout page.',
  unallowlistedTargetFrame: 'Target payment control sits on an unallowlisted frame origin.',
  unallowlistedCardFrame: 'Card input fields were detected on an unallowlisted third-party frame.',
  screenshotUnavailable: 'Could not safely capture the live checkout viewport for verification.',
  judgeVetoFallback: 'Checkout screenshot did not match the declared payment summary.',
  judgeEscalateFallback: 'Checkout requires principal confirmation.',
  noPaymentSurface:
    'No allowlisted card form or Link payment surface was found on this checkout. Ask the principal via request_principal (takeover or decide).',
  commitIdRequired: 'A payment intent identifier is required.',
  watchSiteMismatch: 'Checkout page does not match the approved availability watch site or booking mode.',
  watchTermsOverBounds:
    'Discovered checkout terms exceed the approved availability watch bounds; ask the principal via request_principal.',
  watchCalendarBlocked: 'Principal calendar has a conflict or is unavailable for the watched window.',
  spendCeilingExceeded(declaredTotal: string, declaredCurrency: string, capMinor: number, capCurrency: string): string {
    return `Declared total ${declaredTotal} ${declaredCurrency} exceeds the errand spend ceiling (${formatMoney(capMinor, capCurrency)} ${capCurrency}). Ask the principal via request_principal.`;
  },
  errandStateChanged(reason: string): string {
    return `Errand state changed while verifying checkout (${reason}).`;
  },
} as const;
