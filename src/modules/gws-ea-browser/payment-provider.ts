import { httpsOrigin } from './authentication-signatures.js';

export type PaymentInstrumentKind = 'card' | 'steering_token';
export type PaymentSteeringProtocol = 'link_pay_token';
export type PaymentApprovalMode = 'external' | 'host_card';
export const PAYMENT_RECURRING_INTERVALS = ['day', 'week', 'month', 'year'] as const;
export type PaymentRecurringInterval = (typeof PAYMENT_RECURRING_INTERVALS)[number];

export interface PaymentRecurringTerms {
  readonly interval: PaymentRecurringInterval;
  readonly intervalCount: number;
}

export interface PaymentLineItem {
  readonly name: string;
  readonly quantity: number;
  readonly unitAmountMinor?: number;
}

export interface PaymentTotalEntry {
  readonly type: 'subtotal' | 'tax' | 'total' | 'shipping' | 'discount' | 'fee';
  readonly displayText: string;
  readonly amountMinor: number;
}

export interface PaymentAuthorizationRequest {
  readonly intentId: string;
  readonly idempotencyKey: string;
  readonly instrumentKind: PaymentInstrumentKind;
  readonly steeringProtocol?: PaymentSteeringProtocol;
  readonly merchantAccountId?: string;
  readonly merchantName: string;
  readonly merchantUrl: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly context: string;
  readonly lineItems: readonly PaymentLineItem[];
  readonly totals: readonly PaymentTotalEntry[];
  readonly recurring?: PaymentRecurringTerms;
}

export type PaymentNextActionResolution =
  'auto_resume' | 'create_new_spend_request' | 'create_new_spend_request_after_completion' | 'other';

export interface PaymentNextAction {
  readonly type: string;
  readonly displayMessage: string;
  readonly actionUrl: string | null;
  readonly resolution: PaymentNextActionResolution;
  readonly expiresAt: string | null;
}

export type PaymentAuthorizationStatus =
  'pending' | 'requires_action' | 'approved' | 'declined' | 'expired' | 'cancelled';

export type PaymentAuthorizationCreateResult =
  | {
      readonly ok: true;
      readonly externalRequestId: string;
      readonly status: PaymentAuthorizationStatus;
      readonly approvalUrl?: string;
      readonly nextAction?: PaymentNextAction;
      readonly expiresAt?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'auth_refused' | 'rejected' | 'error';
      readonly message: string;
      readonly externalRequestId?: string;
    };

export type PaymentAuthorizationPollResult =
  | {
      readonly ok: true;
      readonly status: PaymentAuthorizationStatus;
      readonly approvalUrl?: string;
      readonly nextAction?: PaymentNextAction;
      readonly expiresAt?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'auth_refused' | 'not_found' | 'error';
      readonly message: string;
    };

export interface IssuedCardBillingAddress {
  readonly name?: string;
  readonly line1?: string;
  readonly line2?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postalCode?: string;
  readonly country?: string;
}

export interface IssuedCardCredential {
  readonly kind: 'card';
  readonly pan: string;
  readonly cvc: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly cardholderName?: string;
  readonly billingAddress?: IssuedCardBillingAddress;
  readonly validUntil?: string;
}

export interface IssuedSteeringToken {
  readonly kind: 'steering_token';
  readonly protocol: PaymentSteeringProtocol;
  readonly token: string;
  readonly validUntil?: string;
}

export type IssuedPaymentCredential = IssuedCardCredential | IssuedSteeringToken;

export type PaymentCredentialIssueResult =
  | { readonly ok: true; readonly credential: IssuedPaymentCredential }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'auth_refused' | 'not_approved' | 'expired' | 'error';
      readonly message: string;
    };

export type PaymentCancelResult =
  | { readonly ok: true; readonly status: 'cancelled' | 'already_terminal' }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'auth_refused' | 'error';
      readonly message: string;
    };

export type PaymentProviderAvailability =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason: 'not_connected' | 'needs_reconnecting' | 'not_installed' | 'unavailable';
      readonly message: string;
    };

