/**
 * Host-sealed payment orchestrator implementing the verified `BrowserPaymentLifecycle` state machine:
 * - Single-approval DM status card (Cancel-only) for external-approval providers such as Link
 * - GWS-EA `PURCHASE_APPROVAL` card handoff for host-approved (`host_card`) providers
 * - Bounded external approval polling (`approval_mode = 'external'` & `external_request_id IS NOT NULL` only)
 * - Two-phase checkout drift re-verification around `issueCredential`
 * - Host-sealed card fill & Stripe `.AiAgentPaymentSteering` (`link_pay_token`) injection with guided single fallback
 * - Durable `revoking` outbox retried by the 30s sweeper and startup orphan lookup / crash recovery
 */
import { createHash } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright-core';

import { forbidden } from '../../cli/delivery-action.js';
import { REJECT_OPTION } from '../../channels/ask-question.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { finishApprovalWithdrawal, detachApproval } from '../approvals/lifecycle.js';
import { registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserActivationError } from './activation.js';
import { browserDiagnosticsUnsafe } from './authentication-signatures.js';
import {
  PurchaseAuthorityError,
  PurchaseAuthorityStore,
  notifyPurchaseOutcome,
  type SpendingAuthority,
} from './authority.js';
import { ERRAND_ORIGIN_LINE } from './cards.js';
import { activateControl, ensureBrowserNavigationGuard } from './commit-classifier.js';
import {
  formatMoney,
  materialPurchaseChange,
  resolvePaymentAuthorizationTerms,
  type PurchaseBounds,
  type PurchaseFacts,
  type ResolvedPaymentAuthorizationTerms,
} from './fingerprint.js';
import { SiteLeaseStore } from './leases.js';
import type { MerchantCheckoutRead, MerchantPurchaseEvidence, MerchantSignature } from './merchant-contract.js';
import { readMerchantPurchase } from './merchant-read.js';
import { writeBrowserNotice } from './notices.js';
import { registerPagePaymentSecrets } from './page-privacy.js';
import { PaymentIntentStore, type PaymentIntentRow } from './payment-intent-store.js';
import {
  getBrowserPaymentProvider,
  onPaymentProviderDisconnected,
  resolveActivePaymentProvider,
  type BrowserPaymentProvider,
  type PaymentAuthorizationRequest,
  type PaymentNextAction,
} from './payment-provider.js';
import {
  fillNativePaymentGroup,
  injectSteeringToken,
  inspectPaymentSurface,
  settleFilledPaymentSecrets,
  type BoundPaymentSurface,
} from './payment-submit.js';
import type { BrowserQueue } from './queue.js';
import { holdOnPaymentDestinations } from './submission-hold.js';

export const BROWSER_PAYMENT_STATUS_ACTION = 'browser_payment_status';
export const PAYMENT_APPROVAL_TTL_MS = 30 * 60_000;
export const MAX_PAYMENT_CHANGED_INTENTS = 2;

const PAYMENT_POLL_INTERVAL_MS = 3_000;
const PAYMENT_CARD_TEXT_LIMIT = 300;
const STRIPE_LPT_SITES: ReadonlySet<string> = new Set(['stripe.com', 'stripe.network']);

let orchestratorQueue: (() => BrowserQueue) | undefined;
let pollerTimer: NodeJS.Timeout | undefined;
let polling = false;
let disconnectUnsubscribe: (() => void) | undefined;

