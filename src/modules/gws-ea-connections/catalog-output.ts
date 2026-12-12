import { isDeepStrictEqual } from 'node:util';

import { quoteForCard } from '../../card-text.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { CatalogEntryId } from './catalog.js';
import { escapeInvisibleChars } from './held-card.js';

export function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

export function hasOnly(record: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(record).every((key) => fields.includes(key));
}

export function displayText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 500 &&
    !!value.trim() &&
    !/[\p{C}\u2028\u2029]/u.test(value) &&
    !escapeInvisibleChars(value).hasInvisible
  );
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positive(value: unknown): value is number {
  return amount(value) && value > 0;
}

// Only fields needed for presentation leave the reader. A card never decides whether a call may proceed.
interface ChowdeckQuote {
  readonly kind: 'quote';
  readonly id: string;
  readonly fingerprint: string;
  readonly expiresAt: string;
  readonly vendorId: number;
  readonly total: string;
  readonly lines: readonly string[];
}

const charges = {
  items: 'Items',
  delivery: 'Delivery',
  service: 'Service',
  small_order: 'Small order',
  containers: 'Containers',
  bags: 'Bags',
  safety: 'Safety',
  tip: 'Tip',
  promo_discount: 'Promo',
  item_discount: 'Discount',
  voucher: 'Voucher',
};

// Chowdeck sends integers in minor units. Never guess the scale of a new currency or round a large integer.
function chowdeckQuote(body: unknown): ChowdeckQuote | undefined {
  if (!isRecord(body) || body.status !== 'success' || !isRecord(body.data)) return;
  const { data } = body;
  const { checkout_id: id, expires_at: expiresAt, quote, payment } = data;
  if (
    !hasOnly(data, ['checkout_id', 'expires_at', 'quote', 'payment']) ||
    typeof id !== 'string' ||
    !id.trim() ||
    typeof expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    new Date(expiresAt).toISOString() !== expiresAt ||
    !isRecord(quote) ||
    !isRecord(payment)
  )
    return;
  const { vendor_id: vendorId, currency, items, amounts, destination, fingerprint } = quote;
  if (
    !hasOnly(quote, [
      'vendor_id',
      'address_id',
      'currency',
      'class',
      'containers',
      'items',
      'destination',
      'summary',
      'customer_vendor_note',
      'customer_delivery_note',
      'amounts',
      'fingerprint',
    ]) ||
    !positive(vendorId) ||
    !positive(quote.address_id) ||
    quote.class !== 'delivery' ||
    typeof fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/iu.test(fingerprint) ||
    typeof currency !== 'string' ||
    !['NGN', 'GHS', 'XAF', 'XOF'].includes(currency) ||
    !Array.isArray(items) ||
    !items.length ||
    !isRecord(amounts) ||
    !isRecord(destination) ||
    !hasOnly(destination, ['pretty_name', 'street', 'city']) ||
    !displayText(destination.pretty_name) ||
    !displayText(destination.street) ||
    !displayText(destination.city) ||
    !hasOnly(payment, ['type', 'id', 'label', 'split_payment_with_wallet']) ||
    typeof payment.split_payment_with_wallet !== 'boolean' ||
    !displayText(payment.label) ||
    payment.label.replace(/\D/gu, '').length > 4 ||
    !(payment.type === 'wallet' || (payment.type === 'card' && positive(payment.id)))
  )
    return;

  const scale = currency === 'NGN' || currency === 'GHS' ? 100 : 1;
  const money = (value: number) => {
    const fraction = value % scale;
    return (
      Math.floor(value / scale).toLocaleString('en-US') + (fraction ? `.${String(fraction).padStart(2, '0')}` : '')
    );
  };
  const lines: string[] = [];
  let subtotal = 0;
  for (const item of items) {
    if (
      !isRecord(item) ||
      !hasOnly(item, ['item_id', 'type', 'quantity', 'pack_id', 'menu_group_id', 'price_per_quantity', 'name']) ||
      !displayText(item.name) ||
      !positive(item.quantity) ||
      !amount(item.price_per_quantity)
    )
      return;
    subtotal += item.quantity * item.price_per_quantity;
    lines.push(`${item.quantity} × ${quoteForCard(item.name)}`);
  }
  if (!hasOnly(amounts, [...Object.keys(charges), 'total']) || !amount(amounts.total) || subtotal !== amounts.items)
    return;
  let total = 0;
  const breakdown: string[] = [];
  for (const [key, label] of Object.entries(charges)) {
    const value = amounts[key];
    if (!amount(value)) return;
    if (!value) continue;
    const discount = key.endsWith('_discount') || key === 'voucher';
    total += discount ? -value : value;
    if (!Number.isSafeInteger(total)) return;
    breakdown.push(`${label} ${discount ? '−' : ''}${money(value)}`);
  }
  if (total !== amounts.total) return;
  if (breakdown.length > 1) lines.push(breakdown.join(' · '));
  const address = `${destination.street}, ${destination.city}`;
  lines.push(`Deliver to ${quoteForCard(address)}`);
  const suffix = `, ${address}`;
  const label = destination.pretty_name.endsWith(suffix)
    ? destination.pretty_name.slice(0, -suffix.length)
    : destination.pretty_name;
  if (label && label !== address && label !== destination.street) lines.push(`Address label · ${quoteForCard(label)}`);
  const masked = /^(Visa|Mastercard|Verve) (debit|credit) card ending (?:in|with) (\d{4})$/iu.exec(payment.label);
  const method = masked ? `${masked[1]} ${masked[2]} ••${masked[3]}` : quoteForCard(payment.label);
  lines.push(`Pay with ${payment.split_payment_with_wallet ? 'your wallet and ' : ''}${method}`);
  for (const [label, note] of [
    ['For the restaurant', quote.customer_vendor_note],
    ['For the courier', quote.customer_delivery_note],
  ]) {
    if (note === '') continue;
    if (!displayText(note)) return;
    lines.push(`${label} · ${quoteForCard(note)}`);
  }
  return { kind: 'quote', id, fingerprint, vendorId, expiresAt, total: `${currency} ${money(total)}`, lines };
}

