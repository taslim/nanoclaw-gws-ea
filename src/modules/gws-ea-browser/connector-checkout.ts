/**
 * A checkout a payment connector pays. The browser agent declares what it charges; the connector caps its one
 * credential at that charge and takes the principal's approval; the host binds the merchant, the card form and the
 * press. The host reads no total or items here: a charge above the declaration is the connector's to decline.
 */
import type { ElementHandle, Page } from 'playwright-core';

import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { BrowserExecutionContext } from './actions.js';
import { httpsOrigin } from './authentication-signatures.js';
import { registrableSite } from './commit-classifier.js';
import { ControlFactsUnavailableError, readPageControlFacts } from './control-facts.js';
import { runConsentPass, type ConsentAgreement, type ConsentStopView } from './consent.js';
import { amountMinor, currencyExponent, GENERIC_FLOW_ID, type PurchaseFacts } from './fingerprint.js';
import { checkoutMerchant } from './generic-signature.js';
import {
  ariaNodes,
  BrowserLocatorError,
  captureElementLocator,
  flatten,
  resolveLocator,
  type StructuredBrowserLocator,
} from './locators.js';
import { browserStructureFacts } from './observe.js';
import {
  PAYMENT_RECURRING_INTERVALS,
  resolveActivePaymentProvider,
  type BrowserPaymentProvider,
  type PaymentRecurringTerms,
} from './payment-provider.js';
import { inspectPaymentSurface, type BoundPaymentSurface } from './payment-submit.js';
import { purchaseMessage } from './purchase-wording.js';

const CHARGE_KEYS = ['total', 'currency', 'items', 'recurring'];
const RECURRING_KEYS = ['interval', 'interval_count'];
const MAX_ITEMS = 20;
const MAX_ITEM_LENGTH = 120;
const MAX_INTERVAL_COUNT = 365;
/** The host reads no account on a connector checkout: the picture shows whatever the page names. */
const UNREAD_ACCOUNT = 'not read';

export interface DeclaredCharge {
  readonly totalMinor: number;
  readonly currency: string;
  readonly items: readonly string[];
  readonly recurring?: PaymentRecurringTerms;
}

function declaredRecurring(value: unknown): PaymentRecurringTerms {
  if (!isRecord(value) || Object.keys(value).some((key) => !RECURRING_KEYS.includes(key)))
    throw invalidArgs(purchaseMessage('chargeRecurring'));
  const interval = PAYMENT_RECURRING_INTERVALS.find((candidate) => candidate === value.interval);
  const count = value.interval_count ?? 1;
  if (!interval || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > MAX_INTERVAL_COUNT)
    throw invalidArgs(purchaseMessage('chargeRecurring'));
  return { interval, intervalCount: count };
}

/**
 * The agent's `charge`: the total in major units as the checkout states it, its ISO currency, one line per item,
 * and the cadence of a charge that repeats.
 */
export function parseDeclaredCharge(value: unknown): DeclaredCharge {
  if (!isRecord(value) || Object.keys(value).some((key) => !CHARGE_KEYS.includes(key)))
    throw invalidArgs(purchaseMessage('charge'));
  const currency = typeof value.currency === 'string' ? value.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/u.test(currency) || currencyExponent(currency) === undefined)
    throw invalidArgs(purchaseMessage('charge'));
  const total =
    typeof value.total === 'string' || typeof value.total === 'number' ? amountMinor(value.total, currency) : undefined;
  if (total === undefined || total <= 0) throw invalidArgs(purchaseMessage('charge'));
  const items = Array.isArray(value.items)
    ? value.items.map((item) => (typeof item === 'string' ? item.replace(/\s+/gu, ' ').trim() : ''))
    : [];
  if (!items.length || items.length > MAX_ITEMS || items.some((item) => !item || item.length > MAX_ITEM_LENGTH))
    throw invalidArgs(purchaseMessage('charge'));
  return {
    totalMinor: total,
    currency,
    items,
    ...(value.recurring === undefined ? {} : { recurring: declaredRecurring(value.recurring) }),
  };
}

