/**
 * What a page confirms was bought, booked or paid, read document by document in Playwright's utility world, so
 * page script cannot patch the reader. One set of evidence rules judges what follows an ordinary press and an
 * approved purchase's proof from its page:
 *
 *   - an order, booking or confirmation number, with thank-you or confirmation wording beside it;
 *   - what the document says was charged: a total, a payment or a deposit with its amount;
 *   - schema.org Order or Reservation data. Processing orders need visible order confirmation.
 *     Fulfillment and confirmed reservations stand on their own.
 *
 * A charge is only ever what a document states: a waitlist number or a $0.00 registration charged nothing.
 */
import type { Frame, Page } from 'playwright-core';

import { isRecord } from '../../gws-ea/validation.js';
import { amountMinor } from './fingerprint.js';

export interface ConfirmationCharge {
  readonly amountMinor: number;
  readonly currency: string;
}

export interface ConfirmationEvidence {
  /** The document's origin and path; its query and fragment can carry tokens, so they are left out. */
  readonly source: string;
  readonly reference: string;
  /** The largest amount it says was charged, paid or put down; absent when it states none. */
  readonly charged?: ConfirmationCharge;
  /** It carried schema.org Order or Reservation data. */
  readonly structured: boolean;
}

const READ_TIMEOUT_MS = 2_000;
/** Most words in a label alone on its line whose amount stands on the next: "Order total", then "$42.00". */
const LABEL_WORDS = 4;

/** "Total", never "subtotal": a pattern fragment the checkout reader's vocabulary shares. */
export const TOTAL_WORD = String.raw`(?<!\bsub[\s-]?)\btotal\b`;

/** Vocabulary is data: widen or narrow it here. */
function confirmationWords(purpose: 'order' | 'charge') {
  const payment = purpose === 'charge' ? '|payment' : '';
  const paymentReferences = purpose === 'charge' ? '|receipt|transaction' : '';
  const completion = purpose === 'charge' ? 'all\\s+set|booked|confirmed|registered' : 'booked|registered';
  const confirmation =
    purpose === 'charge'
      ? String.raw`\bconfirmation\b`
      : String.raw`\b(?:order|booking|reservation|registration|ticket|purchase)\s+confirmation\b|\bthank(?:s|\s+you)\s+for\s+(?:your\s+|the\s+)?(?:order|booking|reservation|registration|purchase)\b`;
  return {
    confirmed: new RegExp(
      String.raw`\b(?:order|booking|reservation|appointment|registration|purchase${payment}|subscription)\s+(?:(?:is|has\s+been|was)\s+)?(?:confirmed|placed|received|completed?|successful)\b|\byou(?:'re|’re|\s+are)\s+(?:${completion})\b|${confirmation}`,
      'iu',
    ),
    /** A labelled number: the label, then a token of letters, digits and dashes that holds a digit. */
    reference: new RegExp(
      String.raw`\b(?:order|confirmation|booking|reservation|reference${paymentReferences}|ticket|registration)\s*(?:number|no\.?|num|#|id|code)?\s*[:#]?\s*#?\s*((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{2,39})\b`,
      'giu',
    ),
  };
}
const ORDER_WORDS = confirmationWords('order');
const CHARGE_WORDS = confirmationWords('charge');
const CHARGE_LABEL = new RegExp(String.raw`${TOTAL_WORD}|\b(?:paid|charged|payment|deposit)\b`, 'iu');

const SYMBOLS: Readonly<Record<string, string>> = { $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR' };
const CODES = 'USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF|INR|MXN|SGD|HKD';
/** An amount with its currency before it ("$42.00", "USD 42") or after it ("42,00 €", "42.00 EUR"). */
const AMOUNT = new RegExp(
  `(?:([$€£¥₹])|\\b(${CODES})\\s?)(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?|(\\d{1,3}(?:[.,\\s]\\d{3})+|\\d+)(?:[.,](\\d{2}))?\\s?(?:(€|£)|(${CODES})\\b)`,
  'giu',
);

function charge(currency: string, whole: string, fraction = ''): ConfirmationCharge | undefined {
  const minor = amountMinor(`${whole.replace(/[,.\s]/gu, '')}${fraction ? `.${fraction}` : ''}`, currency);
  return minor === undefined ? undefined : { amountMinor: minor, currency };
}

export function statedAmounts(line: string): ConfirmationCharge[] {
  const found: ConfirmationCharge[] = [];
  for (const match of line.matchAll(AMOUNT)) {
    const [, symbol, code, whole, fraction, trailingWhole, trailingFraction, trailingSymbol, trailingCode] = match;
    const parsed = whole
      ? charge(symbol ? SYMBOLS[symbol] : (code ?? '').toUpperCase(), whole, fraction)
      : charge(
          trailingSymbol ? SYMBOLS[trailingSymbol] : (trailingCode ?? '').toUpperCase(),
          trailingWhole,
          trailingFraction,
        );
    if (parsed) found.push(parsed);
  }
  return found;
}

function toLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

function textCharges(lines: readonly string[]): ConfirmationCharge[] {
  const found: ConfirmationCharge[] = [];
  lines.forEach((line, index) => {
    if (!CHARGE_LABEL.test(line)) return;
    const own = statedAmounts(line);
    if (own.length) {
      found.push(...own);
      return;
    }
    const next = lines[index + 1];
    if (line.split(/\s+/u).length <= LABEL_WORDS && next !== undefined) {
      const following = statedAmounts(next);
      if (following.length === 1 && next.replace(AMOUNT, '').trim() === '') found.push(following[0]);
    }
  });
  return found;
}

const REFERENCE_SHAPE = /^(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{2,39}$/iu;
const STRUCTURED_TYPE = /^(?:https?:\/\/schema\.org\/)?(?:Order|\w*Reservation)$/u;

/** Every object a JSON-LD document holds, arrays and graphs unwrapped. */
function nodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isRecord(value)) return [];
  return [value, ...nodes(value['@graph'])];
}

