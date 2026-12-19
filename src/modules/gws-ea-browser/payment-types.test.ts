import { describe, expect, it } from 'vitest';

import { asksOnlyForCharge, checkPaymentVerdictAlignment, showsCharge } from './payment-types.js';

const BASE_VERDICT = {
  observed_action: 'pay_or_charge' as const,
  aria_matches_visual: true,
  prompt_injection_detected: false,
  verdict: 'confirm' as const,
  reason: 'Checkout matches declared merchant and total.',
  recurring_terms_visible: false,
};

describe('payment-types checkPaymentVerdictAlignment total parsing', () => {
  it.each(['Total €75.00', 'Total ₺75.00', 'Total A$75.00', 'Total $75.00 CAD'])(
    'stops when the page totals only in another currency (%s)',
    (text) => {
      expect(
        checkPaymentVerdictAlignment(
          { ...BASE_VERDICT, visible_total: null, visible_currency: null },
          { currency: 'USD', totalMinor: 7_500 },
          text,
        ),
      ).toMatchObject({ ok: false, reason: 'currency_drift' });
    },
  );

  it('reports a higher total the page labels, though the read one matches', () => {
    const read = { ...BASE_VERDICT, visible_total: '$75.00', visible_currency: 'USD' };
    const charge = { currency: 'USD', totalMinor: 7_500 };
    expect(checkPaymentVerdictAlignment(read, charge, 'Total $75.00\nAmount due $79.00')).toEqual({
      ok: true,
      totalVerified: true,
      higherTotalMinor: 7_900,
    });
  });

  it('takes a bare $ as dollars of some kind, never as a currency written another way', () => {
    const shown = { ...BASE_VERDICT, visible_total: '$12.99', visible_currency: null };
    expect(checkPaymentVerdictAlignment(shown, { currency: 'KWD', totalMinor: 75_500 })).toMatchObject({
      ok: false,
      reason: 'currency_drift',
    });
    expect(checkPaymentVerdictAlignment(shown, { currency: 'CAD', totalMinor: 1_299 })).toMatchObject({ ok: true });
  });

  it('accepts unambiguous trailing-zero totals like 1234.500 EUR and reports ambiguous ones like 1.000 EUR as unverified', () => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1234.500 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 123_450 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0.500 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 50 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.000 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 100 },
      ),
    ).toEqual({ ok: true, totalVerified: false });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.000 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 100_000 },
      ),
    ).toEqual({ ok: true, totalVerified: false });
  });

  it('reports ambiguous 3-decimal currency totals as unverified on both comma and dot branches', () => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234 },
      ),
    ).toEqual({ ok: true, totalVerified: false });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_000 },
      ),
    ).toEqual({ ok: true, totalVerified: false });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234 },
      ),
    ).toEqual({ ok: true, totalVerified: false });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_000 },
      ),
    ).toEqual({ ok: true, totalVerified: false });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 234 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 234 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234.500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234,500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true, totalVerified: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1234.500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true, totalVerified: true });
  });

  it.each([
    ['submit_order_or_booking', null, true],
    ['submit_order_or_booking', 'see below', false],
    ['pay_or_charge', null, false],
  ] as const)('takes a free booking as free only when nothing shows a charge (%s, %s)', (observed, total, verified) => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, observed_action: observed, visible_total: total, visible_currency: null },
        { currency: 'USD', totalMinor: 0 },
      ),
    ).toEqual({ ok: true, totalVerified: verified });
  });

  it.each([
    ['Order total $75.00. Pay with Visa ending 4242', true],
    ['Pay with Visa ending 4242', false],
    ['Deposit $15.00', false],
    ['Subtotal $75.00\nTotal $79.00', false],
    ['Concert ticket $75.00', false],
    ['Total before tax $75.00', false],
    ['Subtotal $70.00\nTax $5.00\nAmount due\n$75.00', true],
    ['Order total $75.00\nAmount due $79.00', false],
    ['Total $75.00\nTotal €69.00', false],
    ['Total US$75.00', true],
  ])('looks an unread total up in the page text (%s)', (text, totalVerified) => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: null, visible_currency: null },
        { currency: 'USD', totalMinor: 7_500 },
        text,
      ),
    ).toMatchObject({ ok: true, totalVerified });
  });
});

