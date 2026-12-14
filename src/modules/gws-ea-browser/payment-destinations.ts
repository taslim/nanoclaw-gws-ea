import type { Page } from 'playwright-core';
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

/**
 * Derives the exact set of HTTPS registrable domains permitted to receive PAN/CVC submissions, based strictly on
 * the origins hosting card number and CVC fields. Fails closed on non-HTTPS or mismatched untrusted origins.
 */
export function paymentDestinationSitesForCardFrames(
  cardNumberOrigin: string,
  cvcOrigin: string,
  checkoutSite: string,
): ReadonlySet<string> | undefined {
  if (!URL.canParse(cardNumberOrigin) || !URL.canParse(cvcOrigin)) return undefined;
  const cardUrl = new URL(cardNumberOrigin);
  const cvcUrl = new URL(cvcOrigin);
  if (cardUrl.protocol !== 'https:' || cvcUrl.protocol !== 'https:') return undefined;
  const normalizedCheckout = checkoutSite.toLowerCase();
  const resolveFrameFamily = (url: URL): { readonly key: string; readonly sites: readonly string[] } | undefined => {
    const host = normalizedHost(url.hostname);
    const family = CARD_FRAME_FAMILIES.find((domains) => hostMatches(host, domains));
    if (family) return { key: `processor:${family[0]}`, sites: family };
    const site = registrableSite(url.href);
    if (site && site === normalizedCheckout) return { key: `merchant:${site}`, sites: [site] };
    return undefined;
  };
  const cardFamily = resolveFrameFamily(cardUrl);
  const cvcFamily = resolveFrameFamily(cvcUrl);
  if (!cardFamily || !cvcFamily || cardFamily.key !== cvcFamily.key) return undefined;
  return new Set(cardFamily.sites);
}

/**
 * Verifies a payment press or form submission target frame is either an allowlisted HTTPS payment-processor
 * frame or belongs to the bound checkout site itself.
 */
export function isPaymentFrameOriginBound(frameUrl: string, checkoutSite: string): boolean {
  if (!URL.canParse(frameUrl)) return false;
  const parsed = new URL(frameUrl);
  if (parsed.protocol !== 'https:') return false;
  if (isPaymentFrameUrl(frameUrl) || hostedCheckoutHost(parsed.hostname)) return true;
  const site = registrableSite(frameUrl);
  return site !== undefined && site === checkoutSite.toLowerCase();
}

/** Detects whether any live frame outside the checkout site + processor allowlist renders card inputs. */
export async function hasUnallowlistedCardFrame(page: Page, checkoutSite: string): Promise<boolean> {
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const url = frame.url();
    if (!url || url === 'about:blank' || isPaymentFrameOriginBound(url, checkoutSite)) continue;
    try {
      const hasCard = (await frame.evaluate(`(() => {
        const inputs = document.querySelectorAll('input, select');
        for (const el of inputs) {
          const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
          const name = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
          if (/cc-number|cc-csc|cc-exp/.test(ac) || /card\\s*number|cardnumber|cvc|cvv/.test(name)) return true;
        }
        return false;
      })()`)) as boolean;
      if (hasCard) return true;
      // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable cross-origin non-payment frame is ignored unless it exposes card inputs
    } catch {
      // skip
    }
  }
  return false;
}