interface LinkMethods {
  readonly kind: 'methods';
  readonly labels: ReadonlyMap<string, string>;
}

function linkMethods(body: unknown): LinkMethods | undefined {
  if (!Array.isArray(body)) return;
  const labels = new Map<string, string>();
  const ids = new Set<string>();
  for (const method of body) {
    if (
      !isRecord(method) ||
      typeof method.id !== 'string' ||
      !method.id ||
      ids.has(method.id) ||
      typeof method.type !== 'string'
    )
      return;
    ids.add(method.id);
    if (method.type !== 'CARD') continue;
    const card = method.card_details;
    if (
      !isRecord(card) ||
      !displayText(card.brand) ||
      !/^[a-z -]{1,32}$/iu.test(card.brand) ||
      typeof card.last4 !== 'string' ||
      !/^\d{4}$/u.test(card.last4)
    )
      return;
    labels.set(method.id, `${card.brand} ending in ${card.last4}`);
  }
  return { kind: 'methods', labels };
}

interface ShopCheckout {
  readonly kind: 'checkout';
  readonly id: string;
  readonly summary: string;
  readonly warnings: readonly string[];
}

function shopCheckout(body: unknown): ShopCheckout | undefined {
  if (
    !isRecord(body) ||
    typeof body.id !== 'string' ||
    !body.id ||
    !Array.isArray(body.messages) ||
    !isRecord(body.payment) ||
    !Array.isArray(body.payment.instruments)
  )
    return;
  const summaries = body.messages.filter(
    (message): message is Record<string, unknown> =>
      isRecord(message) && message.code === 'checkout_summary' && message.type === 'warning',
  );
  if (
    summaries.length !== 1 ||
    !displayText(summaries[0].content) ||
    !body.payment.instruments.every((item: unknown) => isRecord(item) && displayText(item.id))
  )
    return;
  const warnings: string[] = [];
  for (const message of body.messages) {
    if (!isRecord(message) || typeof message.type !== 'string') return;
    if (message.type !== 'warning' || message === summaries[0]) continue;
    if (typeof message.content !== 'string' || !message.content.trim()) return;
    warnings.push(message.content);
  }
  return { kind: 'checkout', id: body.id, summary: summaries[0].content, warnings };
}

