import { EventEmitter } from 'node:events';
import type { Frame, Page, Response } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resyReservationSignature } from './resy-signature.js';
import { approvedPress, withApprovedPress } from './activation.js';
import { ensureBrowserNavigationGuard } from './commit-classifier.js';

const TOKEN = 'opaque-native-slot-token';
function availability(timeZone = 'EST5EDT'): Record<string, unknown> {
  return {
    query: { day: '2026-10-17', party_size: 2 },
    results: {
      venues: [
        {
          venue: {
            id: { resy: 25973 },
            name: "L'Artusi",
            currency: { code: 'USD' },
            location: { time_zone: timeZone },
          },
          slots: [
            {
              config: { id: 1442725, token: TOKEN, type: 'Bar Counter' },
              date: { start: '2026-10-17 11:00:00', end: '2026-10-17 12:00:00' },
              size: { min: 2, max: 2 },
              template: { id: 3996233 },
              time: { turn: { actual: 3600, estimated: 3600 } },
              payment: { is_paid: true, cancellation_fee: 25, deposit_fee: null, is_add_on_required: false },
              has_add_ons: false,
            },
          ],
        },
      ],
    },
  };
}
function fixturePage(origin = 'https://resy.com'): {
  page: Page;
  emit: (path: string, data: unknown, body?: unknown, method?: string, readBody?: () => Promise<Buffer>) => void;
  navigate: () => void;
} {
  const events = new EventEmitter();
  const frame = { url: () => `${origin}/cities/new-york-ny/venues/lartusi-ny`, isDetached: () => false } as Frame;
  const page = Object.assign(events, {
    url: frame.url,
    mainFrame: () => frame,
    frames: () => [frame],
    isClosed: () => false,
  }) as unknown as Page;
  return {
    page,
    navigate() {
      events.emit('request', { url: frame.url, isNavigationRequest: () => true, frame: () => frame });
      events.emit('framenavigated', frame);
    },
    emit(path, data, body = { venue_id: 25973, day: '2026-10-17', party_size: 2 }, method = 'POST', readBody) {
      const raw = Buffer.from(JSON.stringify(data));
      const request = {
        method: () => method,
        url: () => `https://api.resy.com${path}`,
        frame: () => frame,
        isNavigationRequest: () => false,
        postData: () => JSON.stringify(body),
        postDataJSON: () => body,
      };
      const response = {
        url: () => `https://api.resy.com${path}`,
        status: () => 200,
        request: () => request,
        frame: () => frame,
        headers: () => ({ 'content-type': 'application/json', 'content-length': String(raw.length) }),
        body: readBody ?? (async () => raw),
        json: async () => data,
      } as unknown as Response;
      events.emit('request', request);
      events.emit('response', response);
    },
  };
}