export interface ConnectorCheckout {
  readonly site: string;
  /** The origin of the document the press sits in, which may be a payment processor's frame. */
  readonly origin: string;
  /** The press's own site, where it is not the merchant's. */
  readonly platform?: string;
  readonly control: { readonly label: string; readonly locator: StructuredBrowserLocator };
  readonly surface: BoundPaymentSurface;
  readonly provider: BrowserPaymentProvider;
}

export type ConnectorCheckoutRead =
  | { readonly status: 'bound'; readonly checkout: ConnectorCheckout }
  /** No connector, or no card form the host can fill: a saved card on the site is the site's own checkout. */
  | { readonly status: 'none' }
  /** More than one connector is connected, so none pays. */
  | { readonly status: 'ambiguous' }
  /** A card form a connector could pay, behind a press the host cannot find again. */
  | { readonly status: 'unlocatable' };

/**
 * Reads whether a connector pays the checkout `element` commits: one connected connector and a card form the host
 * can fill for it. Called only for a control the classifier calls a purchase.
 */
export async function readConnectorCheckout(page: Page, element: ElementHandle): Promise<ConnectorCheckoutRead> {
  const resolved = await resolveActivePaymentProvider();
  if (resolved.status === 'ambiguous') return { status: 'ambiguous' };
  if (resolved.status !== 'available') return { status: 'none' };
  const provider = resolved.provider;
  const frame = await element.ownerFrame();
  const site = checkoutMerchant(page);
  const origin = frame && frame.page() === page ? httpsOrigin(frame.url())?.origin : undefined;
  if (!frame || !site || !origin) return { status: 'none' };
  const surface = await inspectPaymentSurface(page, element, {
    checkoutSite: site,
    allowSteeringToken:
      provider.supportedInstruments.includes('steering_token') && provider.steeringProtocols.includes('link_pay_token'),
  });
  if (
    !surface ||
    !provider.supportedInstruments.includes(surface.kind === 'steering_token' ? 'steering_token' : 'card')
  )
    return { status: 'none' };
  let control: ConnectorCheckout['control'];
  try {
    const label = (await readPageControlFacts(page, element)).name.replace(/\s+/gu, ' ').trim();
    if (!label) return { status: 'unlocatable' };
    const locator = await captureElementLocator(element, flatten(ariaNodes(browserStructureFacts(page)?.tree)), label);
    control = { label, locator };
  } catch (error) {
    if (error instanceof BrowserLocatorError || error instanceof ControlFactsUnavailableError)
      return { status: 'unlocatable' };
    throw error;
  }
  const controlSite = registrableSite(frame.url());
  return {
    status: 'bound',
    checkout: {
      site,
      origin,
      ...(controlSite && controlSite !== site ? { platform: controlSite } : {}),
      control,
      surface,
      provider,
    },
  };
}

/**
 * The approved press found again, still on the approved merchant's checkout in the approved origin; undefined when
 * the checkout has left it. The caller disposes the handle.
 */
export async function locateConnectorControl(page: Page, approved: PurchaseFacts): Promise<ElementHandle | undefined> {
  const locator = approved.control.locator;
  if (!locator || checkoutMerchant(page) !== approved.site) return undefined;
  let element: ElementHandle;
  try {
    element = await resolveLocator(page, locator);
  } catch (error) {
    if (error instanceof BrowserLocatorError) return undefined;
    throw error;
  }
  const frame = await element.ownerFrame();
  if (frame?.page() === page && httpsOrigin(frame.url())?.origin === approved.origin) return element;
  await element.dispose().catch(() => undefined);
  return undefined;
}

/**
 * The approved press's card form bound afresh: the same instrument the connector issues for, and for a steering
 * token the same merchant account its request named. Undefined when the checkout no longer offers it.
 */