/** A schema.org price: a number or numeric text, with its own currency or its holder's. */
function priceCharges(value: unknown, currency: unknown): ConfirmationCharge[] {
  if (Array.isArray(value)) return value.flatMap((item) => priceCharges(item, currency));
  if (isRecord(value))
    return [
      ...priceCharges(value.price, value.priceCurrency ?? currency),
      ...priceCharges(value.priceSpecification, value.priceCurrency ?? currency),
      ...priceCharges(value.totalPaymentDue, value.priceCurrency ?? currency),
    ];
  if ((typeof value !== 'number' && typeof value !== 'string') || typeof currency !== 'string') return [];
  const match = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(String(value).trim());
  const parsed = match ? charge(currency.toUpperCase(), match[1], match[2]) : undefined;
  return parsed ? [parsed] : [];
}

/** The references and charges of a document's schema.org Order or Reservation data; undefined when it has none. */
function structuredEvidence(
  sources: readonly string[],
  purpose: 'charge' | 'order' | 'baseline',
  lines: readonly string[],
): { references: string[]; charges: ConfirmationCharge[] } | undefined {
  let found: { references: string[]; charges: ConfirmationCharge[] } | undefined;
  for (const source of sources) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    for (const node of nodes(parsed)) {
      const types = (Array.isArray(node['@type']) ? node['@type'] : [node['@type']]).filter(
        (type): type is string => typeof type === 'string',
      );
      if (!types.some((type) => STRUCTURED_TYPE.test(type))) continue;
      if (purpose === 'order') {
        // Fulfillment is evidence that an order exists. Processing alone can still precede payment.
        const order = types.some((type) => /^(?:https?:\/\/schema\.org\/)?Order$/u.test(type));
        const status = order ? node.orderStatus : node.reservationStatus;
        const placed = order
          ? /^(?:https?:\/\/schema\.org\/)?Order(?:Delivered|InTransit|PickupAvailable)$/u
          : /^(?:https?:\/\/schema\.org\/)?ReservationConfirmed$/u;
        if (typeof status !== 'string') continue;
        const acknowledged =
          order &&
          /^(?:https?:\/\/schema\.org\/)?OrderProcessing$/u.test(status) &&
          lines.some((line) => ORDER_WORDS.confirmed.test(line));
        if (!placed.test(status) && !acknowledged) continue;
      }
      found ??= { references: [], charges: [] };
      for (const value of [node.orderNumber, node.confirmationNumber, node.reservationNumber, node.reservationId]) {
        if (typeof value === 'string' && REFERENCE_SHAPE.test(value.trim())) found.references.push(value.trim());
      }
      found.charges.push(
        ...priceCharges(node.totalPaymentDue, node.priceCurrency),
        ...priceCharges(node.totalPrice, node.priceCurrency),
        ...priceCharges(node.price, node.priceCurrency),
        ...priceCharges(node.acceptedOffer, node.priceCurrency),
      );
    }
  }
  return found;
}

// A processor may show a transaction number and say “Payment successful” while the
// merchant is still collecting details. Keep that evidence for charge detection,
// but require independent order wording for visible references and processing orders.
export function confirmationReferences(
  text: string,
  structuredSources: readonly string[],
  purpose: 'charge' | 'order' | 'baseline' = 'charge',
): string[] {
  const lines = toLines(text);
  return referencesIn(lines, structuredEvidence(structuredSources, purpose, lines)?.references ?? [], purpose);
}

function referencesIn(
  lines: string[],
  structured: readonly string[],
  purpose: 'charge' | 'order' | 'baseline',
): string[] {
  const references = [...structured];
  if (purpose === 'order')
    lines = lines.map((line) =>
      line
        .replace(/\bthank(?:s|\s+you)\s+for\s+(?:your\s+|the\s+)?(?:payment|paying)\b/giu, ' ')
        .replace(/\b(?:payment|transaction|card)\s+(?:confirmation|reference|receipt)\b/giu, ' '),
    );
  const words = purpose === 'order' ? ORDER_WORDS : CHARGE_WORDS;
  const confirmed = purpose === 'baseline' || lines.some((line) => words.confirmed.test(line));
  if (confirmed || lines.some((line) => /\bthank(?:s|\s+you)\b/iu.test(line))) {
    for (const line of lines) {
      for (const match of line.matchAll(words.reference)) {
        // A bare "Thank you" and an unspecified confirmation can both come from the payment processor.
        if (purpose === 'order' && !confirmed && /^(?:confirmation|reference)\b/iu.test(match[0])) continue;
        if (match[1]) references.push(match[1]);
      }
    }
  }
  return [...new Set(references)];
}