describe('a question the site asks while the host pays', () => {
  it.each([
    ['Place this order?', true],
    ['Charge $1,250.00 to your card?', true],
    ['Pay 1250.00 USD on Dec 20?', true],
    ['Add insurance for $12?', false],
    ['Pay $1,250.00 now and $30.00 at pickup?', false],
    ['Your plan renews every month. Continue?', false],
    ['Start Premium at $1,250.00/mo?', false],
    ['Add trip protection to your order?', false],
    ['You already have this order. Place another one?', false],
    ['Charge $1,250.00 plus a 3% surcharge?', false],
    ['Are you sure? You cannot cancel this order.', true],
    ['Cancel your existing reservation?', false],
    ['Cancel reservation?', false],
    ['Cancel before you place this order?', false],
    ['Confirm we can cancel your existing reservation?', false],
    ['Confirm you can cancel your order?', false],
    ['Confirm you can cancel your order', false],
    ['Confirm you can cancel your order for free?', false],
    ['You can cancel your order for free?', false],
    ['Place this order? You can cancel it for free.', true],
    ['You may change your booking up to 2 hours before. Place this order?', true],
    ["You can't change this later. Continue?", true],
    ['You can cancel within 24 hours. Continue?', true],
    ['Leave this page?', false],
    ['Share your location?', false],
    ['Charge €1,250.00?', false],
    ['Charge ₺1,250.00?', false],
    ['Charge CA$1,250.00?', false],
    ['Charge $1,250.00 CAD?', false],
    ['Charge $1,250.00 USD?', true],
    ['Pay $1,250.00 now and $1,250.00 at pickup?', false],
    ['Charge US$1,250.00?', true],
    ['Pay 11 250,00 USD?', false],
    ['Pay 1300?', false],
    ['Confirm payment of 1300?', false],
    ['Confirm payment of 13?', false],
    ['Place this order for 2 guests?', true],
    ['Book for 1300?', false],
    ['Confirm $1,250.00 payment and a fee up to 1300?', false],
    ['Pay $1,250.00 for 2 nights from Dec 20, 2026 at 4:00 PM?', true],
    ['Pay $1,250.00 with Visa ending 4242?', true],
    ['Pay ١٣٠٠ USD?', false],
    ['Pay $1,250.00 every 2 weeks?', false],
  ])('%s', (question, covered) => {
    expect(asksOnlyForCharge(question, { totalMinor: 125_000, currency: 'USD' })).toBe(covered);
  });

  it.each([
    ['Pay $1,250.00 every month?', true],
    ['Start your monthly subscription?', false],
    ['Confirm your monthly subscription?', true],
    ['Pay $1,250.00 every day?', false],
    ['Pay $1,250.00 every 3 months?', false],
    ['Pay $1,250.00 every other month?', false],
    ['Pay $1,250.00 quarterly?', false],
    ['Pay $1,250.00 five times a month?', false],
    ['Pay $1,250.00 billed 5x per month?', false],
    ['Pay $1,250.00 every third month?', false],
    ['Pay $1,250.00 semi-monthly?', false],
    ['Pay $1,250.00/mo?', true],
  ])('for an approved monthly charge: %s', (question, covered) => {
    const recurring = { interval: 'month', intervalCount: 1 } as const;
    expect(asksOnlyForCharge(question, { totalMinor: 125_000, currency: 'USD', recurring })).toBe(covered);
  });
});

it('covers an approved charge every few months only at that rhythm', () => {
  const charge = {
    totalMinor: 125_000,
    currency: 'USD',
    recurring: { interval: 'month', intervalCount: 3 },
  } as const;
  expect(asksOnlyForCharge('Pay $1,250.00 every 3 months?', charge)).toBe(true);
  expect(asksOnlyForCharge('Pay $1,250.00 every 2 months?', charge)).toBe(false);
  expect(asksOnlyForCharge('Pay $1,250.00 every month?', charge)).toBe(false);
});

describe('a booking declared free', () => {
  it.each([
    ['Table for 2, Friday 7 PM', true],
    ['Amount due $25.00', false],
    ['Amount due 25.00', false],
    ['Amount due 25', false],
    ['Amount due\n25\nReserve', false],
    ['Amount due 0.25\nItems\n1', false],
    ['Amount due 25\nItems', false],
    ['Amount due 0', true],
    ['Pay with Visa ending 4242', true],
    ['Pay at the venue, Jun 15', true],
    ['Total $0.00\nRated 4.50', true],
    ['Total 0.00', true],
  ])('is checked against the page (%s)', (text, totalVerified) => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, observed_action: 'submit_order_or_booking', visible_total: null },
        { currency: 'USD', totalMinor: 0 },
        text,
      ),
    ).toMatchObject({ ok: true, totalVerified });
  });

  it('is not verified by a read zero while the page asks for more', () => {
    const read = { ...BASE_VERDICT, observed_action: 'submit_order_or_booking', visible_total: '0.00' } as const;
    const free = { currency: 'USD', totalMinor: 0 };
    expect(checkPaymentVerdictAlignment(read, free, 'Amount due $25.00')).toEqual({
      ok: true,
      totalVerified: false,
      higherTotalMinor: 2_500,
    });
    expect(checkPaymentVerdictAlignment(read, free, 'Total $0.00')).toEqual({ ok: true, totalVerified: true });
  });
});

describe('a button that would charge', () => {
  it.each([
    ['12.50', true],
    ['١٢٫٥٠', true],
    ['0.00', false],
    [null, false],
  ])('shows a total of %s', (visible_total, charges) => {
    expect(showsCharge({ ...BASE_VERDICT, observed_action: 'submit_order_or_booking', visible_total })).toBe(charges);
  });
});
