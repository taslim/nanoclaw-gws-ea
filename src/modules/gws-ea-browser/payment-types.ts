import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { BrowserErrandMandate } from './errands.js';
import type { BrowserJudgeVerdict, PinnedHandleSnapshot, TargetBox } from './judge.js';
import type { BrowserRef } from './observe.js';
import type { PaymentRecurringTerms } from './payment-provider.js';
import type { BoundPaymentSurface } from './payment-submit.js';

export const PAYMENT_APPROVAL_TTL_MS = 30 * 60_000;
export const ERRAND_PAYMENT_ORIGIN_LINE = 'Opened from a browser errand you started.';
/** to: principal */
export const BROWSER_HOLD_SETTLED_LINE = 'This browser hold has already been settled.';

export interface DeclaredPaymentSummary {
  readonly merchant: string;
  readonly total: string;
  readonly totalMinor: number;
  readonly currency: string;
  readonly items: readonly string[];
  /** The payment method the page already shows as selected, when the site is to charge that. */
  readonly paymentMethod?: string;
  readonly recurring?: PaymentRecurringTerms;
  readonly cancellationTerms?: string;
}

export interface PaymentEntryFacts {
  readonly kind: BoundPaymentSurface['kind'];
  readonly paymentMethod?: string;
  readonly merchantAccountId?: string;
  readonly recurring?: PaymentRecurringTerms;
}