function stablePaymentId(prefix: string, seed: string): string {
  return `${prefix}-${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

function quotedText(value: string, max = PAYMENT_CARD_TEXT_LIMIT): string {
  const clean = value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const clipped = clean.length > max ? `${clean.slice(0, max)}…` : clean;
  return JSON.stringify(clipped);
}

/** Validates an HTTPS URL (no userinfo, whitespace, or control chars; rejects IP literals & private hosts). */
export function validateActionHttpsUrl(
  raw: string | null | undefined,
): { readonly url: string; readonly host: string } | undefined {
  if (!raw || /\s/u.test(raw) || [...raw].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)) {
    return undefined;
  }
  if (!URL.canParse(raw)) return undefined;
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return undefined;
  // Reject IPv4 and IPv6 literals.
  if (/^\d+(?:\.\d+){3}$/u.test(host) || host.includes(':')) return undefined;
  return { url: parsed.href, host };
}

/**
 * Deterministically synthesizes a host-only spend-request context (>= 100 chars) from host-verified `PurchaseFacts`.
 * Never copies raw untrusted page prose or browser-agent strings.
 */
export function synthesizePaymentContext(facts: PurchaseFacts, terms: ResolvedPaymentAuthorizationTerms): string {
  const money = formatMoney(terms.amountMinor, terms.currency);
  const itemSummary = (facts.generic?.items ?? facts.items.map((item) => item.title))
    .slice(0, 5)
    .map((item) =>
      item
        .replace(/[\r\n\t]+/gu, ' ')
        .trim()
        .slice(0, 60),
    )
    .filter(Boolean)
    .join('; ');
  const recurringNote = terms.recurring
    ? ` Recurring ${terms.recurring.intervalCount === 1 ? `every ${terms.recurring.interval}` : `every ${terms.recurring.intervalCount} ${terms.recurring.interval}s`} up to ${money} per period.`
    : ' One-time checkout payment.';
  const base =
    `Assistant browser checkout on ${facts.site} (${facts.origin}) for ${money} (${terms.currency.toUpperCase()}). ` +
    `Items: ${itemSummary || 'checkout order'}.${recurringNote}`;
  return base.length >= 100
    ? base
    : `${base} Host-verified checkout total and terms locked prior to principal approval.`;
}

export function buildAuthorizationRequest(
  intentId: string,
  idempotencyKey: string,
  facts: PurchaseFacts,
  surface: BoundPaymentSurface,
  terms: ResolvedPaymentAuthorizationTerms,
): PaymentAuthorizationRequest {
  const items = facts.generic?.items ?? facts.items.map((item) => item.title);
  const lineItems =
    items.length > 0
      ? items.slice(0, 20).map((name) => ({ name: name.slice(0, 120), quantity: 1 }))
      : [{ name: `Checkout on ${facts.site}`, quantity: 1 }];
  const totals = [
    {
      type: 'total' as const,
      displayText: 'Total',
      amountMinor: terms.amountMinor,
    },
  ];
  return {
    intentId,
    idempotencyKey,
    instrumentKind: surface.kind === 'steering_token' ? 'steering_token' : 'card',
    ...(surface.kind === 'steering_token'
      ? { steeringProtocol: surface.protocol, merchantAccountId: surface.merchantAccountId }
      : {}),
    merchantName: facts.site,
    merchantUrl: facts.origin,
    amountMinor: terms.amountMinor,
    currency: terms.currency.toLowerCase(),
    context: synthesizePaymentContext(facts, terms),
    lineItems,
    totals,
    ...(terms.recurring ? { recurring: terms.recurring } : {}),
  };
}

function renderExternalStatusCard(input: {
  readonly providerName: string;
  readonly facts: PurchaseFacts;
  readonly terms: ResolvedPaymentAuthorizationTerms;
  readonly approvalUrl?: string;
  readonly nextAction?: PaymentNextAction;
  readonly changeText?: string;
}): string {
  const money = formatMoney(input.terms.amountMinor, input.terms.currency);
  const items = (input.facts.generic?.items ?? input.facts.items.map((item) => item.title)).slice(0, 5);
  const lines = [
    `Approve this payment in ${input.providerName} to complete checkout.`,
    ...(input.changeText ? [input.changeText] : []),
    `Site: ${input.facts.site}`,
    ...items.map((item) => `Item: ${quotedText(item)}`),
    `Amount: ${money} (${input.terms.currency.toUpperCase()})`,
    ...(input.terms.recurring
      ? [
          `Recurring: every ${input.terms.recurring.intervalCount === 1 ? input.terms.recurring.interval : `${input.terms.recurring.intervalCount} ${input.terms.recurring.interval}s`} (cap ${money}/period)`,
        ]
      : ['Payment type: one-time purchase']),
  ];
  if (input.nextAction) {
    lines.push(`Action required: ${quotedText(input.nextAction.displayMessage)}`);
    const valid = validateActionHttpsUrl(input.nextAction.actionUrl);
    if (valid) lines.push(`Verification link (${valid.host}): ${valid.url}`);
  } else if (input.approvalUrl) {
    const valid = validateActionHttpsUrl(input.approvalUrl);
    if (valid) lines.push(`Approve in ${input.providerName} (${valid.host}): ${valid.url}`);
  }
  lines.push('Tap Cancel payment below if you do not want to proceed.');
  return lines.join('\n');
}

async function editOrWithdrawStatusCard(intent: PaymentIntentRow, message: string): Promise<void> {
  if (!intent.status_card_approval_id) return;
  const approval = await detachApproval(intent.status_card_approval_id);
  if (approval) {
    await finishApprovalWithdrawal(approval, message);
    return;
  }
  if (intent.status_card_json) {
    try {
      const saved = JSON.parse(intent.status_card_json) as Awaited<ReturnType<typeof getPendingApproval>>;
      if (saved) await finishApprovalWithdrawal(saved, message);
      // eslint-disable-next-line no-catch-all/no-catch-all -- card edit failure never aborts payment cleanup
    } catch {
      // ignore malformed snapshot
    }
  }
}

async function postExternalStatusCard(
  sessionId: string,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  facts: PurchaseFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  options: { readonly approvalUrl?: string; readonly nextAction?: PaymentNextAction; readonly changeText?: string },
  db: DbDriver = getDb(),
): Promise<string | undefined> {
  const session = await getSession(sessionId);
  const approverUserId = await principalApproverUserId();
  if (!session || !approverUserId) return undefined;
  const question = renderExternalStatusCard({
    providerName: provider.displayName,
    facts,
    terms,
    approvalUrl: options.approvalUrl ?? intent.approval_url ?? undefined,
    nextAction: options.nextAction,
    changeText: options.changeText ?? intent.change_text ?? undefined,
  });
  // Withdraw any earlier status card before posting an updated step-up card.
  if (intent.status_card_approval_id) {
    await editOrWithdrawStatusCard(intent, 'Updated with new payment verification step.');
  }
  const approvalId = await requestApproval({
    session,
    agentName: 'browser',
    action: BROWSER_PAYMENT_STATUS_ACTION,
    payload: { intentId: intent.id, jobId: intent.job_id },
    title: options.nextAction
      ? `${provider.displayName} verification needed`
      : `Approve payment in ${provider.displayName}`,
    question,
    approverUserId,
    expiresAt: intent.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
    originLine: ERRAND_ORIGIN_LINE,
    options: [{ label: 'Cancel payment', selectedLabel: '❌ Cancelled', value: REJECT_OPTION, style: 'danger' }],
  });
  if (approvalId) {
    const approval = await getPendingApproval(approvalId);
    await new PaymentIntentStore(db).attachStatusCard(
      intent.id,
      approvalId,
      approval ? JSON.stringify(approval) : undefined,
    );
  }
  return approvalId ?? undefined;
}

async function notifyBrowserPaymentResult(
  db: DbDriver,
  intent: PaymentIntentRow,
  data: Record<string, unknown>,
): Promise<void> {
  const job = await db.get<{ browser_session_id: string }>(
    'SELECT browser_session_id FROM gws_ea_browser_jobs WHERE id = ?',
    intent.job_id,
  );
  const session = job ? await getSession(job.browser_session_id) : undefined;
  if (!session) return;
  // Never leak approval_url, action_url, or next_action_json into browser container notices.
  const sanitized = { ...data };
  delete sanitized.approval_url;
  delete sanitized.action_url;
  delete sanitized.next_action_json;
  try {
    await writeBrowserNotice(
      session,
      `browser-payment-${intent.id}-${String(data.status ?? 'settled')}`,
      JSON.stringify({
        type: 'browser_purchase_outcome',
        job: intent.job_id,
        ...sanitized,
      }),
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  void requestWake(session, 'browser-purchase-outcome').catch(() => undefined);
}

/** Creates the live SpendingAuthority + pending commit entry and promotes an external intent to `approved_ready`. */
async function promoteExternalIntentToCommit(
  db: DbDriver,
  queue: BrowserQueue | undefined,
  intent: PaymentIntentRow,
  enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>,
): Promise<string | undefined> {
  const intentStore = new PaymentIntentStore(db);
  const authorityStore = new PurchaseAuthorityStore(db);
  const authorityId = stablePaymentId('authority', intent.id);
  const attemptId = stablePaymentId('attempt', intent.id);
  const facts = JSON.parse(intent.facts_json) as PurchaseFacts;
  const bounds = JSON.parse(intent.bounds_json) as PurchaseBounds;
  const expiresAt = intent.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString();

  const created = await db.transaction(async () => {
    const fresh = await intentStore.get(intent.id);
    if (
      !fresh ||
      (fresh.state !== 'awaiting_approval' && fresh.state !== 'requires_action' && fresh.state !== 'approved_ready') ||
      fresh.cancel_requested === 1
    ) {
      return undefined;
    }
    if (fresh.state !== 'approved_ready') {
      const promoted = await intentStore.promoteApproved(fresh.id, { authorityId });
      if (!promoted) return undefined;
    } else if (!fresh.authority_id) {
      await intentStore.bindAuthority(fresh.id, authorityId);
    }
    const existing = await authorityStore.get(authorityId);
    const authority =
      existing ??
      (await authorityStore.create({
        id: authorityId,
        jobId: fresh.job_id,
        paymentIntentId: fresh.id,
        kind: 'checkout',
        facts,
        bounds,
        attemptId,
        expiresAt,
      }));
    if (authority.state !== 'live') return undefined;
    await db.run(
      'INSERT INTO gws_ea_browser_pending_commits(authority_id,generation) VALUES(?,0) ON CONFLICT(authority_id) DO NOTHING',
      authority.id,
    );
    return authority.id;
  });

  if (created && queue) {
    await enqueueCommit(queue, created);
  }
  return created;
}

/** Attempts to cancel a `revoking` intent in its provider and settles `revoking -> aborted` on confirmation. */
export async function revokeIntentInProvider(
  db: DbDriver,
  intent: PaymentIntentRow,
  options: { readonly reason?: 'disconnect' | 'normal'; readonly queue?: BrowserQueue } = {},
): Promise<boolean> {
  const intentStore = new PaymentIntentStore(db);
  if (intent.state !== 'revoking') return false;
  if (!intent.external_request_id) {
    await intentStore.completeRevocation(intent.id);
    return true;
  }
  const provider = getBrowserPaymentProvider(intent.provider_id);
  if (!provider) return false;
  const result = await provider.cancelAuthorization(intent.external_request_id, {
    reason: options.reason ?? 'normal',
  });
  if (!result.ok) {
    log.warn('Payment authorization revocation failed; sweeper will retry', {
      provider: intent.provider_id,
      reason: result.reason,
    });
    return false;
  }
  const aborted = await intentStore.completeRevocation(intent.id);
  if (aborted) {
    await editOrWithdrawStatusCard(aborted, 'Payment cancelled.');
    const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id);
    if (options.queue && waiting.length) {
      await options.queue.wakeWaiters(waiting, `payment-revoked-${aborted.id}`);
    }
  }
  return true;
}

export interface StartPaymentIntentHooks {
  readonly requestHostCardApproval: (
    context: BrowserExecutionContext,
    facts: PurchaseFacts,
    bounds: PurchaseBounds,
    paymentIntentId: string,
    changeText?: string,
  ) => Promise<Record<string, unknown>>;
  readonly executeAuthorizedPurchase: (
    context: BrowserExecutionContext,
    authorityId: string,
  ) => Promise<Record<string, unknown>>;
  readonly enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>;
}

/**
 * Initiates a provider-backed payment intent from a `payment_entry_ready` checkout read.
 * Never returns `approval_url`, `action_url`, or `next_action_json` to the `browser` container.
 */
export async function startPaymentIntent(
  context: BrowserExecutionContext,
  facts: PurchaseFacts,
  bounds: PurchaseBounds,
  surface: BoundPaymentSurface,
  hooks: StartPaymentIntentHooks,
  options: { readonly changeText?: string } = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const authorityStore = new PurchaseAuthorityStore(db);
  if (await authorityStore.waitOnEarlier(context.job.id, facts.site)) {
    return { status: 'waiting_on_earlier', site: facts.site, repeat_safe: true };
  }

  const resolved = await resolveActivePaymentProvider();
  if (resolved.status !== 'available') {
    return {
      status: 'card_needed',
      site: facts.site,
      ...(resolved.status === 'ambiguous' ? { reason: 'multiple_payment_providers_connected' } : {}),
      repeat_safe: true,
    };
  }
  const provider = resolved.provider;
  const terms = resolvePaymentAuthorizationTerms(facts);
  if (!terms) {
    return { status: 'card_needed', site: facts.site, repeat_safe: true };
  }

  // Hold site lease in purchase state during approval.
  await new SiteLeaseStore(db).holdForPurchase(context.job.id, facts.site);

  const intentStore = new PaymentIntentStore(db);
  const intentId = stablePaymentId(
    'payintent',
    `${context.job.id}:${context.request.id}:${Date.now()}:${Math.random()}`,
  );
  const expiresAt = new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString();
  const claimInput = {
    id: intentId,
    jobId: context.job.id,
    requestId: context.request.id,
    site: facts.site,
    providerId: provider.id,
    instrumentKind: surface.kind === 'steering_token' ? ('steering_token' as const) : ('card' as const),
    factsJson: JSON.stringify(facts),
    boundsJson: JSON.stringify(bounds),
    surfaceJson: JSON.stringify(surface),
    changeText: options.changeText,
    expiresAt,
  };

  // Host-card mode: hold in awaiting_approval (external_request_id = NULL) backed by PURCHASE_APPROVAL card.
  if (provider.approvalMode === 'host_card') {
    const claimed = await intentStore.claimHostCardAwaitingApproval(claimInput, {
      maxChangedReplacements: MAX_PAYMENT_CHANGED_INTENTS,
    });
    if (!claimed.ok) {
      if (claimed.reason === 'change_cap_reached') {
        return {
          status: 'checkout_changing',
          message: options.changeText ?? 'The checkout kept changing before payment could complete.',
          repeat_safe: false,
        };
      }
      return { status: 'withdrawn', reason: claimed.reason, repeat_safe: false };
    }
    return hooks.requestHostCardApproval(context, facts, bounds, claimed.intent.id, options.changeText);
  }

  // External-approval mode (e.g., Link): single approval in provider's app + Cancel-only DM status card.
  const claimed = await intentStore.claimCreating(claimInput, {
    maxChangedReplacements: MAX_PAYMENT_CHANGED_INTENTS,
  });
  if (!claimed.ok) {
    if (claimed.reason === 'change_cap_reached') {
      return {
        status: 'checkout_changing',
        message: options.changeText ?? 'The checkout kept changing before payment could complete.',
        repeat_safe: false,
      };
    }
    return { status: 'withdrawn', reason: claimed.reason, repeat_safe: false };
  }

  const req = buildAuthorizationRequest(claimed.intent.id, claimed.intent.idempotency_key, facts, surface, terms);
  const created = await provider.createAuthorization(req);
  if (!created.ok) {
    await intentStore.finishCreate(claimed.intent.id, { outcome: 'failed', reason: created.reason });
    await context.wakeWaiters(
      await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      `payment-create-failed-${claimed.intent.id}`,
    );
    if (created.reason === 'unavailable' || created.reason === 'auth_refused') {
      return { status: 'card_needed', site: facts.site, reason: created.reason, repeat_safe: true };
    }
    return { status: 'payment_declined', reason: created.reason, repeat_safe: false };
  }

  const finished = await intentStore.finishCreate(claimed.intent.id, {
    outcome: 'created',
    externalRequestId: created.externalRequestId,
    status: created.status,
    approvalUrl: created.approvalUrl,
    nextActionJson: created.nextAction ? JSON.stringify(created.nextAction) : undefined,
    expiresAt: created.expiresAt,
  });
  if (!finished.ok) {
    return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
  }
  const intent = finished.intent;

  if (intent.state === 'revoking') {
    await revokeIntentInProvider(db, intent, { queue: orchestratorQueue?.() });
    return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
  }
  if (intent.state === 'aborted') {
    await context.wakeWaiters(
      await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      `payment-aborted-${intent.id}`,
    );
    return { status: 'payment_declined', reason: intent.abort_reason ?? 'declined', repeat_safe: false };
  }
  if (intent.state === 'approved_ready') {
    const authorityId = await promoteExternalIntentToCommit(db, undefined, intent, hooks.enqueueCommit);
    if (!authorityId) {
      await intentStore.abortToRevokingOrAborted(intent.id, ['approved_ready'], 'authority_create_failed');
      const revoking = await intentStore.get(intent.id);
      if (revoking) await revokeIntentInProvider(db, revoking, { queue: orchestratorQueue?.() });
      return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
    }
    return hooks.executeAuthorizedPurchase(context, authorityId);
  }

  // awaiting_approval or requires_action -> post Cancel-only DM status card (never exposing URLs to container).
  const cardId = await postExternalStatusCard(
    context.session.id,
    intent,
    provider,
    facts,
    terms,
    {
      approvalUrl: created.approvalUrl,
      nextAction: created.nextAction,
      changeText: options.changeText,
    },
    db,
  );
  if (!cardId) {
    const moved = await intentStore.abortToRevokingOrAborted(
      intent.id,
      ['awaiting_approval', 'requires_action'],
      'card_delivery_failed',
    );
    if (moved?.state === 'revoking') {
      await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
    } else {
      await context.wakeWaiters(
        await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
        `payment-card-failed-${intent.id}`,
      );
    }
    return { status: 'withdrawn', reason: 'card_delivery_failed', repeat_safe: false };
  }
  return {
    status: intent.state === 'requires_action' ? 'requires_action' : 'awaiting_external_approval',
    provider: provider.displayName,
    site: facts.site,
    repeat_safe: false,
  };
}

export interface ExecuteProviderCommitHelpers {
  readonly readWithConsent: (
    context: BrowserExecutionContext,
    page: Page,
    element: ElementHandle,
    facts: PurchaseFacts,
  ) => Promise<
    | { readonly status: 'ready'; readonly facts: PurchaseFacts }
    | { readonly status: 'payment_entry_ready'; readonly facts: PurchaseFacts; readonly surface: BoundPaymentSurface }
    | Exclude<MerchantCheckoutRead, { readonly status: 'ready' | 'payment_entry_ready' }>
  >;
  readonly verifyPlaced: (
    page: Page,
    authority: SpendingAuthority,
    store: PurchaseAuthorityStore,
    facts: PurchaseFacts,
    beforeConfirmations: ReadonlySet<string> | undefined,
  ) => Promise<
    | {
        readonly evidence: MerchantPurchaseEvidence;
        readonly recordAccount: string | null;
        readonly outcome: Record<string, unknown>;
      }
    | undefined
  >;
  readonly readConfirmationBaseline: (page: Page, facts: PurchaseFacts) => Promise<Set<string> | undefined>;
  readonly checkDeclined: (page: Page) => Promise<{ readonly declined: boolean; readonly wording?: string }>;
  readonly startReplacement: (
    context: BrowserExecutionContext,
    facts: PurchaseFacts,
    bounds: PurchaseBounds,
    surface: BoundPaymentSurface,
    changeText: string,
  ) => Promise<Record<string, unknown>>;
}

/**
 * Executes an approved provider-backed checkout commit with two-phase drift verification, isolated-world fill or
 * Stripe LPT exchange (with 1 fresh-token retry + guided single card fallback), explicit `pressAttempted` split,
 * and fail-closed DOM clearing + provider revocation.
 */
export async function executeProviderPaymentCommit(
  context: BrowserExecutionContext,
  page: Page,
  authority: SpendingAuthority,
  intent: PaymentIntentRow,
  helpers: ExecuteProviderCommitHelpers,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  const authorityStore = new PurchaseAuthorityStore(db);
  const provider = getBrowserPaymentProvider(intent.provider_id);
  const approvedFacts = JSON.parse(authority.facts_json) as PurchaseFacts;
  const bounds = JSON.parse(authority.bounds_json) as PurchaseBounds;
  const initialSurface = JSON.parse(intent.surface_json) as BoundPaymentSurface;

  const abortPreCommit = async (
    expectedStates: readonly PaymentIntentRow['state'][],
    reason: string,
    outcome: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const moved = await intentStore.abortToRevokingOrAborted(intent.id, expectedStates, reason);
    if (moved?.state === 'revoking') {
      await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
    } else if (moved) {
      await editOrWithdrawStatusCard(moved, 'Payment cancelled.');
    }
    await context.wakeWaiters(
      await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      `payment-abort-${intent.id}`,
    );
    return outcome;
  };

  if (!provider) {
    return abortPreCommit(['approved_ready'], 'provider_unavailable', {
      status: 'withdrawn',
      reason: 'provider_unavailable',
      repeat_safe: false,
    });
  }

  // Phase 1 re-verify BEFORE issuing credential.
  const firstRead = await readMerchantPurchase(page, undefined, approvedFacts);
  if (firstRead.status !== 'payment_entry_ready') {
    return abortPreCommit(['approved_ready'], 'checkout_lapsed', {
      status: 'checkout_lapsed',
      repeat_safe: true,
    });
  }
  const firstConsented = await helpers.readWithConsent(context, page, firstRead.element, firstRead.facts);
  if (firstConsented.status !== 'ready' && firstConsented.status !== 'payment_entry_ready') {
    await firstRead.element.dispose().catch(() => undefined);
    return abortPreCommit(['approved_ready'], 'checkout_lapsed', {
      status: 'checkout_lapsed',
      repeat_safe: true,
    });
  }
  const firstDrift = materialPurchaseChange(approvedFacts, firstConsented.facts, bounds);
  if (firstDrift) {
    await firstRead.element.dispose().catch(() => undefined);
    const moved = await intentStore.abortToRevokingOrAborted(intent.id, ['approved_ready'], 'checkout_drifted');
    if (moved?.state === 'revoking') await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
    return helpers.startReplacement(context, firstConsented.facts, bounds, firstRead.surface, firstDrift);
  }
  if (authority.expires_at <= new Date().toISOString()) {
    await firstRead.element.dispose().catch(() => undefined);
    return abortPreCommit(['approved_ready'], 'expired', { status: 'expired', repeat_safe: false });
  }

  // CAS approved_ready -> issuing & verify Playwright secret diagnostics are safe.
  const issuing = await intentStore.claimIssuing(intent.id);
  if (!issuing) {
    await firstRead.element.dispose().catch(() => undefined);
    return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
  }
  if (browserDiagnosticsUnsafe()) {
    throw forbidden('Browser diagnostics are enabled; disable PWDEBUG/DEBUG=pw:* before filling secrets.');
  }

  let element: ElementHandle = firstRead.element;
  let signature: MerchantSignature = firstRead.signature;
  let activeSurface: BoundPaymentSurface = firstRead.surface;
  let externalRequestId = issuing.external_request_id;
  let registeredSecrets: readonly string[] = [];
  let releaseHold: (() => void) | undefined;
  let beginCommitted = false;
  let pressAttempted = false;

  try {
    // For host_card mode, createAuthorization happens inside issuing right before issueCredential.
    if (externalRequestId === null) {
      const terms = resolvePaymentAuthorizationTerms(firstConsented.facts);
      if (!terms) {
        return await abortPreCommit(['issuing'], 'terms_unavailable', {
          status: 'card_needed',
          site: approvedFacts.site,
          repeat_safe: true,
        });
      }
      const req = buildAuthorizationRequest(
        issuing.id,
        issuing.idempotency_key,
        firstConsented.facts,
        activeSurface,
        terms,
      );
      const created = await provider.createAuthorization(req);
      if (!created.ok) {
        return await abortPreCommit(['issuing'], created.reason, {
          status: 'payment_declined',
          reason: created.reason,
          repeat_safe: false,
        });
      }
      externalRequestId = created.externalRequestId;
      await intentStore.recordExternalRequestIdInIssuing(issuing.id, externalRequestId, created.expiresAt);
    }

    const issued = await provider.issueCredential(externalRequestId, issuing.instrument_kind);
    if (!issued.ok) {
      return await abortPreCommit(['issuing'], issued.reason, {
        status: 'payment_declined',
        reason: issued.reason,
        repeat_safe: false,
      });
    }

    const guard = await ensureBrowserNavigationGuard(page);
    let credential = issued.credential;
    let postSteeringExchange = false;

    // LPT branch: inject token BEFORE store.begin() (so exchange failure never creates a purchase_attempt).
    if (credential.kind === 'steering_token' && activeSurface.kind === 'steering_token') {
      let exchanged = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          const retry = await provider.issueCredential(externalRequestId, 'steering_token');
          if (!retry.ok || retry.credential.kind !== 'steering_token') break;
          credential = retry.credential;
        }
        registeredSecrets = await registerPagePaymentSecrets(page, { lpt: credential.token });
        releaseHold = holdOnPaymentDestinations(guard, STRIPE_LPT_SITES, registeredSecrets);
        try {
          const injectRes = await injectSteeringToken(page, activeSurface, credential.token, context.assertActive);
          if (injectRes.status === 'exchanged') {
            exchanged = true;
            break;
          }
        } finally {
          releaseHold();
          releaseHold = undefined;
          await settleFilledPaymentSecrets(page, activeSurface, registeredSecrets, () =>
            context.runtime.closeJob(context.job.id),
          );
          registeredSecrets = [];
        }
      }

      if (!exchanged) {
        const moved = await intentStore.abortToRevokingOrAborted(issuing.id, ['issuing'], 'lpt_exchange_failed');
        if (moved?.state === 'revoking') await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
        // Guided single fallback to card spend request if bindable card fields exist (never looping).
        const fallbackSurface = await inspectPaymentSurface(page, element, {
          checkoutSite: approvedFacts.site,
          allowSteeringToken: false,
        });
        if (fallbackSurface?.kind === 'card_form' && !issuing.change_text?.includes('Instant')) {
          const fallbackFacts: PurchaseFacts = {
            ...firstConsented.facts,
            generic: firstConsented.facts.generic
              ? {
                  ...firstConsented.facts.generic,
                  paymentEntry: { kind: 'card_form', providerId: provider.id },
                }
              : undefined,
          };
          return await helpers.startReplacement(
            context,
            fallbackFacts,
            bounds,
            fallbackSurface,
            `Instant ${provider.displayName} checkout did not complete on this site; the earlier request was cancelled. Approve this one-time card to finish, or tap Cancel.`,
          );
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-lpt-failed-${issuing.id}`,
        );
        return { status: 'lpt_exchange_failed', repeat_safe: false };
      }
      postSteeringExchange = true;
    }

    // Phase 2 final re-verify immediately before PurchaseAuthorityStore.begin().
    const secondRead = await readMerchantPurchase(page, element, approvedFacts);
    if (secondRead.status !== 'ready' && secondRead.status !== 'payment_entry_ready') {
      return await abortPreCommit(['issuing'], 'checkout_lapsed', {
        status: 'checkout_lapsed',
        repeat_safe: true,
      });
    }
    if (secondRead.element !== element) {
      await element.dispose().catch(() => undefined);
      element = secondRead.element;
    }
    signature = secondRead.signature;
    if (secondRead.status === 'payment_entry_ready') activeSurface = secondRead.surface;

    const secondConsented = await helpers.readWithConsent(context, page, element, secondRead.facts);
    if (secondConsented.status !== 'ready' && secondConsented.status !== 'payment_entry_ready') {
      return await abortPreCommit(['issuing'], 'checkout_lapsed', {
        status: 'checkout_lapsed',
        repeat_safe: true,
      });
    }
    const secondDrift = materialPurchaseChange(approvedFacts, secondConsented.facts, bounds, {
      postSteeringExchange,
    });
    if (secondDrift) {
      const moved = await intentStore.abortToRevokingOrAborted(issuing.id, ['issuing'], 'checkout_drifted');
      if (moved?.state === 'revoking') await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
      const surfaceForReplacement = secondRead.status === 'payment_entry_ready' ? secondRead.surface : initialSurface;
      return await helpers.startReplacement(context, secondConsented.facts, bounds, surfaceForReplacement, secondDrift);
    }

    const beforeConfirmations = await helpers.readConfirmationBaseline(page, secondConsented.facts);

    // Atomically begin commit BEFORE any PAN/CVC character touches Chrome!
    const committingIntent = await intentStore.markCommitting(issuing.id);
    if (!committingIntent) {
      return await abortPreCommit(['issuing'], 'cancelled', {
        status: 'withdrawn',
        reason: 'cancelled',
        repeat_safe: false,
      });
    }
    await authorityStore.begin(context, authority.id, secondConsented.facts, undefined, { postSteeringExchange });
    beginCommitted = true;

    // Card mode: register PAN/taint + payment destination hold + isolated-world multi-frame fill.
    const allowedPressSites = new Set<string>([secondConsented.facts.site]);
    if (credential.kind === 'card') {
      if (activeSurface.kind !== 'card_form') {
        await authorityStore.resolve(authority.attempt_id, {
          placed: false,
          source: 'step',
          evidence: { reason: 'surface_changed' },
          outcome: {
            status: 'not_placed',
            reason: 'fill_failed',
            attempt_id: authority.attempt_id,
            repeat_safe: false,
          },
        });
        return await abortPreCommit(['committing'], 'surface_changed', {
          status: 'not_placed',
          reason: 'fill_failed',
          attempt_id: authority.attempt_id,
          repeat_safe: false,
        });
      }
      for (const site of activeSurface.allowedDestinationSites) allowedPressSites.add(site);
      registeredSecrets = await registerPagePaymentSecrets(page, { pan: credential.pan });
      releaseHold = holdOnPaymentDestinations(
        guard,
        new Set(activeSurface.allowedDestinationSites),
        registeredSecrets,
        {
          cvcValue: credential.cvc,
        },
      );

      const fillResult = await fillNativePaymentGroup(page, activeSurface, credential, context.assertActive);
      if (fillResult !== 'filled') {
        if (fillResult === 'focus_hijacked') {
          await context.runtime.closeJob(context.job.id);
        }
        await settleFilledPaymentSecrets(page, activeSurface, registeredSecrets, () =>
          context.runtime.closeJob(context.job.id),
        );
        registeredSecrets = [];
        releaseHold();
        releaseHold = undefined;

        const failOutcome = {
          status: 'not_placed',
          reason: fillResult === 'focus_hijacked' ? 'focus_hijacked' : 'fill_failed',
          attempt_id: authority.attempt_id,
          repeat_safe: false,
        };
        await authorityStore.resolve(authority.attempt_id, {
          placed: false,
          source: 'step',
          evidence: { reason: fillResult },
          outcome: failOutcome,
        });
        return await abortPreCommit(['committing'], `fill_${fillResult}`, failOutcome);
      }
    } else {
      for (const site of STRIPE_LPT_SITES) allowedPressSites.add(site);
    }

    // Execute the single authorized commit press (`commitStarted` is a no-op because `begin()` already ran).
    await activateControl(
      page,
      element,
      async () => {
        const arrived = signature.waitForResult(page, Math.min(10_000, context.remaining())).catch(() => undefined);
        pressAttempted = true;
        await element.click({ timeout: Math.min(5_000, context.remaining()) });
        await arrived;
      },
      {
        commitStarted: async () => undefined,
        checkout: {
          origin: secondConsented.facts.origin,
          allowedSites: [...allowedPressSites],
        },
      },
      {
        kind: 'click',
        scope: { jobId: context.job.id, db },
        assertActive: context.assertActive,
        remaining: context.remaining,
      },
    );

    // Clear filled secrets (preserving navigated confirmation tabs; closing fail-closed only if live field still holds PAN).
    if (registeredSecrets.length > 0) {
      await settleFilledPaymentSecrets(page, activeSurface, registeredSecrets, () =>
        context.runtime.closeJob(context.job.id),
      );
      registeredSecrets = [];
    }
    releaseHold?.();
    releaseHold = undefined;

    // Post-press verification: placed vs explicit merchant decline vs unconfirmed.
    const placed = await helpers.verifyPlaced(
      page,
      authority,
      authorityStore,
      secondConsented.facts,
      beforeConfirmations,
    );
    if (placed) {
      const resolved = await authorityStore.resolve(authority.attempt_id, {
        placed: true,
        source: 'page',
        evidence: { ...placed.evidence },
        record: { id: placed.evidence.recordId, account: placed.recordAccount },
        outcome: placed.outcome,
      });
      if (resolved.status === 'resolved') {
        const committed = await intentStore.markCommitted(intent.id);
        if (committed) await editOrWithdrawStatusCard(committed, 'Payment completed.');
        await notifyPurchaseOutcome(authority.id, authorityStore);
        await context.wakeWaiters(
          await new SiteLeaseStore(db).release(context.job.id, secondConsented.facts.site),
          `payment-committed-${authority.id}`,
        );
        return placed.outcome;
      }
    }

    const declined = await helpers.checkDeclined(page);
    if (declined.declined) {
      const declineOutcome = {
        status: 'not_placed',
        reason: 'declined',
        attempt_id: authority.attempt_id,
        repeat_safe: false,
      };
      await authorityStore.resolve(authority.attempt_id, {
        placed: false,
        source: 'step',
        evidence: { source: page.url(), declined: declined.wording },
        outcome: declineOutcome,
      });
      await notifyPurchaseOutcome(authority.id, authorityStore);
      return await abortPreCommit(['committing'], 'merchant_declined', declineOutcome);
    }

    // Uncertain outcome after press -> unconfirmed + site block; leave external authorization uncancelled until reconciled.
    const unconfirmed = await authorityStore.unconfirm(authority.attempt_id);
    const markedUnconfirmed = await intentStore.markUnconfirmed(intent.id);
    if (markedUnconfirmed) {
      await editOrWithdrawStatusCard(
        markedUnconfirmed,
        'Checkout submitted, but confirmation could not be verified on the page. Check your email before retrying.',
      );
    }
    await notifyPurchaseOutcome(authority.id, authorityStore);
    await context.wakeWaiters(
      await new SiteLeaseStore(db).release(context.job.id, secondConsented.facts.site),
      `payment-unconfirmed-${authority.id}`,
    );
    return unconfirmed;
  } catch (error) {
    if (registeredSecrets.length > 0) {
      await settleFilledPaymentSecrets(page, activeSurface, registeredSecrets, () =>
        context.runtime.closeJob(context.job.id),
      ).catch(() => undefined);
      registeredSecrets = [];
    }
    releaseHold?.();
    releaseHold = undefined;

    if (beginCommitted && pressAttempted) {
      const unconfirmed = await authorityStore.unconfirm(authority.attempt_id);
      await intentStore.markUnconfirmed(intent.id);
      await notifyPurchaseOutcome(authority.id, authorityStore);
      return unconfirmed;
    }
    if (beginCommitted && !pressAttempted) {
      const prePressFail = {
        status: 'not_placed',
        reason: 'pre_press_error',
        attempt_id: authority.attempt_id,
        repeat_safe: false,
      };
      await authorityStore.resolve(authority.attempt_id, {
        placed: false,
        source: 'step',
        evidence: { reason: error instanceof BrowserActivationError ? error.reason : 'pre_press_error' },
        outcome: prePressFail,
      });
      return await abortPreCommit(['committing'], 'pre_press_error', prePressFail);
    }
    await abortPreCommit(['issuing', 'approved_ready'], 'commit_error', {
      status: 'withdrawn',
      reason: 'commit_error',
      repeat_safe: false,
    });
    if (error instanceof BrowserActivationError || error instanceof PurchaseAuthorityError) {
      return { status: 'checkout_lapsed', repeat_safe: true };
    }
    throw error;
  } finally {
    releaseHold?.();
    await element.dispose().catch(() => undefined);
  }
}

