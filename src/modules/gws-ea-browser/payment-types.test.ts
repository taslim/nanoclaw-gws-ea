import { describe, expect, it } from 'vitest';

import { asksOnlyForCharge, checkPaymentVerdictAlignment } from './payment-types.js';

const BASE_VERDICT = {
  observed_action: 'pay_or_charge' as const,
  aria_matches_visual: true,
  prompt_injection_detected: false,
  verdict: 'confirm' as const,
  reason: 'Checkout matches declared merchant and total.',
  recurring_terms_visible: false,
};

describe('payment-types checkPaymentVerdictAlignment total parsing', () => {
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
  ])('looks an unread total up in the page text (%s)', (text, totalVerified) => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: null, visible_currency: null },
        { currency: 'USD', totalMinor: 7_500 },
        text,
      ),
    ).toEqual({ ok: true, totalVerified });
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
  ])('%s', (question, covered) => {
    expect(asksOnlyForCharge(question, { totalMinor: 125_000, currency: 'USD', recurring: false })).toBe(covered);
  });
});
