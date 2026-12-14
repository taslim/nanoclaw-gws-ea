import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';

import { registrableSite } from './navigation-guard.js';
import {
  attachFrameTarget,
  bounded,
  frameTreeFrames,
  PROTOCOL_READ_TIMEOUT_MS,
  type FrameTreeNode,
} from './page-targets.js';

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

const CARD_AUTOCOMPLETE_RE = /cc-number|cc-csc|cc-exp/iu;
const CARD_FIELD_NAME_RE = /card\s*number|cardnumber|cvc|cvv/iu;
const CARD_FRAME_SCAN_MAX_ATTEMPTS = 2;
const CARD_FRAME_RETRY_DELAY_MS = 50;

const SHADOW_AWARE_CARD_FIELD_SCAN_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const node of roots[i].querySelectorAll('*')) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
    }
  }
  for (const root of roots) {
    for (const el of root.querySelectorAll('input, select')) {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const name = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
      if (/cc-number|cc-csc|cc-exp/.test(ac) || /card\\s*number|cardnumber|cvc|cvv/.test(name)) return true;
    }
  }
  return false;
})()`;

interface PiercedDomNode {
  readonly localName?: string;
  readonly nodeName?: string;
  readonly attributes?: readonly string[];
  readonly documentURL?: string;
  readonly frameId?: string;
  readonly children?: readonly PiercedDomNode[];
  readonly shadowRoots?: readonly PiercedDomNode[];
  readonly contentDocument?: PiercedDomNode;
}

function isAllowedOrBlankFrameUrl(url: string, checkoutSite: string): boolean {
  return !url || url === 'about:blank' || isPaymentFrameOriginBound(url, checkoutSite);
}

function domNodeHasCardFieldAttributes(node: PiercedDomNode): boolean {
  const tag = (node.localName ?? node.nodeName ?? '').toLowerCase();
  if (tag !== 'input' && tag !== 'select') return false;
  const attrs = node.attributes;
  if (!attrs || attrs.length < 2) return false;
  let autocomplete = '';
  let name = '';
  let id = '';
  let placeholder = '';
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const key = attrs[i]?.toLowerCase();
    const val = attrs[i + 1] ?? '';
    if (key === 'autocomplete') autocomplete = val;
    else if (key === 'name') name = val;
    else if (key === 'id') id = val;
    else if (key === 'placeholder') placeholder = val;
  }
  if (CARD_AUTOCOMPLETE_RE.test(autocomplete)) return true;
  return CARD_FIELD_NAME_RE.test(`${name} ${id} ${placeholder}`);
}

function scanPiercedDomForUnallowlistedCards(
  root: PiercedDomNode,
  rootFrameId: string,
  frameUrlById: ReadonlyMap<string, string>,
  checkoutSite: string,
  targetUrl: string,
): { readonly hasCard: boolean; readonly matchedTarget: boolean } {
  const rootUrl = frameUrlById.get(rootFrameId) ?? root.documentURL ?? '';
  let matchedTarget = rootUrl === targetUrl;

  const visit = (node: PiercedDomNode, isAllowed: boolean): boolean => {
    if (!isAllowed && domNodeHasCardFieldAttributes(node)) return true;
    for (const child of node.children ?? []) {
      if (visit(child, isAllowed)) return true;
    }
    for (const shadowRoot of node.shadowRoots ?? []) {
      if (visit(shadowRoot, isAllowed)) return true;
    }
    if (node.contentDocument) {
      const childUrl =
        (node.frameId ? frameUrlById.get(node.frameId) : undefined) ?? node.contentDocument.documentURL ?? '';
      if (childUrl === targetUrl) matchedTarget = true;
      const childAllowed =
        !childUrl || childUrl === 'about:blank' || childUrl === 'about:srcdoc'
          ? isAllowed
          : isAllowedOrBlankFrameUrl(childUrl, checkoutSite);
      if (visit(node.contentDocument, childAllowed)) return true;
    }
    return false;
  };

  const hasCard = visit(root, isAllowedOrBlankFrameUrl(rootUrl, checkoutSite));
  return { hasCard, matchedTarget };
}

async function scanFrameViaCdp(
  frame: Frame,
  targetUrl: string,
  checkoutSite: string,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly hasCard: boolean } | { readonly ok: false }> {
  const attached = await attachFrameTarget(frame, timeoutMs);
  if (!attached) return { ok: false };
  const { session } = attached;
  try {
    const [{ frameTree }, { root }] = await Promise.all([
      bounded(session.send('Page.getFrameTree'), timeoutMs),
      bounded(session.send('DOM.getDocument', { depth: -1, pierce: true }), timeoutMs),
    ]);
    const tree = frameTree as unknown as FrameTreeNode;
    const frameUrlById = new Map<string, string>();
    for (const entry of frameTreeFrames(tree)) {
      frameUrlById.set(entry.id, entry.url);
    }
    const scanned = scanPiercedDomForUnallowlistedCards(
      root as unknown as PiercedDomNode,
      tree.frame.id,
      frameUrlById,
      checkoutSite,
      targetUrl,
    );
    if (scanned.hasCard) return { ok: true, hasCard: true };
    if (!scanned.matchedTarget) return { ok: false };
    return { ok: true, hasCard: false };
  } finally {
    await session.detach().catch(() => undefined);
  }
}

export interface UnallowlistedCardFrameScanOptions {
  readonly signal?: AbortSignal;
  readonly remaining?: () => number;
}

/**
 * Detects whether any live frame outside the checkout site + processor allowlist renders card inputs
 * (including inside open or closed shadow roots). Fails closed (returns true) if a live unallowlisted
 * frame remains unreadable after bounded retry.
 */
export async function hasUnallowlistedCardFrame(
  page: Page,
  checkoutSite: string,
  options: UnallowlistedCardFrameScanOptions = {},
): Promise<boolean> {
  const hasCdpSupport = typeof page.context === 'function' && typeof page.context()?.newCDPSession === 'function';

  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    let url = frame.url();
    if (isAllowedOrBlankFrameUrl(url, checkoutSite)) continue;

    let clean = false;
    for (let attempt = 0; attempt < CARD_FRAME_SCAN_MAX_ATTEMPTS; attempt++) {
      if (frame.isDetached()) {
        clean = true;
        break;
      }
      url = frame.url();
      if (isAllowedOrBlankFrameUrl(url, checkoutSite)) {
        clean = true;
        break;
      }
      const remainingMs = options.remaining ? options.remaining() : PROTOCOL_READ_TIMEOUT_MS;
      if (options.signal?.aborted || remainingMs <= 0) {
        return true;
      }
      const timeoutMs = Math.max(100, Math.min(PROTOCOL_READ_TIMEOUT_MS, remainingMs));
      try {
        if (hasCdpSupport) {
          const scanned = await scanFrameViaCdp(frame, url, checkoutSite, timeoutMs);
          if (scanned.ok) {
            if (scanned.hasCard) return true;
            if (!frame.isDetached() && frame.url() === url) {
              clean = true;
              break;
            }
          }
        } else {
          const hasCard = (await bounded(frame.evaluate(SHADOW_AWARE_CARD_FIELD_SCAN_SCRIPT), timeoutMs)) as boolean;
          if (hasCard) return true;
          if (!frame.isDetached() && frame.url() === url) {
            clean = true;
            break;
          }
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- failed read is rechecked and retried or failed closed below
      } catch {
        // Recheck frame state and retry within budget below.
      }

      if (frame.isDetached()) {
        clean = true;
        break;
      }
      const afterUrl = frame.url();
      if (isAllowedOrBlankFrameUrl(afterUrl, checkoutSite)) {
        clean = true;
        break;
      }
      if (attempt + 1 < CARD_FRAME_SCAN_MAX_ATTEMPTS) {
        if (
          options.signal?.aborted ||
          (options.remaining !== undefined && options.remaining() <= CARD_FRAME_RETRY_DELAY_MS)
        ) {
          return true;
        }
        try {
          await delay(CARD_FRAME_RETRY_DELAY_MS, undefined, { signal: options.signal });
          // eslint-disable-next-line no-catch-all/no-catch-all -- aborted retry wait fails closed
        } catch {
          return true;
        }
      }
    }

    if (!clean) {
      if (frame.isDetached() || isAllowedOrBlankFrameUrl(frame.url(), checkoutSite)) continue;
      return true;
    }
  }
  return false;
}