/** Reconciles an unconfirmed payment intent when `record_purchase_outcome` settles the attempt. */
export async function reconcilePaymentIntentOutcome(
  paymentIntentId: string,
  outcome: 'placed' | 'not_placed',
  db: DbDriver = getDb(),
  queue?: BrowserQueue,
): Promise<void> {
  const intentStore = new PaymentIntentStore(db);
  const reconciled = await intentStore.reconcileUnconfirmed(paymentIntentId, outcome);
  if (!reconciled) return;
  if (reconciled.state === 'revoking') {
    await revokeIntentInProvider(db, reconciled, { queue: queue ?? orchestratorQueue?.() });
  } else if (reconciled.state === 'committed') {
    await editOrWithdrawStatusCard(reconciled, 'Payment confirmed.');
  }
}

/** Polls every active `external` payment intent once; never touches `host_card` intents. */
export async function pollExternalPaymentIntentsOnce(
  queue: BrowserQueue,
  enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>,
): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);
  const pollable = await intentStore.listPollableExternalIntents();
  for (const intent of pollable) {
    if (!intent.external_request_id) continue;
    const provider = getBrowserPaymentProvider(intent.provider_id);
    if (!provider) continue;
    const polled = await provider.pollAuthorization(intent.external_request_id);
    if (!polled.ok) {
      if (polled.reason === 'not_found') {
        const aborted = await intentStore.markTerminalFromProvider(intent.id, 'provider_not_found');
        if (aborted) {
          await editOrWithdrawStatusCard(aborted, 'Payment request is no longer active.');
          await notifyBrowserPaymentResult(db, aborted, { status: 'payment_declined', reason: 'not_found' });
        }
      }
      continue;
    }

    if (polled.status === 'approved') {
      const authorityId = await promoteExternalIntentToCommit(db, queue, intent, enqueueCommit);
      if (authorityId) {
        const fresh = await intentStore.get(intent.id);
        if (fresh) await editOrWithdrawStatusCard(fresh, `Approved in ${provider.displayName} — completing checkout…`);
      }
      continue;
    }

    if (polled.status === 'requires_action') {
      const nextJson = polled.nextAction ? JSON.stringify(polled.nextAction) : null;
      const nonResumable =
        polled.nextAction &&
        (polled.nextAction.resolution === 'create_new_spend_request' ||
          polled.nextAction.resolution === 'create_new_spend_request_after_completion');
      if (nonResumable) {
        const moved = await intentStore.abortToRevokingOrAborted(
          intent.id,
          ['awaiting_approval', 'requires_action'],
          `requires_action_${polled.nextAction.resolution}`,
        );
        if (moved) {
          const facts = JSON.parse(moved.facts_json) as PurchaseFacts;
          const terms = resolvePaymentAuthorizationTerms(facts);
          if (terms && polled.nextAction) {
            await postExternalStatusCard(
              (
                await db.get<{ browser_session_id: string }>(
                  'SELECT browser_session_id FROM gws_ea_browser_jobs WHERE id = ?',
                  moved.job_id,
                )
              )?.browser_session_id ?? '',
              moved,
              provider,
              facts,
              terms,
              { nextAction: polled.nextAction },
              db,
            );
          }
          if (moved.state === 'revoking') await revokeIntentInProvider(db, moved, { queue });
          await notifyBrowserPaymentResult(db, moved, { status: 'requires_action_restart', repeat_safe: true });
        }
        continue;
      }
      if (nextJson && nextJson !== intent.next_action_json) {
        const updated = await intentStore.updateRequiresAction(intent.id, nextJson, polled.expiresAt);
        if (updated && polled.nextAction) {
          const job = await db.get<{ browser_session_id: string }>(
            'SELECT browser_session_id FROM gws_ea_browser_jobs WHERE id = ?',
            updated.job_id,
          );
          const facts = JSON.parse(updated.facts_json) as PurchaseFacts;
          const terms = resolvePaymentAuthorizationTerms(facts);
          if (job && terms) {
            await postExternalStatusCard(
              job.browser_session_id,
              updated,
              provider,
              facts,
              terms,
              { nextAction: polled.nextAction },
              db,
            );
          }
        }
      }
      continue;
    }

    if (polled.status === 'declined' || polled.status === 'expired' || polled.status === 'cancelled') {
      const aborted = await intentStore.markTerminalFromProvider(intent.id, `provider_${polled.status}`);
      if (aborted) {
        await editOrWithdrawStatusCard(aborted, `Payment ${polled.status} in ${provider.displayName}.`);
        await queue.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id),
          `payment-${polled.status}-${aborted.id}`,
        );
        await notifyBrowserPaymentResult(db, aborted, {
          status: polled.status === 'expired' ? 'expired' : 'payment_declined',
          reason: polled.status,
          repeat_safe: false,
        });
      }
    }
  }
}