export async function rebindConnectorSurface(
  page: Page,
  element: ElementHandle,
  approved: PurchaseFacts,
): Promise<BoundPaymentSurface | undefined> {
  const entry = approved.generic?.paymentEntry;
  if (!entry) return undefined;
  const surface = await inspectPaymentSurface(page, element, {
    checkoutSite: approved.site,
    allowSteeringToken: entry.kind === 'steering_token',
  });
  if (surface?.kind !== entry.kind) return undefined;
  if (surface.kind === 'steering_token' && surface.merchantAccountId !== entry.merchantAccountId) return undefined;
  return surface;
}

export type ConnectorConsent =
  | {
      readonly status: 'ready';
      readonly agreements: readonly ConsentAgreement[];
      readonly addOns: readonly string[];
      /** Whether the host clicked or changed any choice during the pass. */
      readonly changed: boolean;
    }
  | { readonly status: 'consent_required'; readonly stops: readonly ConsentStopView[] }
  | { readonly status: 'unsettled' };

/**
 * The consent pass over a connector checkout: the press's own form, and the form around each frame that holds it,
 * since a processor's card frame carries none of the merchant's terms. Wording the principal has not agreed to stops
 * for a consent request: the connector's approval never carries it.
 */
export async function connectorConsent(
  context: BrowserExecutionContext,
  page: Page,
  control: ElementHandle,
): Promise<ConnectorConsent> {
  const hosts: ElementHandle[] = [];
  try {
    for (let frame = await control.ownerFrame(); frame?.parentFrame(); frame = frame.parentFrame())
      hosts.push(await frame.frameElement());
    const agreements: ConsentAgreement[] = [];
    const addOns: string[] = [];
    let changed = false;
    for (const target of [control, ...hosts]) {
      const pass = await runConsentPass(page, target, {
        purchase: true,
        agreementsStop: true,
        scope: { jobId: context.job.id, db: context.store.db },
        assertActive: context.assertActive,
      });
      switch (pass.status) {
        case 'ready':
          agreements.push(...pass.agreements);
          addOns.push(...pass.addOns);
          changed ||= pass.changed;
          break;
        case 'consent_required':
          return { status: 'consent_required', stops: pass.stops };
        case 'add_on':
        case 'unsettled':
          return { status: 'unsettled' };
        default: {
          const unknown: never = pass;
          throw new Error(`Unknown consent pass ${JSON.stringify(unknown)}`);
        }
      }
    }
    return { status: 'ready', agreements, addOns, changed };
  } catch (error) {
    // A form that cannot be read whole is never guessed at.
    if (error instanceof ControlFactsUnavailableError) return { status: 'unsettled' };
    throw error;
  } finally {
    for (const host of hosts) await host.dispose().catch(() => undefined);
  }
}

export function declaredPurchaseFacts(
  checkout: ConnectorCheckout,
  charge: DeclaredCharge,
  consent: { readonly agreements: readonly ConsentAgreement[]; readonly addOns: readonly string[] },
): PurchaseFacts {
  const { surface, provider } = checkout;
  return {
    flowId: GENERIC_FLOW_ID,
    site: checkout.site,
    origin: checkout.origin,
    control: { label: checkout.control.label, locator: checkout.control.locator },
    account: UNREAD_ACCOUNT,
    items: [],
    currency: charge.currency,
    totalMinor: charge.totalMinor,
    dueNowMinor: charge.totalMinor,
    cardEnding: null,
    address: null,
    commitments: [],
    ...(consent.agreements.length ? { agreements: [...consent.agreements] } : {}),
    ...(consent.addOns.length ? { addOns: [...consent.addOns] } : {}),
    generic: {
      ...(checkout.platform ? { platform: checkout.platform } : {}),
      guest: false,
      items: [...charge.items],
      payment: `Payment via ${provider.displayName}`,
      paymentEntry: {
        kind: surface.kind,
        providerId: provider.id,
        ...(surface.kind === 'steering_token' ? { merchantAccountId: surface.merchantAccountId } : {}),
        ...(charge.recurring ? { recurring: charge.recurring } : {}),
      },
    },
  };
}
