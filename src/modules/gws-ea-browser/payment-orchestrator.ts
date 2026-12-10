import { createHash, randomUUID } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright-core';

import { REJECT_OPTION } from '../../channels/ask-question.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import type { PendingApproval } from '../../types.js';
import { finishApprovalWithdrawal, detachApproval } from '../approvals/lifecycle.js';
import { registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserActivationError } from './activation.js';
import {
  PurchaseAuthorityError,
  PurchaseAuthorityStore,
  notifyPurchaseOutcome,
  type SpendingAuthority,
} from './authority.js';
import {
  choiceLines,
  detachPurchaseCards,
  ERRAND_ORIGIN_LINE,
  finishPurchaseCardWithdrawals,
  MAX_CHANGED_CARDS,
  PURCHASE_CARD_LIFE_MS,
  termLines,
} from './cards.js';
import { activateControl, ensureBrowserNavigationGuard } from './commit-classifier.js';
import { BrowserStore } from './db.js';
import {
  currencyExponent,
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
import { isInFlightPaymentIntentState, PaymentIntentStore, type PaymentIntentRow } from './payment-intent-store.js';
import {
  getBrowserPaymentProvider,
  onPaymentProviderDisconnected,
  resolveActivePaymentProvider,
  validatePublicHttpsUrl,
  type BrowserPaymentProvider,
  type PaymentAuthorizationRequest,
  type PaymentNextAction,
  type PaymentOrphanLookupResult,
  type PaymentRecurringTerms,
} from './payment-provider.js';
import {
  assertPaymentDiagnosticsSafe,
  fillNativePaymentGroup,
  injectSteeringToken,
  inspectPaymentSurface,
  settleFilledPaymentSecrets,
  type BoundPaymentSurface,
  type PreExistingCvcNode,
} from './payment-submit.js';
import type { BrowserQueue } from './queue.js';
import { holdOnPaymentDestinations } from './submission-hold.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';
import { claimRegionWatchCommit } from './watch-state.js';

export const BROWSER_PAYMENT_STATUS_ACTION = 'browser_payment_status';
export const PAYMENT_APPROVAL_TTL_MS = 30 * 60_000;
export const MAX_PAYMENT_CHANGED_INTENTS = MAX_CHANGED_CARDS;

const PAYMENT_POLL_INTERVAL_MS = 3_000;
const PAYMENT_CARD_TEXT_LIMIT = 300;
const STRIPE_LPT_SITES: ReadonlySet<string> = new Set(['stripe.com', 'stripe.network']);

let orchestratorQueue: (() => BrowserQueue) | undefined;
let pollerTimer: NodeJS.Timeout | undefined;
let polling = false;
let pollerStopped = false;
let activePollPromise: Promise<void> | undefined;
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
  return validatePublicHttpsUrl(raw);
}

function formatRecurringCadence(recurring: PaymentRecurringTerms): string {
  return recurring.intervalCount === 1
    ? `every ${recurring.interval}`
    : `every ${recurring.intervalCount} ${recurring.interval}s`;
}

