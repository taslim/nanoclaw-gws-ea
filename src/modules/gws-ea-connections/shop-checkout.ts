import { isDeepStrictEqual } from 'node:util';

import { isRecord } from '../../gws-ea/validation.js';
import { canonicalArgsHash } from './canonical.js';
import { readJson } from './catalog-output.js';

export interface ShopCheckout {
  readonly document: Record<string, unknown>;
  readonly termsHash: string;
}

/** Shop instruments can include a credential. Keep only method labels in either review surface.
 * The relay still sends the exact approved arguments. */
export function shopDisplay(document: Record<string, unknown>): Record<string, unknown> {
  const shown = { ...document };
  if (isRecord(document.checkout)) shown.checkout = shopDisplay(document.checkout);
  if (isRecord(document.payment) && Array.isArray(document.payment.instruments)) {
    shown.payment = {
      ...document.payment,
      instruments: document.payment.instruments.map((method: unknown) => {
        const label = isRecord(method) && method.type === 'shop_pay' ? 'Shop Pay' : 'Payment method in Shop';
        return isRecord(method) && method.selected === true ? label + ' (selected)' : label;
      }),
    };
  }
  return shown;
}

export function shopReadArgs(args: Record<string, unknown>): { shop: string; id: string } | undefined {
  const { shop, id } = args;
  if (typeof shop !== 'string' || !shop.trim() || typeof id !== 'string' || !id.trim()) return;
  return { shop, id };
}

function checkoutDocument(result: Record<string, unknown>): unknown {
  if (result.isError === true) return;
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (!Array.isArray(result.content) || result.content.length !== 1) return;
  const block: unknown = result.content[0];
  if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') return readJson(block.text);
}

/** The summary is display copy. Bind the underlying order, including unknown fields and all other disclosures.
 * Without independent line items and totals, keep the summary in the comparison too. */
function orderTerms(document: Record<string, unknown>): Record<string, unknown> {
  const { next: _next, signals: _signals, attribution: _attribution, ...terms } = document;
  const { line_items, totals, currency, messages } = terms;
  if (
    Array.isArray(line_items) &&
    line_items.length &&
    typeof currency === 'string' &&
    currency &&
    Array.isArray(totals) &&
    totals.some((entry: unknown) => isRecord(entry) && entry.type === 'total' && Number.isSafeInteger(entry.amount)) &&
    (messages === undefined || Array.isArray(messages))
  ) {
    terms.messages = (messages ?? []).filter(
      (message: unknown) => !isRecord(message) || message.type !== 'warning' || message.code !== 'checkout_summary',
    );
  }
  return terms;
}

/** Only a live read for this exact merchant and checkout may back a Shop approval. Independent of the card parser. */
export function shopCheckout(args: Record<string, unknown>, result: Record<string, unknown>): ShopCheckout | undefined {
  const read = shopReadArgs(args);
  const document = checkoutDocument(result);
  if (!read || !isRecord(document) || document.id !== read.id || document.status !== 'ready_for_complete') return;
  const { checkout } = args;
  if (
    !isRecord(checkout) ||
    !isRecord(checkout.payment) ||
    !Array.isArray(checkout.payment.instruments) ||
    checkout.payment.instruments.length !== 1
  )
    return;
  const chosen: unknown = checkout.payment.instruments[0];
  const instruments = isRecord(document.payment) && document.payment.instruments;
  if (
    !isRecord(chosen) ||
    chosen.selected !== true ||
    !Array.isArray(instruments) ||
    !instruments.some((item: unknown) => isRecord(item) && isDeepStrictEqual({ ...item, selected: true }, chosen))
  )
    return;
  try {
    return { document, termsHash: canonicalArgsHash({ ...read, order: orderTerms(document) }).hash };
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return;
    throw error;
  }
}