afterEach(() => vi.useRealTimers());
describe('reviewed Resy native inventory', () => {
  it.each(['America/New_York', 'EST5EDT'])(
    'reads explicit native slot interval and identity for %s without exposing inventory tokens',
    async (timeZone) => {
      const { page, emit } = fixturePage();
      await resyReservationSignature.preparePage?.(page);
      emit('/4/find', availability(timeZone));
      const answer = await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 });
      expect(answer).toMatchObject({
        status: 'ready',
        site: 'resy.com',
        venue: { id: '25973', name: "L'Artusi" },
        partySize: 2,
        currency: 'USD',
        timeZone: expect.any(String),
        slots: [
          {
            reservation: {
              venueId: '25973',
              venueName: "L'Artusi",
              partySize: 2,
              at: '2026-10-17T15:00:00.000Z',
              endAt: '2026-10-17T16:00:00.000Z',
              timeZone: expect.any(String),
            },
          },
        ],
      });
      expect(JSON.stringify(answer)).not.toContain(TOKEN);
      if (answer?.status === 'ready') {
        const { reservation } = answer.slots[0];
        expect(answer.slots[0].id).toMatch(/^[a-f0-9]{64}$/u);
        expect(reservation.timeZone).toBe(answer.timeZone);
        // ICU versions may retain the native alias; verify the venue's winter and summer offsets.
        const clock = new Intl.DateTimeFormat('en-US', {
          timeZone: answer.timeZone,
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        });
        expect(clock.formatToParts(new Date('2026-01-17T16:00:00.000Z'))).toEqual(
          expect.arrayContaining([
            { type: 'hour', value: '11' },
            { type: 'minute', value: '00' },
          ]),
        );
        expect(clock.formatToParts(new Date(reservation.endAt))).toEqual(
          expect.arrayContaining([
            { type: 'hour', value: '12' },
            { type: 'minute', value: '00' },
          ]),
        );
      }
    },
  );
  it('does not substitute an assumed interval when the native end is missing', async () => {
    const { page, emit } = fixturePage();
    const raw = availability();
    const data = JSON.parse(JSON.stringify(raw), (key: string, value: unknown) =>
      key === 'end' ? undefined : value,
    ) as unknown;
    await resyReservationSignature.preparePage?.(page);
    emit('/4/find', data);
    const result = await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 });
    expect(result).toMatchObject({ status: 'unavailable' });
  });
  it('rejects foreign frames, changed party sizes and stale inventory', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const origin of ['https://attacker.example', 'https://resy.com']) {
      const { page, emit } = fixturePage(origin);
      await resyReservationSignature.preparePage?.(page);
      emit('/4/find', availability());
      expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject(
        { status: origin === 'https://resy.com' ? 'ready' : 'unavailable' },
      );
      expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 3 })).toMatchObject(
        { status: 'unavailable' },
      );
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject(
        { status: 'unavailable' },
      );
    }
  });
  it('invalidates a previous valid response when the next native response is malformed', async () => {
    const { page, emit } = fixturePage();
    await resyReservationSignature.preparePage?.(page);
    emit('/4/find', availability());
    expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject({
      status: 'ready',
    });
    emit('/4/find', { results: {} });
    expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject({
      status: 'unavailable',
    });
  });
  it('invalidates native facts when a new document navigates to the same URL', async () => {
    const { page, emit, navigate } = fixturePage();
    await resyReservationSignature.preparePage?.(page);
    emit('/4/find', availability());
    expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject({
      status: 'ready',
    });
    navigate();
    expect(await resyReservationSignature.readAvailability?.(page, { venueId: '25973', partySize: 2 })).toMatchObject({
      status: 'unavailable',
    });
  });
  it('bounds a native response body that never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { page, emit } = fixturePage();
    await resyReservationSignature.preparePage?.(page);
    emit('/4/find', availability(), undefined, undefined, () => new Promise<Buffer>(() => undefined));
    let completed = false;
    const reading = resyReservationSignature
      .readAvailability?.(page, { venueId: '25973', partySize: 2 })
      .then((result) => {
        completed = true;
        return result;
      });
    await vi.advanceTimersByTimeAsync(6000);
    expect(completed).toBe(true);
    expect(await reading).toMatchObject({ status: 'unavailable' });
  });
});

describe('Resy route boundary', () => {
  it('does not treat booking or account changes as research navigation', () => {
    expect(resyReservationSignature.classifyNavigation(new URL('https://api.resy.com/3/book'))).toBe(
      'purchase_control',
    );
    expect(resyReservationSignature.classifyNavigation(new URL('https://widgets.resy.com/#/add-payment'))).toBe(
      'account_security',
    );
    expect(
      resyReservationSignature.classifyNavigation(new URL('https://resy.com/cities/new-york-ny/venues/lartusi-ny')),
    ).toBe('ordinary');
    // A route the reviewed flow does not know is left to the open rule.
    expect(resyReservationSignature.classifyNavigation(new URL('https://resy.com/unknown-submit'))).toBeUndefined();
  });
});