type CatalogOutput =
  | ChowdeckQuote
  | LinkMethods
  | ShopCheckout
  | { kind: 'restaurants'; names: ReadonlyMap<number, string> }
  | { kind: 'tasks'; names: ReadonlyMap<string, string> }
  | { kind: 'changed' }
  | { kind: 'unused' };

// Use the very same readers on arrival and when building a card from the stored result. No live test orders.
export function catalogOutput(app: CatalogEntryId, tool: string, result: Record<string, unknown>): CatalogOutput {
  try {
    return readOutput(app, tool, result);
    // eslint-disable-next-line no-catch-all/no-catch-all -- presentation must not change the outcome of a completed call
  } catch {
    return { kind: 'changed' };
  }
}

function readOutput(app: CatalogEntryId, tool: string, result: Record<string, unknown>): CatalogOutput {
  const unused = { kind: 'unused' } as const;
  const changed = { kind: 'changed' } as const;
  if (result.isError === true) return unused;
  if (app === 'chowdeck' && tool === 'search_restaurants') {
    const body = result.structuredContent;
    if (isRecord(body) && body.status === 'error') return unused;
    if (!isRecord(body) || body.status !== 'success' || !Array.isArray(body.data)) return changed;
    const names = new Map<number, string>();
    for (const item of body.data) {
      if (!isRecord(item) || !positive(item.id) || !displayText(item.name) || names.has(item.id)) return changed;
      names.set(item.id, item.name);
    }
    return { kind: 'restaurants', names };
  }
  if (app === 'todoist' && tool === 'find-tasks') {
    const body = result.structuredContent;
    if (!isRecord(body) || !Array.isArray(body.tasks)) return changed;
    const names = new Map<string, string>();
    for (const task of body.tasks) {
      if (
        !isRecord(task) ||
        typeof task.id !== 'string' ||
        !task.id ||
        typeof task.content !== 'string' ||
        names.has(task.id)
      )
        return changed;
      names.set(task.id, task.content);
    }
    return { kind: 'tasks', names };
  }
  if (app === 'shop' && ['create_checkout', 'update_checkout', 'get_checkout'].includes(tool)) {
    const body = result.structuredContent;
    if (!isRecord(body) || typeof body.status !== 'string') return changed;
    if (body.status !== 'ready_for_complete')
      return ['incomplete', 'requires_escalation', 'complete_in_progress', 'completed', 'canceled'].includes(
        body.status,
      )
        ? unused
        : changed;
    return shopCheckout(body) ?? changed;
  }
  if (app === 'chowdeck' && tool === 'prepare_checkout') {
    const body = result.structuredContent;
    if (isRecord(body) && body.status === 'error') return unused;
    if (result.content !== undefined && !Array.isArray(result.content)) return changed;
    if (Array.isArray(result.content) && result.content.length) {
      const block: unknown = result.content[0];
      if (
        result.content.length !== 1 ||
        !isRecord(block) ||
        block.type !== 'text' ||
        typeof block.text !== 'string' ||
        !isDeepStrictEqual(body, readJson(block.text))
      )
        return changed;
    }
    return chowdeckQuote(body) ?? changed;
  }
  if (app === 'link' && tool === 'payment-methods_list') {
    const block: unknown = Array.isArray(result.content) && result.content.length === 1 ? result.content[0] : undefined;
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return changed;
    const body = readJson(block.text);
    if (result.structuredContent !== undefined && !isDeepStrictEqual(body, result.structuredContent)) return changed;
    return linkMethods(body) ?? changed;
  }
  return unused;
}
