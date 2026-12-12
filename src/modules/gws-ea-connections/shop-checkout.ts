import { isRecord } from '../../gws-ea/validation.js';
import { canonicalArgsHash, canonicalJson, sha256Hex } from './canonical.js';
import { catalogOutput, readJson } from './catalog-output.js';

export interface ShopCheckout {
  /** These two objects are safe for the approval row. Neither contains payment instruments. */
  readonly document: Record<string, unknown>;
  readonly args: Record<string, unknown>;
  readonly termsHash: string;
  readonly method: string;
  readonly preview?: { readonly summary: string; readonly warnings: readonly string[] };
}

function methodLabel(method: unknown): string | undefined {
  if (!isRecord(method)) return;
  const info = isRecord(method.display) ? method.display : method;
  const brand = info.brand ?? info.card_brand;
  const digits = info.last_digits ?? info.last4;
  if (typeof digits === 'string' && /^\d{4}$/u.test(digits)) {
    const name =
      typeof brand === 'string' &&
      /^(?:visa|mastercard|amex|american express|discover|jcb|diners club|unionpay)$/iu.test(brand)
        ? brand
        : 'Card';
    return `${name} ••${digits}`;
  }
  return method.type === 'shop_pay' ? 'Shop Pay' : undefined;
}

/** Also sanitize details rendered from previously issued approval rows. */
export function shopDisplay(text: string): string {
  const value = readJson(text);
  if (!isRecord(value) && !Array.isArray(value)) return text;
  return JSON.stringify(value, (key: string, field: unknown): unknown => {
    if (key !== 'payment' || !isRecord(field) || !Array.isArray(field.instruments)) return field;
    return field.instruments.map((method: unknown) => methodLabel(method) ?? 'Payment method in Shop');
  });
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

function hasOrderDetails(document: Record<string, unknown>): boolean {
  const { line_items, totals, currency } = document;
  return (
    Array.isArray(line_items) &&
    line_items.length > 0 &&
    line_items.every((line: unknown) => isRecord(line) && Object.keys(line).length > 0) &&
    typeof currency === 'string' &&
    currency.trim().length > 0 &&
    Array.isArray(totals) &&
    totals.some((entry: unknown) => isRecord(entry) && entry.type === 'total' && Number.isSafeInteger(entry.amount))
  );
}

function isSummary(message: unknown): message is Record<string, unknown> {
  return isRecord(message) && message.type === 'warning' && message.code === 'checkout_summary';
}

/** Only presentation changes are harmless. Preserve every word, link, amount and sign. */
function summaryContent(message: Record<string, unknown>): unknown {
  const text = message.content;
  return typeof text === 'string'
    ? text
        .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
        .replace(/\s+/gu, ' ')
        .trim()
    : text;
}

export function shopSummaryHash(review: ShopCheckout): string | undefined {
  const { messages } = review.document;
  if (!Array.isArray(messages)) return;
  const summaries = messages.filter(isSummary).map(summaryContent);
  return summaries.length ? sha256Hex(canonicalJson(summaries)) : undefined;
}

/** Remove an unchanged summary from every presentation, including the private and offline details. */
export function withoutShopSummary(review: ShopCheckout): ShopCheckout | undefined {
  const { preview: _preview, ...rest } = review;
  const { messages } = review.document;
  if (!hasOrderDetails(review.document) || !Array.isArray(messages)) return;
  return {
    ...rest,
    document: { ...review.document, messages: messages.filter((message: unknown) => !isSummary(message)) },
  };
}

/** A restriction such as "Final sale" may be present only in the summary. */
function orderTerms(document: Record<string, unknown>): Record<string, unknown> {
  const { next: _next, signals: _signals, attribution: _attribution, ...terms } = document;
  const { messages } = terms;
  if (messages === undefined || Array.isArray(messages)) {
    terms.messages = (messages ?? []).map((message: unknown) =>
      isSummary(message) ? { ...message, content: summaryContent(message) } : message,
    );
  }
  return terms;
}

/** Rebuild the exact original call only from a fresh Shop read. The original argument digest binds the
 * entire selected instrument, including its credential. No label, position or partial ID can select it. */
export function matchShopCheckout(
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  expectedHash: string,
): { review: ShopCheckout; dispatch: Record<string, unknown> } | undefined {
  const read = shopReadArgs(args);
  const document = checkoutDocument(result);
  if (!read || !isRecord(document) || document.id !== read.id || document.status !== 'ready_for_complete') return;
  const summaries = Array.isArray(document.messages) ? document.messages.filter(isSummary) : [];
  const summary = summaries.length === 1 ? summaryContent(summaries[0]) : undefined;
  if (!(typeof summary === 'string' && summary) && !hasOrderDetails(document)) return;
  const { checkout } = args;
  if (!isRecord(checkout) || !isRecord(checkout.payment)) return;
  const { instruments: _removed, ...payment } = checkout.payment;
  const safeArgs = { ...args, checkout: { ...checkout, payment } };
  const instruments = isRecord(document.payment) && document.payment.instruments;
  if (!Array.isArray(instruments) || !instruments.length) return;
  try {
    const labels = instruments.map(methodLabel);
    for (const [index, instrument] of instruments.entries()) {
      if (!isRecord(instrument)) continue;
      const dispatch = {
        ...args,
        checkout: { ...checkout, payment: { ...payment, instruments: [{ ...instrument, selected: true }] } },
      };
      if (canonicalArgsHash(dispatch).hash !== expectedHash) continue;
      const label = labels[index];
      if (
        labels.length > 1 &&
        (!label ||
          label === 'Shop Pay' ||
          labels.some((other, i) => i !== index && other?.toLowerCase() === label.toLowerCase()))
      )
        return;
      const method = label ?? 'Payment method in Shop';
      const output = catalogOutput('shop', 'get_checkout', { structuredContent: document });
      const { signals: _signals, next: _next, attribution: _attribution, ...details } = document;
      return {
        dispatch,
        review: {
          args: safeArgs,
          document: { ...details, payment: { selected_method: method } },
          method,
          termsHash: canonicalArgsHash({ ...read, order: orderTerms(document) }).hash,
          ...(output.kind === 'checkout' ? { preview: { summary: output.summary, warnings: output.warnings } } : {}),
        },
      };
    }
    return;
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return;
    throw error;
  }
}
