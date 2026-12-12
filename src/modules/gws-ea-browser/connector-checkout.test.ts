/** What a connector payment's facts carry, and how the principal's card states them. */
import { expect, it } from 'vitest';

import { NO_EARLIER_PURCHASES, renderPurchaseCard } from './cards.js';
import { declaredPurchaseFacts, parseDeclaredCharge, type ConnectorCheckout } from './connector-checkout.js';
import { authorizablePurchaseFacts } from './fingerprint.js';
import type { BrowserPaymentProvider } from './payment-provider.js';

const provider = { id: 'corp-card', displayName: 'CorpCard' } as BrowserPaymentProvider;

const checkout: ConnectorCheckout = {
  site: 'events.example',
  origin: 'https://accept.authorize.net',
  platform: 'authorize.net',
  control: {
    label: 'Pay',
    locator: {
      role: 'button',
      name: 'Pay',
      ordinal: 0,
      count: 1,
      framePath: [0, 0],
      frameUrls: ['https://events.example/e2e/checkout-modal', 'https://accept.authorize.net/e2e/hosted'],
    },
  },
  surface: {
    kind: 'card_form',
    checkoutOrigin: 'https://events.example',
    checkoutSite: 'events.example',
    allowedDestinationSites: ['authorize.net'],
    fields: [],
  },
  provider,
};

it('binds the host’s merchant, press and card form to the agent’s declared charge as complete facts', () => {
  const charge = parseDeclaredCharge({ total: '27.72', currency: 'USD', items: ['1 x General Admission'] });
  const facts = declaredPurchaseFacts(checkout, charge, { agreements: [], addOns: [] });

  expect(facts).toMatchObject({
    site: 'events.example',
    origin: 'https://accept.authorize.net',
    currency: 'USD',
    totalMinor: 2772,
    dueNowMinor: 2772,
    generic: {
      platform: 'authorize.net',
      items: ['1 x General Admission'],
      payment: 'Payment via CorpCard',
      paymentEntry: { kind: 'card_form', providerId: 'corp-card' },
    },
  });
  expect(authorizablePurchaseFacts(facts, 'checkout')).toBe(true);

  const card = renderPurchaseCard(facts, {}, NO_EARLIER_PURCHASES, () => 'UTC');
  expect(card).toContain('The card can’t be charged more than this total.');
  expect(card).toContain('Site: events.example');
  expect(card).toContain('Checkout on: authorize.net');
  expect(card.match(/events\.example/gu)).toHaveLength(1);
  expect(card).toContain('Total due now: $27.72 (USD)');
  expect(card).not.toContain('Account:');
  expect(card).not.toContain('No hold, deposit, fee, trial, or subscription shown.');
});

it('states a repeating charge’s cadence and its cap on each charge', () => {
  const charge = parseDeclaredCharge({
    total: '9.99',
    currency: 'USD',
    items: ['Pro plan'],
    recurring: { interval: 'week', interval_count: 2 },
  });
  const card = renderPurchaseCard(
    declaredPurchaseFacts(checkout, charge, { agreements: [], addOns: [] }),
    {},
    NO_EARLIER_PURCHASES,
    () => 'UTC',
  );
  expect(card).toContain('Total due now: $9.99 (USD)');
  expect(card).toContain('Repeats every 2 weeks, up to this total each time.');
});
