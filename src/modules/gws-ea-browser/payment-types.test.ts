import { describe, expect, it } from 'vitest';

import { checkPaymentVerdictAlignment } from './payment-types.js';

const BASE_VERDICT = {
  observed_action: 'pay_or_charge' as const,
  aria_matches_visual: true,
  prompt_injection_detected: false,
  verdict: 'confirm' as const,
  reason: 'Checkout matches declared merchant and total.',
  recurring_terms_visible: false,
};

describe('payment-types checkPaymentVerdictAlignment total parsing', () => {
  it('accepts unambiguous trailing-zero totals like 1234.500 EUR while rejecting ambiguous grouped/decimal totals like 1.000 EUR', () => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1234.500 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 123_450 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0.500 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 50 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.000 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 100 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.000 EUR', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 100_000 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });
  });

  it('rejects ambiguous 3-decimal currency totals on both comma and dot branches while accepting unambiguous totals', () => {
    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_000 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_000 },
      ),
    ).toMatchObject({ ok: false, reason: 'unparseable_total' });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0.234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 234 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '0,234 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 234 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1,234.500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1.234,500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true });

    expect(
      checkPaymentVerdictAlignment(
        { ...BASE_VERDICT, visible_total: '1234.500 KWD', visible_currency: 'KWD' },
        { currency: 'KWD', totalMinor: 1_234_500 },
      ),
    ).toEqual({ ok: true });
  });
});