function summarizeHostTermsForContext(facts: PurchaseFacts): string {
  const parts: string[] = [];
  const hasCurrency = currencyExponent(facts.currency) !== undefined;
  for (const term of facts.commitments) {
    const bits = [
      `${term.kind}: ${term.terms
        .replace(/[\r\n\t]+/gu, ' ')
        .trim()
        .slice(0, 120)}`,
    ];
    if (term.amountMinor !== undefined && hasCurrency) {
      bits.push(`exposure ${formatMoney(term.amountMinor, facts.currency)}`);
    }
    if (term.conversionAt) bits.push(`converts ${term.conversionAt}`);
    if (term.cancellationDeadline) bits.push(`cancel by ${term.cancellationDeadline}`);
    if (term.cancellationTerms) {
      bits.push(
        `cancellation ${term.cancellationTerms
          .replace(/[\r\n\t]+/gu, ' ')
          .trim()
          .slice(0, 100)}`,
      );
    }
    parts.push(bits.join(', '));
  }
  if (facts.addOns?.length) {
    parts.push(
      `Add-ons: ${facts.addOns
        .slice(0, 4)
        .map((a) =>
          a
            .replace(/[\r\n\t]+/gu, ' ')
            .trim()
            .slice(0, 80),
        )
        .join('; ')}`,
    );
  }
  if (facts.agreements?.length) {
    parts.push(
      `Agreements: ${facts.agreements
        .slice(0, 3)
        .map((a) =>
          a.wording
            .replace(/[\r\n\t]+/gu, ' ')
            .trim()
            .slice(0, 100),
        )
        .join('; ')}`,
    );
  }
  return parts.length ? ` Terms: ${parts.join(' | ')}.` : '';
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
    ? ` Recurring ${formatRecurringCadence(terms.recurring)} up to ${money} per period.`
    : ' One-time checkout payment.';
  const extraTerms = summarizeHostTermsForContext(facts);
  const base =
    `Assistant browser checkout on ${facts.site} (${facts.origin}) for ${money} (${terms.currency.toUpperCase()}). ` +
    `Items: ${itemSummary || 'checkout order'}.${recurringNote}${extraTerms}`;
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

export function renderExternalStatusCard(input: {
  readonly providerName: string;
  readonly facts: PurchaseFacts;
  readonly terms: ResolvedPaymentAuthorizationTerms;
  readonly approvalUrl?: string;
  readonly nextAction?: PaymentNextAction;
  readonly changeText?: string;
  readonly clock?: PrincipalClock;
}): string {
  const money = formatMoney(input.terms.amountMinor, input.terms.currency);
  const items = (input.facts.generic?.items ?? input.facts.items.map((item) => item.title)).slice(0, 5);
  const hasCurrency = currencyExponent(input.facts.currency) !== undefined;
  const formatAmount = hasCurrency ? (amount: number): string => formatMoney(amount, input.facts.currency) : undefined;
  const clock: PrincipalClock = input.clock ?? (() => 'UTC');
  const commitmentDisclosures = termLines(
    input.facts,
    input.facts.reservation?.partySize ?? input.facts.generic?.booking?.partySize,
    formatAmount,
    clock,
  );
  const choiceDisclosures = choiceLines(input.facts);
  const lines = [
    `Approve this payment in ${input.providerName} to complete checkout.`,
    ...(input.changeText ? [input.changeText] : []),
    `Site: ${input.facts.site}`,
    ...items.map((item) => `Item: ${quotedText(item)}`),
    `Amount: ${money} (${input.terms.currency.toUpperCase()})`,
    ...(input.terms.recurring
      ? [`Recurring: ${formatRecurringCadence(input.terms.recurring)} (cap ${money}/period)`]
      : ['Payment type: one-time purchase']),
    ...commitmentDisclosures,
    ...choiceDisclosures,
  ];
  if (input.nextAction) {
    lines.push(`Action required: ${quotedText(input.nextAction.displayMessage)}`);
    const valid = validatePublicHttpsUrl(input.nextAction.actionUrl);
    if (valid) lines.push(`Verification link (${valid.host}): ${valid.url}`);
  } else if (input.approvalUrl) {
    const valid = validatePublicHttpsUrl(input.approvalUrl);
    if (valid) lines.push(`Approve in ${input.providerName} (${valid.host}): ${valid.url}`);
  }
  lines.push('Tap Cancel payment below if you do not want to proceed.');
  return lines.join('\n');
}

function renderNonResumableNextActionMessage(provider: BrowserPaymentProvider, nextAction?: PaymentNextAction): string {
  const lines = [`${provider.displayName} requires an extra step before this payment can be retried.`];
  if (nextAction) {
    lines.push(`Action required: ${quotedText(nextAction.displayMessage)}`);
    const valid = validatePublicHttpsUrl(nextAction.actionUrl);
    if (valid) lines.push(`Verification link (${valid.host}): ${valid.url}`);
  }
  lines.push('This payment request was cancelled; finish the step above and retry checkout.');
  return lines.join('\n');
}

export async function detachIntentStatusCard(intent: PaymentIntentRow): Promise<PendingApproval | undefined> {
  if (!intent.status_card_approval_id) return undefined;
  const approval = await detachApproval(intent.status_card_approval_id);
  if (approval) return approval;
  if (!intent.status_card_json) return undefined;
  try {
    return (JSON.parse(intent.status_card_json) as PendingApproval | null) ?? undefined;
    // eslint-disable-next-line no-catch-all/no-catch-all -- card edit failure never aborts payment cleanup
  } catch {
    return undefined;
  }
}

async function editOrWithdrawStatusCard(intent: PaymentIntentRow, message: string): Promise<void> {
  const approval = await detachIntentStatusCard(intent);
  if (approval) await finishApprovalWithdrawal(approval, message);
}

async function postExternalStatusCard(
  sessionId: string,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  facts: PurchaseFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  options: {
    readonly approvalUrl?: string;
    readonly nextAction?: PaymentNextAction;
    readonly changeText?: string;
    readonly expiresAt?: string | null;
  },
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
    clock: await loadPrincipalClock(),
  });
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
    expiresAt: options.expiresAt ?? intent.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
    originLine: ERRAND_ORIGIN_LINE,
    options: [{ label: 'Cancel payment', selectedLabel: '❌ Cancelled', value: REJECT_OPTION, style: 'danger' }],
  });
  if (approvalId) {
    const approval = await getPendingApproval(approvalId);
    const attached = await new PaymentIntentStore(db).attachStatusCard(
      intent.id,
      approvalId,
      approval ? JSON.stringify(approval) : undefined,
    );
    if (!attached) {
      const orphan = (await detachApproval(approvalId)) ?? approval;
      if (orphan) await finishApprovalWithdrawal(orphan, 'Payment request is no longer active.');
      return undefined;
    }
    if (intent.status_card_approval_id && intent.status_card_approval_id !== approvalId) {
      await editOrWithdrawStatusCard(intent, 'Updated with new payment verification step.');
    }
  }
  return approvalId ?? undefined;
}