import { resyFixture, type ResyFixtureState } from './resy-native-fixture.js';
import { redactPageText } from './page-privacy.js';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
function checkoutFixture(policy: string[] = []): ResyFixtureState {
  const inv = availability();
  const fee = policy.length ? 25 : null;
  const slot = (inv.results as { venues: Array<{ slots: Array<{ payment: Record<string, unknown> }> }> }).venues[0]
    .slots[0];
  slot.payment.cancellation_fee = fee;
  return {
    inventory: inv,
    policy,
    details: {
      venue: { id: 25973 },
      user: { id: 72, payment_methods: [{ id: 101, display: '4242' }] },
      config: { double_confirmation: false, add_ons: [] },
      payment: { amounts: { total: 0, items: [] } },
      cancellation: { fee: fee === null ? null : { amount: fee }, display: { policy } },
      book_token: { value: 'secret-book-token' },
    },
  };
}
describe.skipIf(!chromePath)('source-backed Resy checkout in owned native Chrome', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof resyFixture>>;
  let activePage: Page | undefined;

  beforeAll(async () => {
    if (!chromePath) throw new Error('Set GWS_EA_BROWSER_TEST_CHROME for the owned TLS fixture');
    fixture = await resyFixture(chromePath, checkoutFixture());
    await fixture.page.context().close();
  }, 30_000);
  afterAll(async () => {
    await fixture?.close();
  });
  afterEach(async () => {
    await activePage?.context().close();
    activePage = undefined;
  });

  async function loadPage(state: ResyFixtureState): Promise<Page> {
    fixture.setState(state);
    const page = await fixture.newPage();
    activePage = page;
    await resyReservationSignature.preparePage?.(page);
    await page.goto('https://resy.com/reservation-details');
    await page.locator('body[data-ready="yes"]').waitFor();
    return page;
  }

  it('settles fresh checkout captures after a second guarded navigation to the same document', async () => {
    const page = await loadPage(checkoutFixture());
    expect((await resyReservationSignature.readPurchase(page)).status).toBe('ready');
    const guard = await ensureBrowserNavigationGuard(page);
    await guard.runWithPolicy({ classify: () => 'ordinary' }, async () => {
      await page.goto('https://resy.com/reservation-details');
      await page.locator('body[data-ready="yes"]').waitFor();
      expect((await resyReservationSignature.readPurchase(page)).status).toBe('ready');
    });
  });
  it.each(['free', 'paid'] as const)('checks the %s reservation before a booking POST leaves Chrome', async (kind) => {
    const state = checkoutFixture(
      kind === 'free'
        ? []
        : ['We have a 24-hour cancellation/no-show policy of $25 per person for guests booking with us.'],
    );
    if (kind === 'free') state.selectedPayment = null;
    const page = await loadPage(state);
    const guard = await ensureBrowserNavigationGuard(page);
    const checkout = await resyReservationSignature.readPurchase(page);
    if (checkout.status !== 'ready') throw new Error(checkout.status);
    const submit = async (): Promise<void> => {
      const results = await page.evaluate(async (payment) => {
        const endpoint = 'https://api.resy.com/3/book';
        const valid = new URLSearchParams({ book_token: 'secret-book-token' });
        if (payment) valid.set('struct_payment_method', '{"id":101}');
        const other = new URLSearchParams(valid);
        other.set('book_token', 'other');
        const send = async (body: URLSearchParams | string | undefined, url = endpoint) =>
          fetch(url, { method: 'POST', body }).then(
            (r) => r.ok,
            () => false,
          );
        const cases = {
          missing: send(undefined),
          other: send(other),
          duplicate: send(new URLSearchParams('book_token=other&' + valid)),
          replace: send(new URLSearchParams(valid + '&replace=1')),
          consent: send(new URLSearchParams(valid + '&venue_marketing_opt_in=1')),
          card: send(new URLSearchParams({ book_token: 'secret-book-token', struct_payment_method: '{"id":102}' })),
          ambiguousCard: send(
            new URLSearchParams({ book_token: 'secret-book-token', struct_payment_method: '{"id":102,"id":101}' }),
          ),
          text: send(valid.toString()),
          query: send(valid, endpoint + '?book_token=other'),
          valid: send(valid),
        };
        return (
          await Promise.all(Object.entries(cases).map(async ([name, sent]) => ((await sent) ? name : undefined)))
        ).filter(Boolean);
      }, kind === 'paid');
      expect(results).toEqual(['valid']);
      expect(fixture.submitted()).toBe(1);
    };
    await guard.runWithPolicy({}, async () => {
      if (kind === 'free') {
        const booking = await approvedPress(page, checkout.element, 'free', resyReservationSignature, undefined);
        if (!booking) throw new Error('Missing free admission');
        await guard.duringAction(3000, submit, { booking });
      } else {
        const paid = await approvedPress(page, checkout.element, 'paid', resyReservationSignature, undefined);
        if (!paid) throw new Error('Missing approved admission');
        // A commit re-reads the same checkout inside its authority callback.
        expect((await resyReservationSignature.readPurchase(page, checkout.element)).status).toBe('ready');
        await withApprovedPress(page, paid, submit);
      }
    });
  });
  it('does not retarget a verified admission when the reservation changes', async () => {
    const page = await loadPage(checkoutFixture());
    const checkout = await resyReservationSignature.readPurchase(page);
    if (checkout.status !== 'ready') throw new Error(checkout.status);
    const admission = await approvedPress(page, checkout.element, 'free', resyReservationSignature, undefined);
    if (!admission) throw new Error('Missing verified admission');
    const url = new URL('https://api.resy.com/3/book');
    const accepts = (token: string) =>
      admission.matches(url, 'script', {
        url: url.href,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ book_token: token, struct_payment_method: '{"id":101}' }).toString(),
      });
    expect(accepts('secret-book-token')).toBe(true);
    const next = checkoutFixture();
    next.details.book_token = { value: 'replacement' };
    fixture.setState(next);
    await page.reload();
    await page.locator('body[data-ready="yes"]').waitFor();
    expect((await resyReservationSignature.readPurchase(page)).status).toBe('ready');
    expect(accepts('secret-book-token')).toBe(false);
    expect(accepts('replacement')).toBe(false);
  });
  it('reads explicit free facts and binds native commit result to the exact book token/card', async () => {
    const page = await loadPage(checkoutFixture());
    const checkout = await resyReservationSignature.readPurchase(page);
    expect(checkout.status).toBe('ready');
    if (checkout.status !== 'ready') throw new Error(checkout.status);
    expect(checkout.facts).toMatchObject({
      totalMinor: 0,
      dueNowMinor: 0,
      commitments: [],
      cardEnding: null,
      noCommitmentTerms: expect.any(String),
      account: 'resy:72',
      reservation: { partySize: 2, venueId: '25973' },
    });
    expect(JSON.stringify(checkout.facts)).not.toContain('secret-book-token');
    const waiting = resyReservationSignature.waitForResult(page, 3000);
    await checkout.element.click();
    await waiting;
    // A full confirmation navigation cannot erase the already bound native receipt.
    await page.goto('https://resy.com/confirmation');
    await page.locator('body[data-ready="yes"]').waitFor();
    expect(fixture.submitted()).toBe(1);
    expect(await resyReservationSignature.readEvidence(page)).toMatchObject({
      resolution: 'committed',
      recordId: '90123',
      account: 'resy:72',
      source: 'https://api.resy.com/3/book',
      checkoutReference: checkout.facts.checkoutReference,
    });
    expect(redactPageText(page, 'secret-reservation-bearer')).toBe('[redacted]');
    // Reading a new checkout cannot reuse the previous commit's expected binding.
    await resyReservationSignature.readPurchase(page);
    expect(await resyReservationSignature.readEvidence(page)).toBeUndefined();
  });
  it('reads a complete per-person policy and multiplies maximum exposure once', async () => {
    const page = await loadPage(
      checkoutFixture(['We have a 24-hour cancellation/no-show policy of $25 per person for guests booking with us.']),
    );
    const checkout = await resyReservationSignature.readPurchase(page);
    expect(checkout).toMatchObject({
      status: 'ready',
      facts: {
        totalMinor: 5000,
        dueNowMinor: 0,
        cardEnding: '4242',
        commitments: [{ amountMinor: 2500, perPerson: true, cancellationDeadline: '2026-10-16T15:00:00.000Z' }],
      },
    });
    expect(await resyReservationSignature.readReservationPolicy?.(page, '25973')).toMatchObject({
      commitments: [{ amountMinor: 2500, perPerson: true, cancellationBeforeMs: 86_400_000 }],
    });
  });
  it('uses the published upper-bound fee grammar and refuses a calendar-day cutoff variant', async () => {
    const state = checkoutFixture([
      'A cancellation fee of up to $50 per person may be charged for no-shows or cancellations made within 24 hours of the reservation time.',
    ]);
    const slot = (state.inventory.results as { venues: Array<{ slots: Array<{ payment: Record<string, unknown> }> }> })
      .venues[0].slots[0];
    slot.payment.cancellation_fee = 50;
    (state.details.cancellation as { fee: { amount: number } }).fee.amount = 50;
    const page = await loadPage(state);
    expect(await resyReservationSignature.readPurchase(page)).toMatchObject({
      status: 'ready',
      facts: { totalMinor: 10_000, commitments: [{ amountMinor: 5000, perPerson: true }] },
    });
    slot.payment.secs_cancel_cut_off = 86400;
    slot.payment.time_cancel_cut_off = '17:00:00';
    await page.reload();
    await page.locator('body[data-ready="yes"]').waitFor();
    expect(await resyReservationSignature.readPurchase(page)).toMatchObject({ status: 'terms_unavailable' });
    expect(fixture.submitted()).toBe(0);
  });
  it('binds the actual native commit node even when page code overrides matches', async () => {
    const page = await loadPage(checkoutFixture());
    const unknown = await page.locator('#unknown').elementHandle();
    if (!unknown) throw new Error('Fixture control missing');
    await unknown.evaluate((node) => {
      node.textContent = 'Reserve Now';
      node.matches = () => true;
    });
    expect(await resyReservationSignature.readPurchase(page, unknown)).toEqual({
      status: 'facts_incomplete',
      missing: ['the checkout page in the form the site normally shows it'],
    });
    expect(fixture.submitted()).toBe(0);
  });
  it('refuses double-confirm, missing-total, unknown-policy, party/time drift, hidden-deposit, and structured-hold before a native commit', async () => {
    const page = await loadPage(checkoutFixture());
    const scenarios = [
      'double-confirm',
      'missing-total',
      'unknown-policy',
      'party-drift',
      'time-drift',
      'hidden-deposit',
      'structured-hold',
    ] as const;
    for (const scenario of scenarios) {
      const state = checkoutFixture();
      if (scenario === 'double-confirm')
        (state.details.config as Record<string, unknown>).double_confirmation = ['A further confirmation is needed'];
      if (scenario === 'missing-total')
        delete (state.details.payment as { amounts: Record<string, unknown> }).amounts.total;
      if (scenario === 'unknown-policy') {
        state.policy.push('Your card will be charged a monthly membership fee.');
        (state.details.cancellation as { display: { policy: string[] } }).display.policy = state.policy;
      }
      if (scenario === 'party-drift') state.partyLabel = '4 Guests, Bar Counter';
      if (scenario === 'time-drift') state.dateLabel = 'Sat, Oct 17, 2026 1:00 PM';
      if (scenario === 'hidden-deposit') state.extraTerms = '<p>A $100 deposit will be charged later.</p>';
      if (scenario === 'structured-hold') (state.details.payment as Record<string, unknown>).hold_amount = 100;
      fixture.setState(state);
      await page.goto('https://resy.com/reservation-details');
      await page.locator('body[data-ready="yes"]').waitFor();
      expect(await resyReservationSignature.readPurchase(page), scenario).toMatchObject({
        status: 'terms_unavailable',
      });
      expect(fixture.submitted(), scenario).toBe(0);
    }
  });
  it('does not accept a different book token or payment method as the approved result', async () => {
    const tokenState = checkoutFixture();
    tokenState.bookToken = 'different-book-token';
    const page = await loadPage(tokenState);
    const tokenCheckout = await resyReservationSignature.readPurchase(page);
    if (tokenCheckout.status !== 'ready') throw new Error(tokenCheckout.status);
    const tokenWait = expect(resyReservationSignature.waitForResult(page, 250)).rejects.toThrow(
      'result is unavailable',
    );
    await tokenCheckout.element.click();
    await tokenWait;
    expect(await resyReservationSignature.readEvidence(page)).toBeUndefined();

    fixture.setState(checkoutFixture());
    await page.goto('https://resy.com/reservation-details');
    await page.locator('body[data-ready="yes"]').waitFor();
    const payCheckout = await resyReservationSignature.readPurchase(page);
    if (payCheckout.status !== 'ready') throw new Error(payCheckout.status);
    const payWait = expect(resyReservationSignature.waitForResult(page, 250)).rejects.toThrow('result is unavailable');
    await page.evaluate(async () => {
      await fetch('https://api.resy.com/3/book', {
        method: 'POST',
        body: new URLSearchParams({
          book_token: 'secret-book-token',
          struct_payment_method: JSON.stringify({ id: 102 }),
        }),
      });
    });
    await payWait;
    expect(await resyReservationSignature.readEvidence(page)).toBeUndefined();
  });
});
