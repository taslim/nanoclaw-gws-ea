import { registrableSite } from './navigation-guard.js';

/**
 * Processor frames that take payment details or an express payment, by host and path. Metrics, messaging,
 * address and sign-in frames from the same processors are not payment methods.
 */
export const PAYMENT_FRAME =
  /^(?:js\.stripe\.com\/v3\/elements-inner-(?![\w-]*(?:messag|address|authentication|affirm|afterpay|klarna))|checkout\.stripe\.com\/|[\w-]+\.adyen\.com\/checkoutshopper\/(?:securedfields|assets\/html)\/|assets\.braintreegateway\.com\/web\/[\w.-]+\/html\/hosted-fields-frame|(?:accept|secure|test)\.authorize\.net\/|(?:www\.)?paypal\.com\/smart\/(?:card-fields|buttons))/iu;

export const STRIPE_PAYMENT_FRAME =
  /^(?:js\.stripe\.com\/v3\/elements-inner-(?![\w-]*(?:messag|address|authentication|affirm|afterpay|klarna))|checkout\.stripe\.com\/)/iu;

export const PROCESSOR_HINTS: readonly (readonly string[])[] = [
  ['stripe.com', 'stripe.network'],
  ['adyen.com', 'adyenpayments.com'],
  ['braintreegateway.com', 'braintree-api.com'],
  ['authorize.net'],
  ['squareup.com', 'squareupsandbox.com'],
  ['checkout.com'],
  ['worldpay.com'],
  ['cybersource.com'],
  ['mollie.com'],
  ['razorpay.com'],
];

export const CARD_FRAME_FAMILIES: readonly (readonly string[])[] = [
  ...PROCESSOR_HINTS,
  ['paypal.com'],
  ['shop.app', 'shopify.com'],
];

const HOSTED_CHECKOUTS: readonly string[] = [
  'paypal.com',
  'shop.app',
  'pay.shopify.com',
  'klarna.com',
  'klarnaservices.com',
  'affirm.com',
  'afterpay.com',
  'clearpay.co.uk',
  'pay.google.com',
  'payments.google.com',
  'pay.amazon.com',
  'payments.amazon.com',
  'pay-api.amazon.com',
];

function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/\.$/u, '');
}

function hostMatches(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith('.' + domain));
}

export function isPaymentFrameUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') return false;
  return PAYMENT_FRAME.test(`${parsed.host}${parsed.pathname}`);
}

export function isStripePaymentFrameUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') return false;
  return STRIPE_PAYMENT_FRAME.test(`${parsed.host}${parsed.pathname}`);
}

export function hasProcessorHint(host: string): boolean {
  const name = normalizedHost(host);
  return PROCESSOR_HINTS.some((family) => hostMatches(name, family));
}

/** Hosted checkouts keep the merchant's purchase block even when their API names are ambiguous. */
export function hostedCheckoutHost(host: string): boolean {
  return hasProcessorHint(host) || hostMatches(normalizedHost(host), HOSTED_CHECKOUTS);
}

/** Every site of whoever runs this frame: a payment company's whole family, or the frame's own site. */
export function cardRecipientSites(frameUrl: string): readonly string[] | undefined {
  if (!URL.canParse(frameUrl)) return undefined;
  const url = new URL(frameUrl);
  if (url.protocol !== 'https:') return undefined;
  const family = CARD_FRAME_FAMILIES.find((domains) => hostMatches(normalizedHost(url.hostname), domains));
  if (family) return family;
  const site = registrableSite(frameUrl);
  return site ? [site] : undefined;
}

/** The site a card goes to when it is neither the merchant nor a payment company named here, for the approval to name. */
export function unlistedCardRecipient(sites: readonly string[], checkoutSite: string): string | undefined {
  return sites.find((site) => site !== checkoutSite && !CARD_FRAME_FAMILIES.some((domains) => domains.includes(site)));
}
