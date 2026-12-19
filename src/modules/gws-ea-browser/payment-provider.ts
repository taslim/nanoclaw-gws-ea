import { httpsOrigin } from './authentication-signatures.js';

/** `on_file`: the site charges what it already holds, such as a saved card, an invoice, or nothing at all. */
export type PaymentInstrumentKind = 'card' | 'steering_token' | 'on_file';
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

export function needsNewAuthorization(action: PaymentNextAction): boolean {
  return (
    action.resolution === 'create_new_spend_request' ||
    action.resolution === 'create_new_spend_request_after_completion'
  );
}

export type PaymentAuthorizationStatus =
  'pending' | 'requires_action' | 'approved' | 'declined' | 'expired' | 'cancelled';

/** Which of the provider's jobs failed: getting the principal's approval, issuing the credential, or revoking it. */
export type PaymentProviderStep = 'approve' | 'issue' | 'revoke';

export const PAYMENT_PROVIDER_CAUSES = [
  /** The provider cannot run here: not enabled, connected or installed, or its sign-in is missing. */
  'unavailable',
  'auth_refused',
  'not_found',
  /** Refused before the request reached the provider. */
  'invalid_request',
  'rejected',
  'provider_error',
  'timeout',
  /** The provider answered, but not in the shape it documents. */
  'unexpected_answer',
  'not_approved',
  'expired',
  'card_not_issued',
  'card_file_invalid',
  'card_file_unwritable',
] as const;
export type PaymentProviderCause = (typeof PAYMENT_PROVIDER_CAUSES)[number];

/** A provider's own error code, or the card-file field a refused card failed on. */
export type PaymentProviderDetail =
  | 'NOT_FOUND'
  | 'NOT_AUTHENTICATED'
  | 'POLLING_TIMEOUT'
  | 'OUTPUT_FILE_EXISTS'
  | 'OUTPUT_FILE_WRITE_ERROR'
  | 'INVALID_INPUT'
  | 'UNKNOWN'
  | 'file'
  | 'json'
  | 'number'
  | 'cvc'
  | 'exp_month'
  | 'exp_year'
  | 'billing_address'
  | 'merchant_account_id';

/** A failure in closed terms only: a provider's own wording can echo its response body, a credential included. */
export interface PaymentProviderFailure {
  readonly ok: false;
  readonly step: PaymentProviderStep;
  readonly cause: PaymentProviderCause;
  readonly detail?: PaymentProviderDetail;
  /** The same call may succeed if made again later. */
  readonly retryable: boolean;
}

const RETRYABLE_CAUSES: ReadonlySet<PaymentProviderCause> = new Set(['card_not_issued', 'timeout', 'provider_error']);

export function paymentProviderFailure(
  step: PaymentProviderStep,
  cause: PaymentProviderCause,
  detail?: PaymentProviderDetail,
): PaymentProviderFailure {
  return {
    ok: false,
    step,
    cause,
    ...(detail === undefined ? {} : { detail }),
    retryable: RETRYABLE_CAUSES.has(cause),
  };
}

export type PaymentAuthorizationCreateResult =
  | {
      readonly ok: true;
      readonly externalRequestId: string;
      readonly status: PaymentAuthorizationStatus;
      readonly approvalUrl?: string;
      readonly nextAction?: PaymentNextAction;
      readonly expiresAt?: string;
    }
  /** Names the request when the provider created it before failing, so it can be revoked. */
  | (PaymentProviderFailure & { readonly externalRequestId?: string });

export type PaymentAuthorizationPollResult =
  | {
      readonly ok: true;
      readonly status: PaymentAuthorizationStatus;
      readonly approvalUrl?: string;
      readonly nextAction?: PaymentNextAction;
      readonly expiresAt?: string;
    }
  | PaymentProviderFailure;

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
  readonly billingAddress?: IssuedCardBillingAddress;
}

export interface IssuedSteeringToken {
  readonly kind: 'steering_token';
  readonly protocol: PaymentSteeringProtocol;
  readonly token: string;
}

export interface OnFileCredential {
  readonly kind: 'on_file';
}

export type IssuedPaymentCredential = IssuedCardCredential | IssuedSteeringToken | OnFileCredential;

export type PaymentCredentialIssueResult =
  | { readonly ok: true; readonly credential: IssuedPaymentCredential }
  | {
      readonly ok: false;
      readonly cause: 'requires_action';
      readonly nextAction?: PaymentNextAction;
      readonly expiresAt?: string;
    }
  | (PaymentProviderFailure & { readonly expiresAt?: string });

export type PaymentCancelResult =
  { readonly ok: true; readonly status: 'cancelled' | 'already_terminal' | 'not_found' } | PaymentProviderFailure;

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
  { readonly status: 'available'; readonly provider: BrowserPaymentProvider } | { readonly status: 'none' };

export type PaymentProviderDisconnectListener = (providerId: string) => Promise<void> | void;

/**
 * Pays with what the site already holds, so there is no credential to issue or revoke: the principal's approval
 * card is the whole authorization, and it lives and ends with the payment intent.
 */
export const onFilePaymentProvider: BrowserPaymentProvider = {
  id: 'on_file',
  displayName: 'Payment method on file',
  approvalMode: 'host_card',
  supportedInstruments: ['on_file'],
  steeringProtocols: [],
  isAvailable: async () => ({ available: true }),
  createAuthorization: async (request) => ({
    ok: true,
    externalRequestId: request.intentId,
    status: 'approved',
  }),
  pollAuthorization: async () => ({ ok: true, status: 'cancelled' }),
  issueCredential: async (_externalRequestId, kind) =>
    kind === 'on_file'
      ? { ok: true, credential: { kind: 'on_file' } }
      : paymentProviderFailure('issue', 'invalid_request'),
  cancelAuthorization: async () => ({ ok: true, status: 'cancelled' }),
};

/** The host registers one payment provider that issues credentials. */
let registered: BrowserPaymentProvider | undefined;
const disconnectListeners = new Set<PaymentProviderDisconnectListener>();

export function registerBrowserPaymentProvider(provider: BrowserPaymentProvider): () => void {
  registered = provider;
  return () => {
    if (registered === provider) registered = undefined;
  };
}

export function getBrowserPaymentProvider(providerId: string): BrowserPaymentProvider | undefined {
  if (providerId === onFilePaymentProvider.id) return onFilePaymentProvider;
  return registered?.id === providerId ? registered : undefined;
}

export async function resolveActivePaymentProvider(): Promise<ActivePaymentProviderResolution> {
  const provider = registered;
  if (!provider) return { status: 'none' };
  try {
    const status = await provider.isAvailable();
    return status.available ? { status: 'available', provider } : { status: 'none' };
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unexpected availability error fails closed
  } catch {
    return { status: 'none' };
  }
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
