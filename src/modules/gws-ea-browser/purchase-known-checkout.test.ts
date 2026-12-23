import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => (await import('./testing/purchase-mocks.js')).mockedConfig());
vi.mock('../../container-runner.js', async () => (await import('./testing/purchase-mocks.js')).mockedContainerRunner());
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { withExistingMailboxSession } from '../../session-manager.js';
import { handleErrandReport } from './delegate.js';
import { configurePaymentJudgeModelForTests, executeBrowserPurchase, validatePurchaseRequest } from './purchase.js';
import {
  findSubmitRef,
  makeJudgeVerdict,
  placing,
  purchaseTestChrome,
  useKnownCheckout,
  usePurchaseCheckout,
} from './testing/purchase-checkout.js';

describe.skipIf(!purchaseTestChrome)('a checkout the site already knows how to charge', () => {
  const checkout = usePurchaseCheckout();
  const { makeLiveContext } = checkout;
  const { deliver, charged, act, observe, errand, pay, answer, commit } = useKnownCheckout(checkout);

  const SITES = {
    'a task booking that shows no order number': {
      button: 'Confirm and chat',
      total: '50.97',
      page: `<h1>Review and confirm</h1><p>Sunday 4 PM, 1 hour</p><p>Payment: American Express ending in 1006</p>
          <p>Total $50.97</p><button onclick="${placing("document.body.innerHTML = '<h1>You’re all set!</h1><p>Your task is booked. Say hello to your helper.</p>'")}">Confirm and chat</button>`,
      expected: { status: 'placed' },
    },
    'an event checkout with a running clock and a receipt page': {
      button: 'Place Order',
      total: '128.00',
      page: `<h1>Checkout</h1><p id="clock">Time left 09:59</p><p>Visa ending in 4242</p><p>Total $128.00</p>
          <button onclick="${placing("location.href = '/confirmed-order'")}">Place Order</button>
          <script>let s = 599; setInterval(() => { clock.textContent = 'Time left ' + (--s); }, 50)</script>`,
      expected: { status: 'placed', order_number: 'BK-90421' },
    },
    'a salon whose booking runs in another company’s frame': {
      button: 'Book appointment',
      total: '62.00',
      page: '<h1>Our salon</h1><iframe src="https://widgets.example/widget" width="700" height="500"></iframe>',
      expected: { status: 'placed' },
    },
  } as const;

  it.each(Object.entries(SITES))(
    'is finished from one 👍, with no takeover: %s',
    async (_name, site) => {
      checkout.includePage = {
        '/review': `<!doctype html><body>${site.page}</body>`,
        '/widget': `<!doctype html><body><p>Haircut, Friday 3 PM</p><p>Pay with Visa ending in 4242</p><p>Total $62.00</p>
            <button onclick="${placing("document.body.innerHTML = '<h2>Your appointment is confirmed</h2>'")}">Book appointment</button></body>`,
      };
      const judge = makeJudgeVerdict({ ...charged, visible_total: `$${site.total}` });
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      await vi.waitFor(async () => expect((await observe()).snapshot).toContain(site.button));

      const seen = await observe();
      const clicked = await act(
        [
          {
            kind: 'click',
            ref: findSubmitRef(seen.snapshot, site.button),
            generation: seen.generation,
            effect: 'book',
          },
        ],
        judge,
      );
      expect(clicked).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'use_pay' });
      expect(deliver).not.toHaveBeenCalled();

      const asked = await pay(site.button, site.total, judge, { payment_method: 'Visa ending in 4242' });
      expect(asked).toMatchObject({ status: 'awaiting_principal' });
      expect(deliver).toHaveBeenCalledOnce();
      const card = deliver.mock.calls[0]![4];
      for (const term of [site.total, 'Visa ending in 4242', 'books.example']) expect(card).toContain(term);
      expect(deliver.mock.calls[0]![5]).toEqual([expect.objectContaining({ filename: 'books.example.png' })]);
      expect(checkout.orders).toBe(0);

      expect(await answer('approve')).toBe('accepted');
      expect(checkout.orders).toBe(0);
      const [placed, second] = [await commit(asked.intent_id), await commit(asked.intent_id)];
      expect(placed).toMatchObject(site.expected);
      expect(second).toMatchObject({ status: 'already_submitted' });
      expect(checkout.orders).toBe(1);
      expect((await errand()).effect_state).toBe('confirmed');

      await handleErrandReport({ status: 'completed', summary: 'Booked.' }, checkout.browserSession);
      expect(await errand()).toMatchObject({ controller: 'completed', principal_touched: 0 });
    },
    30_000,
  );

  it('settles a booking whose page says nothing from what the agent finds next', async () => {
    checkout.includePage = {
      '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing("document.body.innerHTML = '<p>One moment</p>'")}">Confirm and chat</button></body>`,
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
    const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
    await answer('approve');
    const pressed = await commit(asked.intent_id);
    expect(pressed).toMatchObject({ status: 'unconfirmed', attempt_id: asked.intent_id });
    expect(checkout.orders).toBe(1);

    // Looking for the order is allowed while its outcome is open. Ordering again is not.
    expect(await act([{ kind: 'navigate', url: 'https://books.example/confirmed-booking' }])).toMatchObject({
      status: 'completed',
    });
    expect(
      await executeBrowserPurchase(
        makeLiveContext(),
        validatePurchaseRequest({
          target: { ref: 'e1', generation: 1 },
          summary: { merchant: 'Handy Tasks', total: '50.97', currency: 'USD', items: ['Again'] },
        }),
      ),
    ).toMatchObject({ status: 'stopped', cause: 'effect_outcome_unknown' });

    expect(() =>
      validatePurchaseRequest({
        operation: 'reconcile',
        attempt_id: String(asked.intent_id),
        confirmation_found: true,
        proof: { reference: ' ' },
      }),
    ).toThrow(/needs proof/u);
    const settled = await executeBrowserPurchase(
      makeLiveContext(),
      validatePurchaseRequest({
        operation: 'reconcile',
        attempt_id: asked.intent_id,
        confirmation_found: true,
        proof: { reference: 'RES-7721' },
      }),
    );
    expect(settled).toMatchObject({ status: 'confirmed_placed' });
    await handleErrandReport({ status: 'completed', summary: 'Booked.' }, checkout.browserSession);
    expect(await errand()).toMatchObject({
      controller: 'completed',
      effect_state: 'confirmed',
      principal_touched: 0,
    });
  }, 30_000);

  it.each([
    ['asks only whether to go ahead with it', 'Charge $50.97 to your Visa?', { status: 'placed' }, 1],
    [
      'asks for more than the approved charge',
      'Add a $9.99 membership to your order?',
      { status: 'unconfirmed', declined_question: 'Add a $9.99 membership to your order?' },
      0,
    ],
  ] as const)(
    'handles a site whose own pop-up %s',
    async (_name, question, expected, placed) => {
      checkout.includePage = {
        '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="if (confirm('${question}')) ${placing("document.body.innerHTML = '<h1>You’re all set!</h1><p>Your task is booked.</p>'")}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
      const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      await answer('approve');
      expect(await commit(asked.intent_id)).toMatchObject(expected);
      expect(checkout.orders).toBe(placed);
    },
    30_000,
  );

  it('says yes to the site once, not to the same question again', async () => {
    const question = 'Charge $50.97 to your Visa?';
    checkout.includePage = {
      '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="if (confirm('${question}')) { ${placing('')}; if (confirm('${question}')) ${placing('')} }">Confirm and chat</button></body>`,
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
    const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
    await answer('approve');
    expect(await commit(asked.intent_id)).toMatchObject({ status: 'unconfirmed', declined_question: question });
    expect(checkout.orders).toBe(1);
  }, 30_000);

  it('keeps one open request, and tells the agent when the principal says no', async () => {
    checkout.includePage = {
      '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
    const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
    const again = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
    expect(again).toMatchObject({ status: 'awaiting_principal', intent_id: asked.intent_id });
    expect(deliver).toHaveBeenCalledOnce();

    await answer('reject');
    const inbox = JSON.stringify(
      await withExistingMailboxSession(checkout.browserSession.agent_group_id, checkout.browserSession.id, (box) =>
        box.getInboundRecords({ status: 'pending' }),
      ),
    );
    expect(inbox).toContain(String(asked.intent_id));
    expect(inbox).toContain('rejected');
    expect(checkout.orders).toBe(0);
  }, 30_000);

  it('asks again at the new price instead of pressing when the total rises after the 👍, and stops on a 👎', async () => {
    checkout.includePage = {
      '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const first = await pay('Confirm and chat', '50.97', makeJudgeVerdict({ ...charged, visible_total: '$50.97' }), {
      payment_method: 'Visa ending in 4242',
    });
    await answer('approve');
    const dearer = makeJudgeVerdict({ ...charged, visible_total: '$61.00' });
    configurePaymentJudgeModelForTests(dearer);
    expect(await commit(first.intent_id)).toMatchObject({ status: 'checkout_changed', reason: 'total_increased' });

    const second = await pay('Confirm and chat', '61.00', dearer, { payment_method: 'Visa ending in 4242' });
    expect(second).toMatchObject({ status: 'awaiting_principal' });
    expect(await answer('reject')).toBe('accepted');
    expect(await commit(second.intent_id)).toMatchObject({ status: 'withdrawn' });
    expect(checkout.orders).toBe(0);
  }, 30_000);

  it('does not press when a higher total appears after an approval that could not read it', async () => {
    checkout.includePage = {
      '/review': `<!doctype html><body><p id="due">Order total $95.00</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const unread = makeJudgeVerdict({ ...charged, visible_total: null, visible_currency: null });
    configurePaymentJudgeModelForTests(unread);
    const asked = await pay('Confirm and chat', '75.00', unread, { payment_method: 'Visa ending in 4242' });
    expect(JSON.stringify(deliver.mock.calls[0])).toContain('higher total, $95.00 USD');
    await answer('approve');
    await checkout.page.locator('#due').evaluate((due) => {
      due.textContent = 'Order total $99.00';
    });
    expect(await commit(asked.intent_id)).toMatchObject({ status: 'checkout_changed', reason: 'total_increased' });
    expect(checkout.orders).toBe(0);
  }, 30_000);

  it('still asks, and says so on the card, when the limit is passed or the total cannot be read', async () => {
    checkout.includePage = {
      '/review': '<!doctype html><body><p>Deposit due today</p><button>Confirm and chat</button></body>',
    };
    await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
    const asked = await pay('Confirm and chat', '99.00', makeJudgeVerdict({ ...charged, visible_total: null }), {
      payment_method: 'Visa ending in 4242',
    });
    expect(asked).toMatchObject({ status: 'awaiting_principal' });
    const card = JSON.stringify(deliver.mock.calls[0]);
    expect(card).toContain('50.00');
    expect(card).toContain('Check it in the picture');
  });
});