export type PaymentOrphanLookupResult =
  | { readonly status: 'found'; readonly externalRequestId: string }
  | { readonly status: 'not_found' }
  | { readonly status: 'inconclusive'; readonly reason: string };

export interface BrowserPaymentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly approvalMode: PaymentApprovalMode;
  readonly supportedInstruments: readonly PaymentInstrumentKind[];
  readonly steeringProtocols: readonly PaymentSteeringProtocol[];
  isAvailable(): Promise<PaymentProviderAvailability>;
  createAuthorization(request: PaymentAuthorizationRequest): Promise<PaymentAuthorizationCreateResult>;
  pollAuthorization(externalRequestId: string): Promise<PaymentAuthorizationPollResult>;
  /** Looks up an active authorization created by `intentId` after a crash before persisting `external_request_id`. */
  findOrphanAuthorization?(intentId: string): Promise<PaymentOrphanLookupResult>;
  issueCredential(externalRequestId: string, kind: PaymentInstrumentKind): Promise<PaymentCredentialIssueResult>;
  cancelAuthorization(
    externalRequestId: string,
    options?: { readonly reason?: 'disconnect' | 'normal' },
  ): Promise<PaymentCancelResult>;
}

export type ActivePaymentProviderResolution =
  | { readonly status: 'available'; readonly provider: BrowserPaymentProvider }
  | { readonly status: 'none' }
  | { readonly status: 'ambiguous'; readonly providerIds: readonly string[] };

export type PaymentProviderDisconnectListener = (providerId: string) => Promise<void> | void;

const providers = new Map<string, BrowserPaymentProvider>();
const disconnectListeners = new Set<PaymentProviderDisconnectListener>();

export function registerBrowserPaymentProvider(provider: BrowserPaymentProvider): () => void {
  providers.set(provider.id, provider);
  return () => {
    if (providers.get(provider.id) === provider) providers.delete(provider.id);
  };
}

export function unregisterBrowserPaymentProvider(providerId: string): void {
  providers.delete(providerId);
}

export function getBrowserPaymentProvider(providerId: string): BrowserPaymentProvider | undefined {
  return providers.get(providerId);
}

export function listBrowserPaymentProviders(): readonly BrowserPaymentProvider[] {
  return [...providers.values()];
}

export async function resolveActivePaymentProvider(): Promise<ActivePaymentProviderResolution> {
  const available: BrowserPaymentProvider[] = [];
  let indeterminate = false;
  for (const provider of providers.values()) {
    try {
      const status = await provider.isAvailable();
      if (status.available) available.push(provider);
      // eslint-disable-next-line no-catch-all/no-catch-all -- unexpected availability error fails closed without selecting another provider
    } catch {
      indeterminate = true;
    }
  }
  if (indeterminate) return { status: 'none' };
  if (available.length === 0) return { status: 'none' };
  if (available.length === 1) return { status: 'available', provider: available[0] };
  return { status: 'ambiguous', providerIds: available.map((provider) => provider.id).sort() };
}

export function onPaymentProviderDisconnected(listener: PaymentProviderDisconnectListener): () => void {
  disconnectListeners.add(listener);
  return () => {
    disconnectListeners.delete(listener);
  };
}

export async function notifyPaymentProviderDisconnected(providerId: string): Promise<void> {
  for (const listener of [...disconnectListeners]) {
    await listener(providerId);
  }
}

/** Validates a public HTTPS URL with no control/whitespace characters, no userinfo, and no localhost/IP hosts. */
export function validatePublicHttpsUrl(raw: unknown): { readonly url: string; readonly host: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/u.test(trimmed[i])) return undefined;
  }
  const parsed = httpsOrigin(trimmed);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return undefined;
  if (/^\d+(?:\.\d+){3}$/u.test(host) || host.includes(':')) return undefined;
  return { url: parsed.href, host };
}

const STRICT_ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

/** Normalizes a strict timezone-qualified ISO-8601 date-time string to canonical UTC ISO-8601. */
export function normalizePaymentIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!STRICT_ISO_DATETIME_RE.test(trimmed)) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}