/** Retries durable `revoking` outbox entries and expires stale waiting/ready payment intents. */
export async function sweepBrowserPaymentIntents(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);

  for (const expired of await intentStore.listExpiredWaiting()) {
    const moved = await intentStore.abortToRevokingOrAborted(
      expired.id,
      ['awaiting_approval', 'requires_action', 'approved_ready'],
      'expired',
    );
    if (moved) {
      if (moved.state === 'revoking') {
        await revokeIntentInProvider(db, moved, { queue });
      } else {
        await editOrWithdrawStatusCard(moved, 'Payment approval expired.');
        await queue.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(moved.job_id),
          `payment-expired-${moved.id}`,
        );
      }
      await notifyBrowserPaymentResult(db, moved, { status: 'expired', repeat_safe: false });
    }
  }

  for (const revoking of await intentStore.listRevoking()) {
    await revokeIntentInProvider(db, revoking, { queue });
  }
}

/**
 * Startup crash recovery (must run before `queue.start()`):
 * - Crashed `creating` or pre-ext `issuing` rows run `findOrphanAuthorization` and revoke any live orphan.
 * - Crashed `issuing` rows with a known external id move to `revoking`.
 * - Crashed `committing` rows ensure `unconfirm()` + site block without cancelling external auth until reconciled.
 * - Any `revoking` rows retry immediately.
 */
