import { describe, expect, it } from 'vitest';
import { catalogCard } from './catalog-card.js';
import { catalogOutput } from './catalog-output.js';
import { matchShopCheckout } from './shop-checkout.js';
import { canonicalArgsHash } from './canonical.js';
import type { RecentRelayResult } from './store.js';
import { chowdeckExample, chowdeckArgs, structuredResult, linkMethodsExample } from './testing/catalog-examples.js';
import pinnedLink from './testing/link-tools.json' with { type: 'json' };

const now = Date.parse('2030-01-01T12:00:00Z');
function row(toolName: string, result: unknown): RecentRelayResult {
  return {
    id: 'call',
    toolName,
    outcomeJson: JSON.stringify(result),
    updatedAt: new Date(now).toISOString(),
  };
}
function quoteRow(body: ReturnType<typeof chowdeckExample>) {
  return row('prepare_checkout', structuredResult(body));
}
const args = chowdeckArgs(chowdeckExample());
const confirm = (recent: RecentRelayResult[], fields: Record<string, unknown> = args) =>
  catalogCard('chowdeck', 'confirm_checkout', fields, recent, now);

describe('Chowdeck approval contract', () => {
  it('shows one total, quantities, nonzero fees, destination, payment and the matching restaurant', () => {
    const restaurants = row(
      'search_restaurants',
      structuredResult({
        status: 'success',
        data: [
          { id: 134, name: 'An unrelated restaurant' },
          { id: 34, name: 'Corner Kitchen' },
        ],
      }),
    );
    const failedSearch = row('search_restaurants', structuredResult({ status: 'error' }));
    const card = confirm([quoteRow(chowdeckExample()), failedSearch, restaurants]);
    expect(card).toMatchObject({
      kind: 'linked',
      title: 'Place this Chowdeck order for NGN 8,500?',
      lines: [
        '"Corner Kitchen"',
        '2 × "Jollof rice"',
        'Items 7,000 · Delivery 1,000 · Service 250 · Tip 500 · Promo −250',
        'Deliver to "1 Example Road, Lagos"',
        'Pay with Visa debit ••1234',
      ],
      quoteExpiresAt: '2030-01-01T12:05:00.000Z',
    });
  });

  it('shows the canonical street even when it happens to appear inside a different house number', () => {
    const body = chowdeckExample();
    body.data.quote.destination.pretty_name = '11 Example Road, Lagos';
    expect(confirm([quoteRow(body)])).toMatchObject({
      lines: expect.arrayContaining(['Deliver to "1 Example Road, Lagos"', 'Address label · "11 Example Road, Lagos"']),
    });
    body.data.quote.destination.pretty_name = 'Home, 1 Example Road, Lagos';
    expect(confirm([quoteRow(body)])).toMatchObject({
      lines: expect.arrayContaining(['Deliver to "1 Example Road, Lagos"', 'Address label · "Home"']),
    });
  });

  it('keeps fractional amounts, wallet splits and notes, and never repeats an address component', () => {
    const body = chowdeckExample();
    body.data.quote.amounts.delivery += 5;
    body.data.quote.amounts.total += 5;
    body.data.payment.split_payment_with_wallet = true;
    body.data.quote.customer_delivery_note = 'Side gate';
    expect(confirm([quoteRow(body)])).toMatchObject({
      title: 'Place this Chowdeck order for NGN 8,500.05?',
      lines: expect.arrayContaining(['Pay with your wallet and Visa debit ••1234', 'For the courier · "Side gate"']),
    });
    body.data.quote.currency = 'XOF';
    expect(confirm([quoteRow(body)])).toMatchObject({ title: 'Place this Chowdeck order for XOF 850,005?' });
  });

  it('requires exact identifiers and never interprets a neighbouring call, stale quote or new argument', () => {
    const body = chowdeckExample();
    const recent = [quoteRow(body)];
    for (const fields of [
      { checkout_id: args.checkout_id.slice(2) },
      { fingerprint: 'b'.repeat(64) },
      { confirmed: false },
      { new_fee: 10 },
    ]) {
      expect(confirm(recent, { ...args, ...fields }).kind).toBe('fallback');
    }
    expect(confirm([row('get_cart', structuredResult(body))]).kind).toBe('fallback');
    expect(confirm([quoteRow(chowdeckExample(new Date(now).toISOString()))]).kind).toBe('fallback');
    const updated = chowdeckExample();
    updated.data.quote.fingerprint = 'b'.repeat(64);
    expect(confirm([quoteRow(updated), ...recent]).kind).toBe('fallback');
    expect(confirm([row('prepare_checkout', { ...structuredResult(body), isError: true })]).kind).toBe('fallback');
    expect(confirm([{ ...recent[0], outcomeJson: '{' }]).kind).toBe('fallback');
  });

  it('reports changed wire shapes, disagreement and inconsistent money before rendering', () => {
    const body = chowdeckExample();
    const { quote } = body.data;
    const changed = [
      { ...quote, amounts: undefined },
      { ...quote, amounts: { ...quote.amounts, total: '850000' } },
      { ...quote, amounts: { ...quote.amounts, total: 800000 } },
      { ...quote, amounts: { ...quote.amounts, new_fee: 100 } },
      { ...quote, items: [{ ...quote.items[0], quantity: 3 }] },
      { ...quote, items: [{ ...quote.items[0], name: 'A\u202E hidden price' }] },
      { ...quote, currency: 'USD' },
    ];
    for (const variant of changed) {
      const result = structuredResult({ ...body, data: { ...body.data, quote: variant } });
      expect(catalogOutput('chowdeck', 'prepare_checkout', result).kind).toBe('changed');
      expect(confirm([row('prepare_checkout', result)]).kind).toBe('fallback');
    }
    const result = { ...structuredResult(body), content: [{ type: 'text', text: '{"different":"quote"}' }] };
    expect(catalogOutput('chowdeck', 'prepare_checkout', result).kind).toBe('changed');
    expect(catalogOutput('chowdeck', 'prepare_checkout', { isError: true }).kind).toBe('unused');
  });

  it('spells out saving an address and preserves the coordinates and delivery directions', () => {
    expect(
      catalogCard(
        'chowdeck',
        'save_address',
        {
          pretty_name: 'Office',
          street: '1 Example Road',
          city: 'Ikeja',
          state: 'Lagos',
          country: 'Nigeria',
          latitude: 6.6,
          longitude: 3.3,
          confirmed: true,
          direction: 'Back door',
        },
        [],
        now,
      ),
    ).toMatchObject({
      kind: 'full',
      title: 'Save this address in Chowdeck?',
      lines: [
        '"Office"',
        '"1 Example Road, Ikeja, Lagos, Nigeria"',
        'Directions · "Back door"',
        'Map location · 6.6, 3.3',
      ],
    });
  });
});