export interface PaymentFacts {
  readonly site: string;
  readonly origin: string;
  readonly merchant: string;
  readonly currency: string;
  readonly totalMinor: number;
  readonly items: readonly string[];
  readonly cancellationTerms?: string;
  readonly controlLabel: string;
  readonly targetRef?: BrowserRef;
  readonly pinnedTargetDigest?: PinnedHandleSnapshot;
  readonly controlEpoch?: number;
  readonly platform?: string;
  readonly paymentEntry?: PaymentEntryFacts;
  readonly watchId?: string;
  /** The total could not be read back from the page, and the card said so. */
  readonly totalUnverified?: true;
  /** A higher labelled total the page already showed when the principal approved. */
  readonly higherTotalMinor?: number;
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
 * Returns undefined for an unsupported currency, or for a credential that would be issued for nothing.
 */
export function resolvedPaymentTerms(facts: PaymentFacts): ResolvedPaymentAuthorizationTerms | undefined {
  const code = facts.currency.toUpperCase();
  if (currencyExponent(code) === undefined) return undefined;
  if (!Number.isSafeInteger(facts.totalMinor) || facts.totalMinor < 0) return undefined;
  if (facts.totalMinor === 0 && facts.paymentEntry?.kind !== 'on_file') return undefined;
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
    entryKind === 'card_form' || entryKind === 'steering_token' || entryKind === 'on_file'
      ? {
          kind: entryKind,
          ...(typeof rawEntry?.paymentMethod === 'string' ? { paymentMethod: rawEntry.paymentMethod } : {}),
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
  const platform =
    typeof parsed.platform === 'string'
      ? parsed.platform
      : typeof generic?.platform === 'string'
        ? generic.platform
        : undefined;
  const cancellationTerms = typeof parsed.cancellationTerms === 'string' ? parsed.cancellationTerms : undefined;
  const pinnedTargetDigest = parsePinnedHandleSnapshot(parsed.pinnedTargetDigest);
  return {
    site: parsed.site,
    origin: parsed.origin,
    merchant: typeof parsed.merchant === 'string' && parsed.merchant.trim() ? parsed.merchant.trim() : parsed.site,
    currency,
    totalMinor,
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
    ...(platform ? { platform } : {}),
    ...(paymentEntry ? { paymentEntry } : {}),
    ...(typeof parsed.watchId === 'string' ? { watchId: parsed.watchId } : {}),
    ...(parsed.totalUnverified === true ? { totalUnverified: true as const } : {}),
    ...(typeof parsed.higherTotalMinor === 'number' ? { higherTotalMinor: parsed.higherTotalMinor } : {}),
  };
}

/** Validates the browser agent's declared `pay.summary` object. */
export function parseDeclaredPaymentSummary(raw: unknown): DeclaredPaymentSummary {
  if (!isRecord(raw)) throw invalidArgs('summary must be an object describing merchant, total, currency, and items.');
  const allowed = new Set([
    'merchant',
    'total',
    'currency',
    'items',
    'payment_method',
    'recurring',
    'cancellation_terms',
  ]);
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
  let paymentMethod: string | undefined;
  if (raw.payment_method !== undefined) {
    paymentMethod = typeof raw.payment_method === 'string' ? raw.payment_method.trim() : '';
    if (!paymentMethod || paymentMethod.length > 160) {
      throw invalidArgs('summary.payment_method must be a non-empty string up to 160 characters.');
    }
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
    ...(paymentMethod ? { paymentMethod } : {}),
    ...(recurring ? { recurring } : {}),
    ...(cancellationTerms ? { cancellationTerms } : {}),
  };
}

/** What the card tells the principal when a charge goes past the limit they set. Their approval still decides. */
export function overSpendLimitNote(
  mandate: BrowserErrandMandate,
  charge: { readonly currency: string; readonly totalMinor: number },
): string | undefined {
  if (mandate.spend.mode !== 'up_to') return undefined;
  const limitCurrency = mandate.spend.currency.toUpperCase();
  if (charge.currency.toUpperCase() === limitCurrency && charge.totalMinor <= mandate.spend.maxMinor) return undefined;
  return `This is over the ${formatMoney(mandate.spend.maxMinor, limitCurrency)} ${limitCurrency} limit you set.`;
}

const UNAMBIGUOUS_CURRENCY_SYMBOLS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['€', new Set(['EUR'])],
  ['£', new Set(['GBP'])],
  ['₦', new Set(['NGN'])],
  ['¥', new Set(['JPY', 'CNY'])],
  ['₹', new Set(['INR'])],
  ['₩', new Set(['KRW'])],
];

/** Dollar signs that name their country. Another prefix names no currency the host can match. */
const DOLLAR_PREFIXES: Readonly<Record<string, string>> = {
  US: 'USD',
  C: 'CAD',
  CA: 'CAD',
  A: 'AUD',
  AU: 'AUD',
  NZ: 'NZD',
  HK: 'HKD',
  S: 'SGD',
  SG: 'SGD',
  NT: 'TWD',
  MX: 'MXN',
  R: 'BRL',
};

const currencySymbol = (currency: string): string | undefined =>
  new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
    .formatToParts(0)
    .find(({ type }) => type === 'currency')?.value;

function detectConflictingCurrencyHint(visibleTotal: string, expectedCurrency: string): string | undefined {
  for (const [symbol, allowed] of UNAMBIGUOUS_CURRENCY_SYMBOLS) {
    if (visibleTotal.includes(symbol) && !allowed.has(expectedCurrency)) return symbol;
  }
  for (const [symbol] of visibleTotal.matchAll(/(?![$€£₦¥₹₩])\p{Sc}/gu)) {
    if (symbol !== currencySymbol(expectedCurrency)) return symbol;
  }
  const [marked, country] = /\b([A-Z]{1,2})\$/u.exec(visibleTotal) ?? [];
  if (marked && country && DOLLAR_PREFIXES[country] !== expectedCurrency) return marked;
  if (visibleTotal.includes('$') && !currencySymbol(expectedCurrency)?.endsWith('$')) return '$';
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

// A thousands group may be set off by a space, so "1 250,00" is one number and never 250,00.
const NUMBER = String.raw`\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d+)?(?!\d)|\d(?:[\d.,'\u00A0\u202F]*\d)?`;
const MONEY_PATTERN = new RegExp(
  String.raw`(?:(?:\b[A-Z]{1,2})?\p{Sc}|\b[A-Z]{3})\s?(${NUMBER})(?:\s?[A-Z]{3}\b)?|(${NUMBER})\s?(?:\p{Sc}|[A-Z]{3}\b)`,
  'gu',
);

/** Every sum of money in the text, in minor units. One that is unreadable or in another currency is undefined. */
function sumsIn(
  text: string,
  currency: string,
): { readonly minor: number | undefined; readonly otherCurrency: string | undefined; readonly label: string }[] {
  let end = 0;
  return [...text.matchAll(MONEY_PATTERN)].map((match) => {
    const label = text.slice(end, match.index);
    end = match.index + match[0].length;
    const otherCurrency = detectConflictingCurrencyHint(match[0], currency.toUpperCase());
    const minor = otherCurrency ? undefined : parseVisibleTotalMinor(match[1] ?? match[2] ?? '', currency);
    return { minor, otherCurrency, label };
  });
}

const TOTAL_LABEL =
  /(?<!sub[\s-]?)\b(?:total|totale|totaal|gesamt\w*|summe|montant|importe|amount|due|to\s+pay|pay|charged?)\b(?:(?!\b(?:before|excluding|excl|savings|saved)\b)[^\d\n]){0,40}\n?[^\d\n]{0,10}$/iu;

/** A number with cents, or one that ends its line, as on a page that names its currency elsewhere. */
const BARE_AMOUNT = /(?<![\d.,])\d[\d.,]*(?:(?<=[.,]\d{2})(?![\d.,])|(?=[ \t]*$))/gmu;

export interface TotalReading {
  readonly totalVerified: boolean;
  readonly higherTotalMinor?: number;
}

/** Whether the page's text labels this sum, and nothing above it, as what will be paid. An item price is no such proof. */
function readTotal(
  text: string,
  expected: { readonly currency: string; readonly totalMinor: number },
): TotalReading & { readonly otherCurrency?: string } {
  const totals = sumsIn(text, expected.currency).filter(({ label }) => TOTAL_LABEL.test(label));
  const sums = totals.map(({ minor }) => minor);
  const highest = Math.max(...sums.map((minor) => minor ?? 0));
  // Totals shown only in another currency mean the charge is in that one, not that this one cannot be read.
  const otherCurrency = sums.some((minor) => minor !== undefined)
    ? undefined
    : totals.find((total) => total.otherCurrency)?.otherCurrency;
  return {
    // A free booking rarely prints a zero, so only a paid one has to show its total.
    totalVerified:
      !sums.includes(undefined) &&
      highest <= expected.totalMinor &&
      (expected.totalMinor === 0 ? !labelsBareAmount(text) : sums.includes(expected.totalMinor)),
    ...(highest > expected.totalMinor ? { higherTotalMinor: highest } : {}),
    ...(otherCurrency ? { otherCurrency } : {}),
  };
}

function labelsBareAmount(text: string): boolean {
  const numbers = text.replace(NOT_A_PRICE, ' ');
  return [...numbers.matchAll(BARE_AMOUNT)].some(
    ({ 0: amount, index }) => /[1-9]/u.test(amount) && TOTAL_LABEL.test(numbers.slice(Math.max(0, index - 80), index)),
  );
}

const RENEWS =
  /\b(?:renew\w*|recurring|subscri\w+|daily|weekly|(?:bi-?|semi-?)?(?:monthly|weekly|annual\w*)|yearly|quarterly|fortnightly|(?:per|every|each) (?:\w+ )?(?:days?|weeks?|months?|quarters?|years?)|a (?:day|week|month|quarter|year))\b|\/\s*(?:day|week|wk|month|mo|year|yr)\b/iu;
const CADENCE: Readonly<Record<PaymentRecurringTerms['interval'], readonly [unit: string, adverb: string]>> = {
  day: ['days?', 'daily'],
  week: ['(?:weeks?|wk)', 'weekly'],
  month: ['(?:months?|mo)', 'monthly'],
  year: ['(?:years?|yr)', '(?:yearly|annual|annually)'],
};
const NAMES_A_RHYTHM =
  /\b(?:days?|daily|weeks?|wk|months?|mo|years?|yr|yearly|annual\w*|\w*(?:weekly|monthly)|quarter\w*|fortnight\w*|once|twice|times?|bi|semi|other)\b/iu;
const ADDS_TO_ORDER =
  /\b(?:add|adding|include|upgrade|protect\w*|insur\w*|warranty|tip|donat\w*|join|member\w*|trial|another|again|already|duplicate|plus)\b|%/iu;

const GOES_AHEAD =
  /\b(?:orders?|pay\w*|purchase|buy|book(?:ing)?|reserv\w+|check\s?out|charged?|confirm\w*|proceed|continue|submit|place|sure)\b/iu;
const UNDOES = /(?<!\b(?:cannot|not|never) |n['’]t )\b(?:cancel|delete|remove|replace|discard|leave|change|lose)\b/iu;
/**
 * A sentence of terms, such as "You can cancel until Friday". Within another sentence, or without the limit, it could
 * be the very thing being asked.
 */
const STATES_TERMS =
  /(?<=^|[.!?\n]\s*)you (?:can|may) (?:cancel|change)(?: (?:it|this|your \w+))? (?:within|until|up to|any ?time|at any time|later|for free)\b/giu;
/** Numbers that are plainly no price: a card's last digits, a date, a time, or a count of people or things. */
const NOT_A_PRICE = new RegExp(
  [
    String.raw`(?:\bending(?:\s+in)?|[•*]{2,})\s*\d{4}\b`,
    String.raw`\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+20\d{2})?\b`,
    String.raw`(?<![\d.,])\d{1,2}(?::\d{2}(?:\s?[ap]m)?|\s?[ap]m)\b`,
    String.raw`(?<![\d.,])\d{1,2}[^\S\n]+(?:guests?|people|persons?|adults?|children|tickets?|seats?|items?|nights?|hours?)\b`,
  ].join('|'),
  'giu',
);

/** The question with the approved rhythm taken out, so that any other one left in it shows. */
function withoutCadence(question: string, { interval, intervalCount }: PaymentRecurringTerms): string {
  const [unit, adverb] = CADENCE[interval];
  const approved =
    intervalCount === 1
      ? `\\b(?:per|every|each|a)\\s+(?:1\\s+)?${unit}\\b|/\\s*${unit}\\b|(?<![\\w-])${adverb}\\b`
      : `\\bevery\\s+${intervalCount}\\s+${unit}\\b`;
  return question.replace(new RegExp(approved, 'giu'), ' ');
}

/** Whether every number in the question is either the approved charge or plainly not a price. */
function namesOnlyTheCharge(
  question: string,
  charge: { readonly totalMinor: number; readonly currency: string },
): boolean {
  const rest = question.replace(MONEY_PATTERN, ' ').replace(NOT_A_PRICE, ' ');
  const sums = sumsIn(question, charge.currency);
  // The same sum named twice may be two charges.
  return !/\p{Nd}/u.test(rest) && sums.length <= 1 && sums.every(({ minor }) => minor === charge.totalMinor);
}

/** Whether a site's own "are you sure" asks for the charge the principal approved and nothing else. */
export function asksOnlyForCharge(
  question: string,
  charge: { readonly totalMinor: number; readonly currency: string; readonly recurring?: PaymentRecurringTerms },
): boolean {
  const asked = question.replace(STATES_TERMS, ' ');
  if (!GOES_AHEAD.test(asked) || UNDOES.test(asked) || ADDS_TO_ORDER.test(question)) return false;
  if (!charge.recurring) return !RENEWS.test(question) && namesOnlyTheCharge(question, charge);
  const rest = withoutCadence(question, charge.recurring);
  return !NAMES_A_RHYTHM.test(rest) && namesOnlyTheCharge(rest, charge);
}

type PaymentVerdictAlignment =
  ({ readonly ok: true } & TotalReading) | { readonly ok: false; readonly reason: string; readonly detail: string };

/**
 * Checks a judge verdict's structured payment fields against declared or approved terms. A missing verdict, another
 * currency, a higher total or undeclared recurring billing fails. The page's own text stands in for a total the judge could
 * not read, and reports any higher total it labels. A total found in neither is unverified.
 */
export function checkPaymentVerdictAlignment(
  verdict: BrowserJudgeVerdict | undefined,
  expected: {
    readonly currency: string;
    readonly totalMinor: number;
    readonly recurring?: PaymentRecurringTerms;
  },
  pageText = '',
): PaymentVerdictAlignment {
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
  const drifted = (total: string, shown: string): PaymentVerdictAlignment => ({
    ok: false,
    reason: 'currency_drift',
    detail: `Checkout ${total} uses ${shown}, which does not match declared currency (${expectedCurrency}).`,
  });
  const fromText = (verified: boolean): PaymentVerdictAlignment => {
    const { otherCurrency, ...reading } = readTotal(pageText, expected);
    if (otherCurrency) return drifted('total', otherCurrency);
    return { ok: true, ...reading, totalVerified: verified && reading.totalVerified };
  };
  const free = expected.totalMinor === 0;
  // No total and no charge in sight is what free looks like.
  if (!visibleTotal) return fromText(!free || verdict.observed_action !== 'pay_or_charge');
  const conflicting = detectConflictingCurrencyHint(visibleTotal, expectedCurrency);
  if (conflicting) return drifted(`total (${visibleTotal})`, conflicting);
  const parsedMinor = parseVisibleTotalMinor(visibleTotal, expectedCurrency);
  // A total that is shown but cannot be read may be a charge, so it never confirms a free booking.
  if (parsedMinor === undefined) return fromText(!free);
  if (parsedMinor > expected.totalMinor) {
    return {
      ok: false,
      reason: 'total_increased',
      detail: `Checkout total (${visibleTotal}) exceeds declared/approved total (${formatMoney(expected.totalMinor, expectedCurrency)} ${expectedCurrency}).`,
    };
  }
  if (free) return fromText(true);
  const { higherTotalMinor } = readTotal(pageText, expected);
  return { ok: true, totalVerified: true, ...(higherTotalMinor === undefined ? {} : { higherTotalMinor }) };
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
  attemptIdOnlyOnReconcile: 'attempt_id, confirmation_found and proof are only allowed when operation is reconcile.',
  reconcileProof: 'confirmation_found true needs proof: what confirms the order, such as its number or exact wording.',
  approvalNotHeld: 'Payment approval could not be held.',
  paymentNoLongerActive: 'Payment request is no longer active.',
  insecureCheckoutDetail: 'Payments require a public HTTPS checkout page.',
  unverifiedCardFrame:
    'This checkout takes card details in a frame that cannot be verified, so no payment provider may fill it. If the page offers a saved card or paying later, select that and call pay again with summary.payment_method. Otherwise ask the principal to enter a card, with request_principal kind takeover.',
  judgeVetoFallback: 'Checkout screenshot did not match the declared payment summary.',
  judgeUnavailable: 'The checkout could not be checked just now. Nothing was submitted. Call pay again.',
  notACheckoutAction(observed: string): string {
    return `This control looks like ${observed}, not a purchase or booking. Nothing was submitted. Observe and pick the control that places the order.`;
  },
  judgeVetoDetail(reason: string): string {
    return `${reason} Nothing was submitted. Observe, correct the summary to what the page shows, and call pay again.`;
  },
  paymentMethodNeeded:
    'Set summary.payment_method to how the site will charge this, as the page shows it: the selected saved card ("Visa ending 4242"), "Pay at the venue" or "Invoice". If the page asks for new card details and offers no other way to pay, omit it while its card form is open and a payment provider will fill the card.',
  noCardProvider:
    'This checkout needs new card details and no payment provider can supply a card. If the page offers a saved card or paying later, select that and call pay again with summary.payment_method. Otherwise ask the principal to enter a card, with request_principal kind takeover.',
  unconfirmedDetail:
    'The control was pressed and the page has not confirmed the order. Do not press it again. Look for a confirmation on the page, in the order history or by email, then call pay with operation reconcile, this attempt_id, confirmation_found true and the proof.',
  totalUnverifiedNote: 'I couldn’t read this total back from the page. Check it in the picture.',
  higherTotalNote: (total: string): string =>
    `The page also shows a higher total, ${total}. Check which one applies in the picture.`,
  pictureMissingNote: 'I couldn’t take a picture of this page.',
  commitIdRequired: 'A payment intent identifier is required.',
  watchSiteMismatch: 'Checkout page does not match the approved availability watch site or booking mode.',
  watchTermsOverBounds:
    'Discovered checkout terms exceed the approved availability watch bounds; ask the principal via request_principal.',
  watchCalendarBlocked: 'Principal calendar has a conflict or is unavailable for the watched window.',
} as const;

/** Whether the reviewed action would spend money: those go through the pay tool, whose card states the charge. */
export function showsCharge(verdict: BrowserJudgeVerdict): boolean {
  if (verdict.observed_action === 'pay_or_charge') return true;
  return (
    (verdict.observed_action === 'submit_order_or_booking' || verdict.observed_action === 'uncertain') &&
    // Digits of another script count even for a zero, which the pay tool settles as a free order.
    (verdict.recurring_terms_visible === true || /[1-9]|[^\P{Nd}0-9]/u.test(verdict.visible_total ?? ''))
  );
}