export async function recoverBrowserPaymentIntents(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);
  const authorityStore = new PurchaseAuthorityStore(db);

  for (const row of await intentStore.listInFlightForRecovery()) {
    const provider = getBrowserPaymentProvider(row.provider_id);
    if (row.state === 'creating' || (row.state === 'issuing' && row.external_request_id === null)) {
      let orphanId: string | undefined;
      if (provider?.findOrphanAuthorization) {
        try {
          orphanId = await provider.findOrphanAuthorization(row.id);
          // eslint-disable-next-line no-catch-all/no-catch-all -- failed orphan lookup leaves conservative recovery log
        } catch (error) {
          log.warn('Payment orphan authorization lookup failed during startup recovery', {
            provider: row.provider_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await intentStore.abortToRevokingOrAborted(row.id, [row.state], 'host_crashed', {
        externalRequestId: orphanId,
        forceRevoking: orphanId !== undefined,
      });
    } else if (row.state === 'issuing') {
      await intentStore.abortToRevokingOrAborted(row.id, ['issuing'], 'host_crashed');
    } else if (row.state === 'committing') {
      if (row.authority_id) {
        const authority = await authorityStore.get(row.authority_id);
        if (authority && authority.state === 'committing') {
          await authorityStore.unconfirm(authority.attempt_id);
        }
      }
      await intentStore.markUnconfirmed(row.id);
    }
  }

  for (const revoking of await intentStore.listRevoking()) {
    await revokeIntentInProvider(db, revoking, { queue });
  }
}

export function startPaymentPoller(
  queue: BrowserQueue,
  enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>,
): void {
  orchestratorQueue = () => queue;
  stopPaymentPoller();
  pollerTimer = setInterval(() => {
    if (polling) return;
    polling = true;
    void pollExternalPaymentIntentsOnce(queue, enqueueCommit)
      .catch((error: unknown) =>
        log.warn('External payment poll failed', { error: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => {
        polling = false;
      });
  }, PAYMENT_POLL_INTERVAL_MS);
  pollerTimer.unref();
}

export function stopPaymentPoller(): void {
  if (pollerTimer) clearInterval(pollerTimer);
  pollerTimer = undefined;
}

export function registerPaymentOrchestratorHandlers(queueGetter: () => BrowserQueue): void {
  orchestratorQueue = queueGetter;
  disconnectUnsubscribe?.();
  disconnectUnsubscribe = onPaymentProviderDisconnected(async (providerId) => {
    const db = getDb();
    if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
    const intentStore = new PaymentIntentStore(db);
    const affected = await intentStore.cancelActiveIntentsForProvider(providerId, 'provider_disconnected');
    for (const row of affected) {
      if (row.state === 'revoking') {
        await revokeIntentInProvider(db, row, { reason: 'disconnect', queue: orchestratorQueue?.() });
      } else if (row.state === 'aborted') {
        await editOrWithdrawStatusCard(row, 'Payment cancelled because the payment connector was disconnected.');
      }
    }
  });
}

async function settlePaymentStatusCardOutcome(event: ApprovalResolvedEvent): Promise<void> {
  if (
    event.approval.action !== BROWSER_PAYMENT_STATUS_ACTION ||
    (event.outcome !== 'reject' && event.outcome !== 'expired')
  )
    return;
  if (
    event.outcome === 'reject' &&
    event.userId &&
    (!(await isVerifiedPrincipalUser(event.userId)) || event.userId !== event.approval.approver_user_id)
  ) {
    return;
  }
  let intentId: string | undefined;
  try {
    const payload = JSON.parse(event.approval.payload) as { intentId?: string };
    intentId = typeof payload.intentId === 'string' ? payload.intentId : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!intentId) return;
  const db = getDb();
  const intentStore = new PaymentIntentStore(db);
  const reason = event.outcome === 'reject' ? 'principal_cancelled' : event.outcome;
  const cancelled = await intentStore.requestIntentCancel(intentId, reason);
  if (!cancelled) return;
  if (cancelled.state === 'revoking') {
    await revokeIntentInProvider(db, cancelled, { queue: orchestratorQueue?.() });
  } else if (cancelled.state === 'aborted') {
    await editOrWithdrawStatusCard(cancelled, 'Payment cancelled.');
    const queue = orchestratorQueue?.();
    if (queue) {
      await queue.wakeWaiters(
        await new SiteLeaseStore(db).releaseUnheldPurchases(cancelled.job_id),
        `payment-cancelled-${cancelled.id}`,
      );
    }
  }
  await notifyBrowserPaymentResult(db, cancelled, {
    status: event.outcome === 'expired' ? 'expired' : 'withdrawn',
    reason,
    repeat_safe: false,
  });
}

// Cancel-only DM status card handlers (never approves — only cancels the payment intent, leaving the job live).
registerApprovalHandler(
  BROWSER_PAYMENT_STATUS_ACTION,
  async () => {
    // External-approval status cards carry only a Cancel option; approve is intentionally a no-op.
  },
  { restartSafe: true, rejectionNote: () => null, finalizeRejection: settlePaymentStatusCardOutcome },
);

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'reject') await settlePaymentStatusCardOutcome(event);
});