describe('other catalog approval contracts', () => {
  it('matches the pinned Link command and only the selected masked method', () => {
    const tool = pinnedLink.tools.find((t) => t.name === 'payment-methods_update');
    expect(tool?.inputSchema.properties).toMatchObject({
      id: { type: 'string' },
      nickname: { type: 'string' },
      isDefault: { enum: ['true', 'false'] },
    });
    const list = (value: unknown) =>
      row('payment-methods_list', { content: [{ type: 'text', text: JSON.stringify(value) }] });
    const update = (recent: RecentRelayResult[]) =>
      catalogCard(
        'link',
        'payment-methods_update',
        { id: 'method_1', nickname: 'Travel', isDefault: 'true' },
        recent,
        now,
      );
    expect(update([list(linkMethodsExample)])).toMatchObject({
      kind: 'linked',
      title: 'Update this card in Link?',
      lines: ['Visa ending in 0123', 'New name · "Travel"', 'Make it your default payment method.'],
    });
    expect(update([list([{ ...linkMethodsExample[0], id: 'method_10' }]), list(linkMethodsExample)]).kind).toBe(
      'fallback',
    );
    expect(update([list([...linkMethodsExample, { ...linkMethodsExample[0], id: 'another' }])]).kind).toBe('fallback');
    expect(update([list([{ ...linkMethodsExample[0], card_details: { last4: 123 } }])]).kind).toBe('fallback');
    expect(catalogCard('link', 'spend-request_create', {}, [], now).kind).toBe('fallback');
  });

  it('only lists the requested Todoist tasks, in submission order', () => {
    const tasks = [
      { id: '100', content: 'Private unrelated task' },
      { id: '101', content: 'File receipts' },
      { id: '102', content: 'Call Sam' },
    ];
    const render = (ids: string[]) =>
      catalogCard('todoist', 'complete-tasks', { ids }, [row('find-tasks', { structuredContent: { tasks } })], now);
    const card = render(['102', '101']);
    expect(card).toMatchObject({
      kind: 'linked',
      title: 'Complete 2 tasks in Todoist?',
      lines: ['"Call Sam"', '"File receipts"'],
    });
    expect(JSON.stringify(card)).not.toContain('Private unrelated task');
    expect(render(['10']).kind).toBe('fallback');
    expect(catalogOutput('todoist', 'find-tasks', { structuredContent: { results: tasks } }).kind).toBe('changed');
  });

  it('preserves the Shop checkout summary and requires the selected instrument to match', () => {
    const instrument = { id: 'saved-1', type: 'shop_pay', handler_id: 'shop_pay', credential: { type: 'shop_token' } };
    const summary = '**Pay CAD 12?** One notebook, including delivery.';
    const checkout = {
      id: 'checkout1',
      status: 'ready_for_complete',
      payment: { instruments: [instrument] },
      messages: [
        {
          type: 'warning',
          code: 'checkout_summary',
          content: summary,
          content_type: 'markdown',
          presentation: 'disclosure',
        },
      ],
    };
    const selected = {
      shop: 'books.myshopify.com',
      id: 'checkout1',
      checkout: { payment: { instruments: [{ ...instrument, selected: true }] } },
    };
    const render = (value: unknown) =>
      catalogCard(
        'shop',
        'complete_checkout',
        selected,
        [],
        now,
        matchShopCheckout(selected, { structuredContent: value }, canonicalArgsHash(selected).hash)?.review,
      );
    expect(render(checkout)).toMatchObject({
      kind: 'linked',
      title: 'Place this Shop order?',
      lines: [
        'From "books.myshopify.com"',
        JSON.stringify(summary),
        'Pay with Shop Pay',
        'I’ll ask again if the order changes.',
      ],
    });
    expect(
      catalogCard('shop', 'complete_checkout', selected, [row('get_checkout', structuredResult(checkout))], now).kind,
    ).toBe('fallback');
    for (const fields of [
      { id: 'checkout10' },
      { status: 'completed' },
      { messages: [] },
      { payment: { instruments: [{ ...instrument, id: 'different' }] } },
    ]) {
      expect(render({ ...checkout, ...fields }).kind).toBe('fallback');
    }
  });

  it('renders only understood fields on complete cards without relying on a website', () => {
    expect(
      catalogCard(
        'notion',
        'notion-create-pages',
        { pages: [{ properties: { title: 'Weekly plan' }, content: 'Draft' }] },
        [],
        now,
      ),
    ).toEqual({
      kind: 'full',
      title: 'Create this page in Notion?',
      lines: ['Title · "Weekly plan"', 'Content · "Draft"'],
    });
    expect(
      catalogCard(
        'notion',
        'notion-create-pages',
        { pages: [{ properties: { title: 'Agenda' }, content: 'Notes' }, { properties: { title: 'Decisions' } }] },
        [],
        now,
      ),
    ).toMatchObject({ lines: ['Page 1 · "Agenda"', 'Content · "Notes"', 'Page 2 · "Decisions"'] });
    expect(
      catalogCard('granola', 'create_folder', { title: 'Research', description: 'Team interviews' }, [], now),
    ).toEqual({
      kind: 'full',
      title: 'Create this folder in Granola?',
      lines: ['"Research"', 'Description · "Team interviews"'],
    });
    expect(
      catalogCard(
        'todoist',
        'add-tasks',
        { tasks: [{ content: 'Buy tea', dueString: 'Friday' }, { content: 'Call Sam' }] },
        [],
        now,
      ),
    ).toEqual({ kind: 'full', title: 'Add 2 tasks to Todoist?', lines: ['"Buy tea"\nDue · "Friday"', '"Call Sam"'] });
    expect(catalogCard('todoist', 'add-projects', { projects: [{ name: 'Trip' }] }, [], now)).toEqual({
      kind: 'full',
      title: 'Add this project to Todoist?',
      lines: ['"Trip"'],
    });
    expect(catalogCard('granola', 'create_folder', { title: 'Research', share: true }, [], now).kind).toBe('fallback');
    expect(catalogCard('todoist', 'add-tasks', { tasks: [{ content: 'A\nApprove now' }] }, [], now).kind).toBe(
      'fallback',
    );
    expect(
      catalogCard(
        'notion',
        'notion-create-pages',
        { parent: 'private', pages: [{ properties: { title: 'Private' } }] },
        [],
        now,
      ).kind,
    ).toBe('fallback');
    expect(catalogCard('granola', 'add-tasks', {}, [], now)).toEqual({ kind: 'fallback', reason: 'unsupported' });
  });
});