async function notifyBrowserPaymentResult(
  db: DbDriver,
  intent: PaymentIntentRow,
  data: Record<string, unknown>,
  sessionId?: string,
): Promise<void> {
  const resolvedSessionId = sessionId ?? (await new BrowserStore(db).getJob(intent.job_id))?.browser_session_id;
  const session = resolvedSessionId ? await getSession(resolvedSessionId) : undefined;
  if (!session) return;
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

async function resolveOrphanLookup(
  provider: BrowserPaymentProvider | undefined,
  intentId: string,
): Promise<PaymentOrphanLookupResult> {
  if (!provider) return { status: 'inconclusive', reason: 'provider_unavailable' };
  if (!provider.findOrphanAuthorization) return { status: 'not_found' };
  try {
    return await provider.findOrphanAuthorization(intentId);
    // eslint-disable-next-line no-catch-all/no-catch-all -- failed lookup is inconclusive so revoking retries safely
  } catch (error) {
    log.warn('Payment orphan authorization lookup failed', {
      provider: provider.id,
      intentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'inconclusive', reason: 'lookup_error' };
  }
}

export async function revokeIntentInProvider(
  db: DbDriver,
  intent: PaymentIntentRow,
  options: {
    readonly reason?: 'disconnect' | 'normal';
    readonly queue?: BrowserQueue;
    readonly skipStatusCardUpdate?: boolean;
    readonly skipLeaseRelease?: boolean;
  } = {},
): Promise<boolean> {
  const intentStore = new PaymentIntentStore(db);
  if (intent.state !== 'revoking') return false;
  const provider = getBrowserPaymentProvider(intent.provider_id);
  let externalRequestId = intent.external_request_id;

  if (!externalRequestId) {
    if (!provider) return false;
    if (provider.findOrphanAuthorization) {
      const lookup = await resolveOrphanLookup(provider, intent.id);
      if (lookup.status === 'inconclusive') {
        log.warn('Payment orphan lookup inconclusive during revocation; sweeper will retry', {
          provider: intent.provider_id,
          intentId: intent.id,
          reason: lookup.reason,
        });
        return false;
      }
      if (lookup.status === 'found') {
        externalRequestId = lookup.externalRequestId;
        await intentStore.recordExternalRequestIdInRevoking(intent.id, externalRequestId);
      }
    }
    if (!externalRequestId) {
      const aborted = await intentStore.completeRevocation(intent.id);
      if (aborted) {
        if (!options.skipStatusCardUpdate) {
          await editOrWithdrawStatusCard(aborted, 'Payment cancelled.');
        }
        if (!options.skipLeaseRelease) {
          const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id);
          if (options.queue && waiting.length) {
            await options.queue.wakeWaiters(waiting, `payment-revoked-${aborted.id}`);
          }
        }
      }
      return true;
    }
  }

  if (!provider) return false;
  const result = await provider.cancelAuthorization(externalRequestId, {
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
    if (!options.skipStatusCardUpdate) {
      await editOrWithdrawStatusCard(aborted, 'Payment cancelled.');
    }
    if (!options.skipLeaseRelease) {
      const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id);
      if (options.queue && waiting.length) {
        await options.queue.wakeWaiters(waiting, `payment-revoked-${aborted.id}`);
      }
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

  await new SiteLeaseStore(db).holdForPurchase(context.job.id, facts.site);

  const intentStore = new PaymentIntentStore(db);
  const intentId = `payintent-${randomUUID()}`;
  const ttlMs = provider.approvalMode === 'host_card' ? PURCHASE_CARD_LIFE_MS : PAYMENT_APPROVAL_TTL_MS;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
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
  const claimOptions = { maxChangedReplacements: MAX_PAYMENT_CHANGED_INTENTS };
  const claimed =
    provider.approvalMode === 'host_card'
      ? await intentStore.claimHostCardAwaitingApproval(claimInput, claimOptions)
      : await intentStore.claimCreating(claimInput, claimOptions);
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
  if (provider.approvalMode === 'host_card') {
    return hooks.requestHostCardApproval(context, facts, bounds, claimed.intent.id, options.changeText);
  }

  let finishedIntentId = claimed.intent.id;
  try {
    const req = buildAuthorizationRequest(claimed.intent.id, claimed.intent.idempotency_key, facts, surface, terms);
    const created = await provider.createAuthorization(req);
    if (!created.ok) {
      if (created.externalRequestId || created.reason === 'error') {
        let externalRequestId = created.externalRequestId;
        let forceRevoking = externalRequestId !== undefined;
        let lookupInconclusive = false;
        if (!externalRequestId) {
          const lookup = await resolveOrphanLookup(provider, claimed.intent.id);
          if (lookup.status === 'found') {
            externalRequestId = lookup.externalRequestId;
            forceRevoking = true;
          } else if (lookup.status === 'inconclusive') {
            forceRevoking = true;
            lookupInconclusive = true;
          }
        }
        const moved = await intentStore.abortToRevokingOrAborted(claimed.intent.id, ['creating'], created.reason, {
          externalRequestId,
          forceRevoking,
        });
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        if (moved?.state === 'revoking' && !lookupInconclusive) {
          await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-create-failed-${claimed.intent.id}`,
        );
      } else {
        await intentStore.finishCreate(claimed.intent.id, { outcome: 'failed', reason: created.reason });
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-create-failed-${claimed.intent.id}`,
        );
      }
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
    await authorityStore.settleRequestedCancellationForJob(context.job.id);
    if (!finished.ok) {
      return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
    }
    const intent = finished.intent;
    finishedIntentId = intent.id;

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
        const revoking = await intentStore.abortToRevokingOrAborted(
          intent.id,
          ['approved_ready'],
          'authority_create_failed',
        );
        if (revoking) await revokeIntentInProvider(db, revoking, { queue: orchestratorQueue?.() });
        return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
      }
      return hooks.executeAuthorizedPurchase(context, authorityId);
    }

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
      if (!moved) {
        const current = await intentStore.get(intent.id);
        if (
          current &&
          (current.state === 'approved_ready' ||
            current.state === 'issuing' ||
            current.state === 'committing' ||
            current.state === 'committed')
        ) {
          return {
            status: 'awaiting_external_approval',
            provider: provider.displayName,
            site: facts.site,
            repeat_safe: false,
          };
        }
        return { status: 'withdrawn', reason: 'card_delivery_failed', repeat_safe: false };
      }
      if (moved.state === 'revoking') {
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
  } catch (error) {
    const current = await intentStore.get(finishedIntentId).catch(() => undefined);
    if (
      current &&
      (current.state === 'creating' ||
        current.state === 'awaiting_approval' ||
        current.state === 'requires_action' ||
        current.state === 'approved_ready')
    ) {
      let externalRequestId = current.external_request_id ?? undefined;
      let forceRevoking = externalRequestId !== undefined;
      if (current.state === 'creating' && !externalRequestId) {
        const lookup = await resolveOrphanLookup(provider, current.id);
        if (lookup.status === 'found') {
          externalRequestId = lookup.externalRequestId;
          forceRevoking = true;
        } else if (lookup.status === 'inconclusive') {
          forceRevoking = true;
        }
      }
      const moved = await intentStore
        .abortToRevokingOrAborted(
          current.id,
          ['creating', 'awaiting_approval', 'requires_action', 'approved_ready'],
          'create_error',
          { externalRequestId, forceRevoking },
        )
        .catch(() => undefined);
      await authorityStore.settleRequestedCancellationForJob(context.job.id).catch(() => undefined);
      if (moved?.state === 'revoking') {
        await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() }).catch(() => undefined);
      }
      await context
        .wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-create-error-${current.id}`,
        )
        .catch(() => undefined);
    }
    throw error;
  }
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
    abortOptions: { readonly externalRequestId?: string; readonly forceRevoking?: boolean } = {},
  ): Promise<Record<string, unknown>> => {
    const moved = await intentStore.abortToRevokingOrAborted(intent.id, expectedStates, reason, abortOptions);
    await authorityStore.settleRequestedCancellationForJob(context.job.id);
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

  const startReplacementSafely = async (
    replacementFacts: PurchaseFacts,
    replacementSurface: BoundPaymentSurface,
    changeText: string,
  ): Promise<Record<string, unknown>> => {
    try {
      const replacementOutcome = await helpers.startReplacement(
        context,
        replacementFacts,
        bounds,
        replacementSurface,
        changeText,
      );
      await context.wakeWaiters(
        await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
        `payment-replace-settled-${intent.id}`,
      );
      return replacementOutcome;
    } catch (error) {
      await context
        .wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-replace-failed-${intent.id}`,
        )
        .catch(() => undefined);
      throw error;
    }
  };

  if (!provider) {
    return abortPreCommit(['approved_ready'], 'provider_unavailable', {
      status: 'withdrawn',
      reason: 'provider_unavailable',
      repeat_safe: false,
    });
  }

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
    if (moved?.state === 'revoking') {
      await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
    }
    return startReplacementSafely(firstConsented.facts, firstRead.surface, firstDrift);
  }
  if (authority.expires_at <= new Date().toISOString()) {
    await firstRead.element.dispose().catch(() => undefined);
    return abortPreCommit(['approved_ready'], 'expired', { status: 'expired', repeat_safe: false });
  }

  try {
    assertPaymentDiagnosticsSafe();
  } catch (error) {
    await firstRead.element.dispose().catch(() => undefined);
    throw error;
  }

  const issuing = await intentStore.claimIssuing(intent.id);
  if (!issuing) {
    await firstRead.element.dispose().catch(() => undefined);
    return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
  }

  let element: ElementHandle = firstRead.element;
  let signature: MerchantSignature = firstRead.signature;
  let activeSurface: BoundPaymentSurface = firstRead.surface;
  let externalRequestId = issuing.external_request_id;
  let registeredSecrets: readonly string[] = [];
  let activeCvc: string | undefined;
  const writtenFields = new Set<number>();
  let preExistingCvcNodes: PreExistingCvcNode[] = [];
  let checkoutFrameLoaders = new Map<string, string>();
  let releaseHold: (() => void) | undefined;
  let beginCommitted = false;
  let pressAttempted = false;
  let settled = false;

  const clearActiveSecrets = async (swallowErrors = false): Promise<boolean> => {
    let secretsSettled = true;
    if (registeredSecrets.length > 0) {
      const cvcFieldNodeId =
        activeSurface.kind === 'card_form'
          ? activeSurface.fields.find((f) => f.role === 'cvc')?.backendNodeId
          : undefined;
      const cvcWritten = cvcFieldNodeId !== undefined && writtenFields.has(cvcFieldNodeId);
      const settling = settleFilledPaymentSecrets(
        page,
        activeSurface,
        registeredSecrets,
        () => context.runtime.closeJob(context.job.id),
        {
          ...(activeSurface.kind === 'card_form' ? { writtenFields, preExistingCvcNodes, checkoutFrameLoaders } : {}),
          ...(activeCvc && cvcWritten ? { cvcValue: activeCvc } : {}),
        },
      );
      secretsSettled = await (swallowErrors ? settling.catch(() => false) : settling);
      if (secretsSettled) {
        registeredSecrets = [];
        activeCvc = undefined;
        preExistingCvcNodes = [];
        checkoutFrameLoaders = new Map();
      }
    }
    if (secretsSettled) {
      releaseHold?.();
      releaseHold = undefined;
    }
    return secretsSettled;
  };

  try {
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
        let orphanId = created.externalRequestId;
        let forceRevoking = orphanId !== undefined;
        if (!orphanId && created.reason === 'error') {
          const lookup = await resolveOrphanLookup(provider, issuing.id);
          if (lookup.status === 'found') {
            orphanId = lookup.externalRequestId;
            forceRevoking = true;
          } else if (lookup.status === 'inconclusive') {
            forceRevoking = true;
          }
        }
        return await abortPreCommit(
          ['issuing'],
          created.reason,
          {
            status: 'payment_declined',
            reason: created.reason,
            repeat_safe: false,
          },
          { externalRequestId: orphanId, forceRevoking },
        );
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
      let cleanupFailed = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          const retry = await provider.issueCredential(externalRequestId, 'steering_token');
          if (!retry.ok || retry.credential.kind !== 'steering_token') break;
          credential = retry.credential;
        }
        registeredSecrets = await registerPagePaymentSecrets(page, { lpt: credential.token });
        releaseHold = holdOnPaymentDestinations(guard, STRIPE_LPT_SITES, registeredSecrets);
        let settled = false;
        try {
          const injectRes = await injectSteeringToken(page, activeSurface, credential.token, context.assertActive);
          if (injectRes.status === 'exchanged') {
            exchanged = true;
          }
        } finally {
          settled = await clearActiveSecrets();
        }
        if (!settled) {
          cleanupFailed = true;
          exchanged = false;
          break;
        }
        if (exchanged) break;
      }

      if (!exchanged) {
        if (cleanupFailed) {
          return await abortPreCommit(['issuing'], 'lpt_cleanup_failed', {
            status: 'checkout_lapsed',
            repeat_safe: true,
          });
        }
        const moved = await intentStore.abortToRevokingOrAborted(issuing.id, ['issuing'], 'lpt_exchange_failed');
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        let revoked = true;
        if (moved?.state === 'revoking') {
          revoked = await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
        }
        if (revoked) {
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
            return await startReplacementSafely(
              fallbackFacts,
              fallbackSurface,
              `Instant ${provider.displayName} checkout did not complete on this site; the earlier request was cancelled. Approve this one-time card to finish, or tap Cancel.`,
            );
          }
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-lpt-failed-${issuing.id}`,
        );
        return { status: 'lpt_exchange_failed', repeat_safe: false };
      }
      postSteeringExchange = true;
    }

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
      await authorityStore.settleRequestedCancellationForJob(context.job.id);
      if (moved?.state === 'revoking') {
        await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
      }
      const surfaceForReplacement = secondRead.status === 'payment_entry_ready' ? secondRead.surface : initialSurface;
      return await startReplacementSafely(secondConsented.facts, surfaceForReplacement, secondDrift);
    }

    const beforeConfirmations = await helpers.readConfirmationBaseline(page, secondConsented.facts);

    await authorityStore.begin(
      context,
      authority.id,
      secondConsented.facts,
      async (txDb) => {
        const marked = await new PaymentIntentStore(txDb).markCommittingInTx(issuing.id);
        if (!marked) throw new PurchaseAuthorityError('cancelled');
        const facts = secondConsented.facts;
        if (facts.reservation || facts.generic?.booking) {
          await claimRegionWatchCommit(txDb, {
            jobId: context.job.id,
            site: facts.site,
            attemptId: authority.attempt_id,
            requestId: context.request.id,
            at: new Date().toISOString(),
            ...(facts.generic?.booking ? { booking: facts.generic.booking } : {}),
          });
        }
      },
      { postSteeringExchange },
    );
    beginCommitted = true;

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
      activeCvc = credential.cvc;
      releaseHold = holdOnPaymentDestinations(
        guard,
        new Set(activeSurface.allowedDestinationSites),
        registeredSecrets,
        {
          cvcValue: credential.cvc,
        },
      );

      preExistingCvcNodes = [];
      checkoutFrameLoaders = new Map();
      const fillResult = await fillNativePaymentGroup(page, activeSurface, credential, context.assertActive, {
        writtenFields,
        preExistingCvcNodes,
        checkoutFrameLoaders,
      });
      if (fillResult !== 'filled') {
        if (fillResult === 'focus_hijacked') {
          await context.runtime.closeJob(context.job.id);
        }
        await clearActiveSecrets();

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

      // Re-verify checkout terms and consent after card-fill events before clicking Pay.
      const postFillRead = await readMerchantPurchase(page, element, approvedFacts);
      if (postFillRead.status !== 'ready' && postFillRead.status !== 'payment_entry_ready') {
        await clearActiveSecrets();
        const lapsedOutcome = {
          status: 'checkout_lapsed',
          attempt_id: authority.attempt_id,
          repeat_safe: true,
        };
        await authorityStore.resolve(authority.attempt_id, {
          placed: false,
          source: 'step',
          evidence: { reason: 'post_fill_lapsed' },
          outcome: lapsedOutcome,
        });
        return await abortPreCommit(['committing'], 'post_fill_lapsed', lapsedOutcome);
      }
      if (postFillRead.element !== element) {
        await element.dispose().catch(() => undefined);
        element = postFillRead.element;
      }
      signature = postFillRead.signature;
      const postFillConsented = await helpers.readWithConsent(context, page, element, postFillRead.facts);
      if (postFillConsented.status !== 'ready' && postFillConsented.status !== 'payment_entry_ready') {
        await clearActiveSecrets();
        const lapsedOutcome = {
          status: 'checkout_lapsed',
          attempt_id: authority.attempt_id,
          repeat_safe: true,
        };
        await authorityStore.resolve(authority.attempt_id, {
          placed: false,
          source: 'step',
          evidence: { reason: 'post_fill_consent_changed' },
          outcome: lapsedOutcome,
        });
        return await abortPreCommit(['committing'], 'post_fill_lapsed', lapsedOutcome);
      }
      const postFillDrift = materialPurchaseChange(approvedFacts, postFillConsented.facts, bounds, {
        postSteeringExchange,
      });
      if (postFillDrift) {
        await clearActiveSecrets();
        const driftOutcome = {
          status: 'not_placed',
          reason: 'checkout_drifted',
          attempt_id: authority.attempt_id,
          repeat_safe: false,
        };
        await authorityStore.resolve(authority.attempt_id, {
          placed: false,
          source: 'step',
          evidence: { reason: 'post_fill_drifted', change: postFillDrift },
          outcome: driftOutcome,
        });
        const moved = await intentStore.abortToRevokingOrAborted(intent.id, ['committing'], 'checkout_drifted');
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        if (moved?.state === 'revoking') {
          await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
        }
        const surfaceForReplacement =
          postFillRead.status === 'payment_entry_ready' ? postFillRead.surface : activeSurface;
        return await startReplacementSafely(postFillConsented.facts, surfaceForReplacement, postFillDrift);
      }
    } else {
      for (const site of STRIPE_LPT_SITES) allowedPressSites.add(site);
    }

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
        commitAlreadyStarted: true,
        verifyBeforePress: async () => {
          const liveRead = await readMerchantPurchase(page, element, approvedFacts);
          if (liveRead.status !== 'ready' && liveRead.status !== 'payment_entry_ready') {
            if (liveRead.status === 'free' && liveRead.element !== element) {
              await liveRead.element.dispose().catch(() => undefined);
            }
            throw new BrowserActivationError('purchase_control');
          }
          const liveConsented = await helpers.readWithConsent(context, page, liveRead.element, liveRead.facts);
          if (liveRead.element !== element) {
            await liveRead.element.dispose().catch(() => undefined);
          }
          if (liveConsented.status !== 'ready' && liveConsented.status !== 'payment_entry_ready') {
            throw new BrowserActivationError('purchase_control');
          }
          const liveDrift = materialPurchaseChange(approvedFacts, liveConsented.facts, bounds, {
            postSteeringExchange,
          });
          if (liveDrift) {
            throw new BrowserActivationError('purchase_control');
          }
        },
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

    await clearActiveSecrets();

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
        settled = true;
        try {
          const committed = await intentStore.markCommitted(intent.id);
          await authorityStore.settleRequestedCancellationForJob(context.job.id);
          if (committed) await editOrWithdrawStatusCard(committed, 'Payment completed.');
          await notifyPurchaseOutcome(authority.id, authorityStore);
          await context.wakeWaiters(
            await new SiteLeaseStore(db).release(context.job.id, secondConsented.facts.site),
            `payment-committed-${authority.id}`,
          );
          // eslint-disable-next-line no-catch-all/no-catch-all -- post-commit cleanup never reverses a recorded placed purchase
        } catch (cleanupError) {
          log.warn('Post-commit payment settlement side effect failed', {
            intentId: intent.id,
            authorityId: authority.id,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
        }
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
      settled = true;
      try {
        await notifyPurchaseOutcome(authority.id, authorityStore);
        return await abortPreCommit(['committing'], 'merchant_declined', declineOutcome);
        // eslint-disable-next-line no-catch-all/no-catch-all -- post-decline cleanup never misreports a declined attempt as unconfirmed
      } catch (cleanupError) {
        log.warn('Post-decline payment cleanup failed', {
          intentId: intent.id,
          authorityId: authority.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
        return declineOutcome;
      }
    }

    const settleUnconfirmedAttempt = async (siteToRelease: string): Promise<Record<string, unknown>> => {
      const unconfirmed = await authorityStore.unconfirm(authority.attempt_id);
      settled = true;
      try {
        const markedUnconfirmed = (await intentStore.get(intent.id)) ?? (await intentStore.markUnconfirmed(intent.id));
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        if (markedUnconfirmed) {
          await editOrWithdrawStatusCard(
            markedUnconfirmed,
            'Checkout submitted, but confirmation could not be verified on the page. Check your email before retrying.',
          );
        }
        await notifyPurchaseOutcome(authority.id, authorityStore);
        await context.wakeWaiters(
          await new SiteLeaseStore(db).release(context.job.id, siteToRelease),
          `payment-unconfirmed-${authority.id}`,
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- post-unconfirm side effect never masks the unconfirmed outcome
      } catch (cleanupError) {
        log.warn('Post-unconfirm payment cleanup failed', {
          intentId: intent.id,
          authorityId: authority.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      return unconfirmed;
    };

    return await settleUnconfirmedAttempt(secondConsented.facts.site);
  } catch (error) {
    await clearActiveSecrets(true);

    if (!settled && beginCommitted && pressAttempted) {
      const unconfirmed = await authorityStore.unconfirm(authority.attempt_id);
      settled = true;
      try {
        const markedUnconfirmed = (await intentStore.get(intent.id)) ?? (await intentStore.markUnconfirmed(intent.id));
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        if (markedUnconfirmed) {
          await editOrWithdrawStatusCard(
            markedUnconfirmed,
            'Checkout submitted, but confirmation could not be verified on the page. Check your email before retrying.',
          );
        }
        await notifyPurchaseOutcome(authority.id, authorityStore);
        await context.wakeWaiters(
          await new SiteLeaseStore(db).release(context.job.id, approvedFacts.site),
          `payment-unconfirmed-${authority.id}`,
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- post-unconfirm side effect never masks the unconfirmed outcome
      } catch (cleanupError) {
        log.warn('Post-unconfirm payment cleanup failed', {
          intentId: intent.id,
          authorityId: authority.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      return unconfirmed;
    }
    if (!settled && beginCommitted && !pressAttempted) {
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
    if (!settled) {
      let orphanId = externalRequestId ?? undefined;
      let forceRevoking = orphanId !== undefined;
      if (!orphanId && provider) {
        const lookup = await resolveOrphanLookup(provider, intent.id);
        if (lookup.status === 'found') {
          orphanId = lookup.externalRequestId;
          forceRevoking = true;
        } else if (lookup.status === 'inconclusive') {
          forceRevoking = true;
        }
      }
      await abortPreCommit(
        ['issuing', 'approved_ready'],
        'commit_error',
        {
          status: 'withdrawn',
          reason: 'commit_error',
          repeat_safe: false,
        },
        { externalRequestId: orphanId, forceRevoking },
      );
    }
    if (error instanceof BrowserActivationError || error instanceof PurchaseAuthorityError) {
      return { status: 'checkout_lapsed', repeat_safe: true };
    }
    throw error;
  } finally {
    if (registeredSecrets.length === 0) {
      releaseHold?.();
      releaseHold = undefined;
    }
    await element.dispose().catch(() => undefined);
  }
}

export async function reconcilePaymentIntentOutcome(
  paymentIntentId: string,
  outcome: 'placed' | 'not_placed',
  db: DbDriver = getDb(),
  queue?: BrowserQueue,
): Promise<void> {
  const intentStore = new PaymentIntentStore(db);
  const reconciled =
    (await intentStore.reconcileUnconfirmed(paymentIntentId, outcome)) ?? (await intentStore.get(paymentIntentId));
  if (!reconciled) return;
  if (reconciled.state === 'revoking') {
    await revokeIntentInProvider(db, reconciled, { queue: queue ?? orchestratorQueue?.() });
  } else if (reconciled.state === 'committed') {
    await editOrWithdrawStatusCard(reconciled, 'Payment confirmed.');
  }
}

async function postNextActionStatusCard(
  db: DbDriver,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  nextAction: PaymentNextAction,
  expiresAt?: string | null,
): Promise<string | undefined> {
  const job = await new BrowserStore(db).getJob(intent.job_id);
  const facts = JSON.parse(intent.facts_json) as PurchaseFacts;
  const terms = resolvePaymentAuthorizationTerms(facts);
  if (!job || !terms) return undefined;
  return postExternalStatusCard(job.browser_session_id, intent, provider, facts, terms, { nextAction, expiresAt }, db);
}

export async function pollExternalPaymentIntentsOnce(
  queue: BrowserQueue,
  enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>,
): Promise<void> {
  if (pollerStopped) return;
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);

  for (const readyIntent of await intentStore.listApprovedReadyWithoutAuthority()) {
    if (pollerStopped) break;
    try {
      await promoteExternalIntentToCommit(db, queue, readyIntent, enqueueCommit);
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing recovery promotion must not starve remaining intents
    } catch (error) {
      log.warn('Approved payment intent promotion retry failed', {
        intentId: readyIntent.id,
        provider: readyIntent.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if ((await db.hasTable('gws_ea_browser_pending_commits')) && (await db.hasTable('gws_ea_browser_authorities'))) {
    const pendingCommits = await db.all<{ authority_id: string }>(
      `SELECT pc.authority_id
       FROM gws_ea_browser_pending_commits pc
       JOIN gws_ea_browser_authorities a ON a.id = pc.authority_id
       WHERE pc.queued_request_id IS NULL
         AND a.state = 'live'
         AND a.payment_intent_id IS NOT NULL`,
    );
    for (const pending of pendingCommits) {
      if (pollerStopped) break;
      try {
        await enqueueCommit(queue, pending.authority_id);
        // eslint-disable-next-line no-catch-all/no-catch-all -- one failing enqueue retry must not starve remaining commits
      } catch (error) {
        log.warn('Pending payment commit enqueue retry failed', {
          authorityId: pending.authority_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const pollable = await intentStore.listPollableExternalIntents();
  for (const intent of pollable) {
    if (pollerStopped) break;
    if (!intent.external_request_id) continue;
    const provider = getBrowserPaymentProvider(intent.provider_id);
    if (!provider) continue;
    try {
      const polled = await provider.pollAuthorization(intent.external_request_id);
      if (pollerStopped) break;
      if (!polled.ok) {
        if (polled.reason === 'not_found') {
          const aborted = await intentStore.markTerminalFromProvider(intent.id, 'provider_not_found');
          if (aborted) {
            await editOrWithdrawStatusCard(aborted, 'Payment request is no longer active.');
            await queue.wakeWaiters(
              await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id),
              `payment-not-found-${aborted.id}`,
            );
            await notifyBrowserPaymentResult(db, aborted, { status: 'payment_declined', reason: 'not_found' });
          }
        }
        continue;
      }

      if (polled.status === 'approved') {
        if (pollerStopped) break;
        const authorityId = await promoteExternalIntentToCommit(db, queue, intent, enqueueCommit);
        if (authorityId) {
          const fresh = await intentStore.get(intent.id);
          if (fresh)
            await editOrWithdrawStatusCard(fresh, `Approved in ${provider.displayName} — completing checkout…`);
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
            await editOrWithdrawStatusCard(moved, renderNonResumableNextActionMessage(provider, polled.nextAction));
            await intentStore.clearStatusCard(moved.id);
            if (moved.state === 'revoking') {
              await revokeIntentInProvider(db, moved, { queue, skipStatusCardUpdate: true });
            } else {
              await queue.wakeWaiters(
                await new SiteLeaseStore(db).releaseUnheldPurchases(moved.job_id),
                `payment-requires-action-restart-${moved.id}`,
              );
            }
            await notifyBrowserPaymentResult(db, moved, {
              status: 'requires_action_restart',
              provider: provider.displayName,
              site: moved.site,
              resolution: polled.nextAction.resolution,
              message: `${provider.displayName} requires the principal to complete a verification step in the payment app before purchase can be retried.`,
              repeat_safe: true,
            });
          }
          continue;
        }
        if (nextJson && nextJson !== intent.next_action_json && polled.nextAction) {
          const effectiveExpiresAt = polled.expiresAt ?? intent.expires_at ?? undefined;
          const deliveredCardId = await postNextActionStatusCard(
            db,
            intent,
            provider,
            polled.nextAction,
            effectiveExpiresAt,
          );
          if (deliveredCardId) {
            await intentStore.updateRequiresAction(intent.id, nextJson, effectiveExpiresAt);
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
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing intent must never starve other jobs' polls
    } catch (error) {
      log.warn('External payment intent poll failed', {
        intentId: intent.id,
        provider: intent.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function sweepBrowserPaymentIntents(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);

  const expiryCutoff = new Date();
  const expiryCutoffIso = expiryCutoff.toISOString();
  for (const expired of await intentStore.listExpiredWaiting(expiryCutoff)) {
    try {
      const moved = await intentStore.abortToRevokingOrAborted(
        expired.id,
        ['awaiting_approval', 'requires_action', 'approved_ready'],
        'expired',
        { requireExpiredBefore: expiryCutoffIso, now: expiryCutoff },
      );
      if (moved) {
        if (moved.approval_mode === 'host_card') {
          const cards = await detachPurchaseCards(moved.job_id, 'expired');
          await finishPurchaseCardWithdrawals(cards, 'Withdrawn: payment approval expired.');
        }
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
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing intent expiry must not abort remaining sweeps
    } catch (error) {
      log.warn('Payment intent expiry sweep failed', {
        intentId: expired.id,
        provider: expired.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const revoking of await intentStore.listRevoking()) {
    try {
      await revokeIntentInProvider(db, revoking, { queue });
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing revocation retry must not block remaining revocations
    } catch (error) {
      log.warn('Payment intent revocation sweep failed', {
        intentId: revoking.id,
        provider: revoking.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function recoverBrowserPaymentIntents(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);
  const authorityStore = new PurchaseAuthorityStore(db);

  for (const row of await intentStore.listInFlightForRecovery()) {
    try {
      if (row.state === 'creating' || (row.state === 'issuing' && row.external_request_id === null)) {
        // Keep startup non-blocking: move to durable `revoking` so the sweeper performs orphan lookup and revocation.
        await intentStore.abortToRevokingOrAborted(row.id, [row.state], 'host_crashed', {
          forceRevoking: true,
        });
        await authorityStore.settleRequestedCancellationForJob(row.job_id);
      } else if (row.state === 'issuing') {
        const moved = await intentStore.abortToRevokingOrAborted(row.id, ['issuing'], 'host_crashed');
        await authorityStore.settleRequestedCancellationForJob(row.job_id);
        if (moved?.state === 'aborted') {
          await queue.wakeWaiters(
            await queue.leases.releaseUnheldPurchases(row.job_id),
            `payment-recovery-${moved.id}`,
          );
        }
      } else if (row.state === 'committing') {
        const authority = row.authority_id ? await authorityStore.get(row.authority_id) : undefined;
        if (authority?.state === 'committed') {
          await intentStore.markCommitted(row.id);
          await authorityStore.settleRequestedCancellationForJob(row.job_id);
          await queue.wakeWaiters(
            await queue.leases.releaseUnheldPurchases(row.job_id),
            `payment-recovery-committed-${row.id}`,
          );
        } else if (authority?.state === 'revoked') {
          const moved = await intentStore.abortToRevokingOrAborted(row.id, ['committing'], 'authority_revoked');
          await authorityStore.settleRequestedCancellationForJob(row.job_id);
          if (moved?.state === 'aborted') {
            await queue.wakeWaiters(
              await queue.leases.releaseUnheldPurchases(row.job_id),
              `payment-recovery-revoked-${row.id}`,
            );
          }
        } else {
          if (authority?.state === 'committing') {
            await authorityStore.unconfirm(authority.attempt_id);
          }
          await intentStore.markUnconfirmed(row.id);
          await authorityStore.settleRequestedCancellationForJob(row.job_id);
          await queue.wakeWaiters(
            await queue.leases.releaseUnheldPurchases(row.job_id),
            `payment-recovery-unconfirmed-${row.id}`,
          );
        }
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- startup recovery must isolate per-intent errors so browser queue still starts
    } catch (error) {
      log.warn('Payment intent startup recovery failed', {
        intentId: row.id,
        provider: row.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const readyIntent of await intentStore.listApprovedReadyWithoutAuthority()) {
    try {
      await promoteExternalIntentToCommit(db, undefined, readyIntent, async () => undefined);
      // eslint-disable-next-line no-catch-all/no-catch-all -- startup recovery must isolate per-intent errors so browser queue still starts
    } catch (error) {
      log.warn('Payment intent approved-ready recovery failed', {
        intentId: readyIntent.id,
        provider: readyIntent.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function startPaymentPoller(
  queue: BrowserQueue,
  enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>,
): void {
  orchestratorQueue = () => queue;
  if (pollerTimer) clearInterval(pollerTimer);
  pollerTimer = undefined;
  pollerStopped = false;
  pollerTimer = setInterval(() => {
    if (polling || pollerStopped) return;
    polling = true;
    const run = pollExternalPaymentIntentsOnce(queue, enqueueCommit)
      .catch((error: unknown) =>
        log.warn('External payment poll failed', { error: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => {
        polling = false;
        if (activePollPromise === run) activePollPromise = undefined;
      });
    activePollPromise = run;
  }, PAYMENT_POLL_INTERVAL_MS);
  pollerTimer.unref();
}

export async function stopPaymentPoller(): Promise<void> {
  pollerStopped = true;
  if (pollerTimer) clearInterval(pollerTimer);
  pollerTimer = undefined;
  const inflight = activePollPromise;
  if (inflight) {
    await inflight.catch(() => undefined);
  }
}

export function registerPaymentOrchestratorHandlers(queueGetter: () => BrowserQueue): void {
  orchestratorQueue = queueGetter;
  disconnectUnsubscribe?.();
  disconnectUnsubscribe = onPaymentProviderDisconnected(async (providerId) => {
    const db = getDb();
    if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
    const intentStore = new PaymentIntentStore(db);
    const queue = orchestratorQueue?.();
    const affected = await intentStore.cancelActiveIntentsForProvider(providerId, 'provider_disconnected');
    for (const row of affected) {
      if (isInFlightPaymentIntentState(row.state)) continue;
      try {
        if (row.state === 'revoking') {
          let revoked = await revokeIntentInProvider(db, row, { reason: 'disconnect', queue });
          if (!revoked) {
            // Retry once while host credentials are still present before sign-out removes them.
            revoked = await revokeIntentInProvider(db, row, { reason: 'disconnect', queue });
          }
          if (!revoked) {
            await editOrWithdrawStatusCard(
              row,
              'Payment connector was disconnected before cancellation could be confirmed — please check and cancel any pending request in the payment app.',
            );
            const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(row.job_id);
            if (queue && waiting.length) {
              await queue.wakeWaiters(waiting, `payment-disconnected-${row.id}`);
            }
          }
        } else if (row.state === 'aborted') {
          await editOrWithdrawStatusCard(row, 'Payment cancelled because the payment connector was disconnected.');
          const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(row.job_id);
          if (queue && waiting.length) {
            await queue.wakeWaiters(waiting, `payment-disconnected-${row.id}`);
          }
        }
        await notifyBrowserPaymentResult(db, row, {
          status: 'withdrawn',
          reason: 'provider_disconnected',
          repeat_safe: false,
        });
        // eslint-disable-next-line no-catch-all/no-catch-all -- isolate per-row disconnect failures so remaining intents still settle
      } catch (error) {
        log.warn('Failed to settle payment intent during provider disconnect', {
          intentId: row.id,
          provider: providerId,
          error: error instanceof Error ? error.message : String(error),
        });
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
  if (isInFlightPaymentIntentState(cancelled.state)) return;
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

registerApprovalHandler(BROWSER_PAYMENT_STATUS_ACTION, async () => undefined, {
  restartSafe: true,
  rejectionNote: () => null,
  finalizeRejection: settlePaymentStatusCardOutcome,
});

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'reject') await settlePaymentStatusCardOutcome(event);
});