function largest(charges: readonly ConfirmationCharge[]): ConfirmationCharge | undefined {
  return charges.reduce<ConfirmationCharge | undefined>(
    (best, candidate) => (!best || candidate.amountMinor > best.amountMinor ? candidate : best),
    undefined,
  );
}

/** Undefined without a reference: structured data's, or a labelled number beside confirmation wording. */
export function confirmationEvidence(
  address: string,
  text: string,
  structuredSources: readonly string[],
  purpose: 'charge' | 'order' = 'charge',
): ConfirmationEvidence | undefined {
  const lines = toLines(text);
  const structured = structuredEvidence(structuredSources, purpose, lines);
  const reference = referencesIn(lines, structured?.references ?? [], purpose)[0];
  if (!reference || !URL.canParse(address)) return undefined;
  const url = new URL(address);
  const charged = largest([...(structured?.charges ?? []), ...textCharges(lines)]);
  return {
    source: `${url.origin}${url.pathname}`,
    reference,
    ...(charged ? { charged } : {}),
    structured: structured !== undefined,
  };
}

/** A document that went away, navigated or never answered within its bound has none. */
export async function readConfirmationDocument(
  frame: Frame,
): Promise<{ address: string; text: string; structured: string[] } | undefined> {
  /* eslint-disable no-catch-all/no-catch-all -- what was pressed already ran: a document that cannot be read confirms nothing */
  try {
    const address = frame.url();
    const [text, structured] = await Promise.all([
      frame.locator('body').innerText({ timeout: READ_TIMEOUT_MS }),
      frame.locator('script[type="application/ld+json" i]').allTextContents(),
    ]);
    if (frame.isDetached() || frame.url() !== address) return undefined;
    return { address, text, structured };
  } catch (_error) {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Every document's visible lines, the main document's first; a document that cannot be read adds none. */
export async function readPageLines(page: Page): Promise<string[]> {
  const read = async (frame: Frame): Promise<string[]> => {
    /* eslint-disable no-catch-all/no-catch-all -- a document that went away or never answered within its bound shows nothing */
    try {
      return toLines(await frame.locator('body').innerText({ timeout: READ_TIMEOUT_MS }));
    } catch (_error) {
      return [];
    }
    /* eslint-enable no-catch-all/no-catch-all */
  };
  return (await Promise.all(page.frames().map(read))).flat();
}

export function showsCharge(evidence: ConfirmationEvidence): boolean {
  return (evidence.charged?.amountMinor ?? 0) > 0;
}

/** The main document's evidence first; a document that confirms nothing is left out. */
export async function readConfirmations(
  page: Page,
  purpose: 'charge' | 'order' = 'charge',
): Promise<ConfirmationEvidence[]> {
  const documents = await Promise.all(page.frames().map(readConfirmationDocument));
  return documents
    .map((doc) => doc && confirmationEvidence(doc.address, doc.text, doc.structured, purpose))
    .filter((evidence): evidence is ConfirmationEvidence => evidence !== undefined);
}

/**
 * Reads every visible confirmation reference on `page` alongside whether every non-detached frame matching
 * `eligible` answered cleanly. Returns `undefined` if an eligible frame could not be read, so callers never
 * treat an unreadable frame's hidden receipt as absent.
 */
export async function readConfirmationBaseline(
  page: Page,
  eligible: (url: string) => boolean,
): Promise<Set<string> | undefined> {
  const references = new Set<string>();
  let complete = true;
  await Promise.all(
    page.frames().map(async (frame) => {
      if (frame.isDetached()) return;
      const address = frame.url();
      /* eslint-disable no-catch-all/no-catch-all -- a frame that cannot be read marks the baseline incomplete when eligible */
      try {
        const [text, structured] = await Promise.all([
          frame.locator('body').innerText({ timeout: READ_TIMEOUT_MS }),
          frame.locator('script[type="application/ld+json" i]').allTextContents(),
        ]);
        if (frame.url() !== address && (eligible(address) || eligible(frame.url()))) complete = false;
        if (URL.canParse(frame.url())) {
          for (const reference of confirmationReferences(text, structured, 'baseline')) references.add(reference);
        }
      } catch (_error) {
        if (!frame.isDetached() && eligible(address)) complete = false;
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }),
  );
  return complete ? references : undefined;
}

/**
 * What the page's documents confirm, the main document first: the first that shows a charge, else the first
 * confirmation at all; undefined when no document confirms anything.
 */
export async function readConfirmation(page: Page): Promise<ConfirmationEvidence | undefined> {
  const found = await readConfirmations(page);
  return found.find(showsCharge) ?? found[0];
}
