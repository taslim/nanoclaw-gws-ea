import { createHash, randomUUID } from 'node:crypto';
import { errors, type ElementHandle, type Page } from 'playwright-core';

import {
  cardQuestionTooLong,
  MAX_CARD_QUESTION_LENGTH,
  PRIVATE_PAYMENT_STEP,
  REJECT_OPTION,
} from '../../channels/ask-question.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { formatLocalTimeWithZone } from '../../timezone.js';
import type { PendingApproval } from '../../types.js';
import { finishApprovalWithdrawal, detachApproval } from '../approvals/lifecycle.js';
import { registerApprovalHandler, requestApproval, type RequestPicture } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { quoted } from '../approvals/request-text.js';
import { sendPrincipalNotice } from '../gws-ea-notices/index.js';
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
  siteCard,
} from './cards.js';
import { connectorCheckoutPicture } from './checkout-picture.js';
import { activateControl, ensureBrowserNavigationGuard } from './commit-classifier.js';
import type { ConfirmationEvidence } from './confirmation.js';
import { connectorConsent, locateConnectorControl, rebindConnectorSurface } from './connector-checkout.js';
import { consentStopsForAgent } from './consent.js';
import { BrowserStore } from './db.js';
import {
  currencyExponent,
  declaredPaymentTerms,
  formatMoney,
  recurringCadence,
  type PurchaseBounds,
  type PurchaseFacts,
  type ResolvedPaymentAuthorizationTerms,
} from './fingerprint.js';
import { checkoutMerchant, genericCheckoutSignature } from './generic-signature.js';
import { SiteLeaseStore } from './leases.js';
import type { MerchantPurchaseEvidence } from './merchant-contract.js';
import { writeBrowserNotice } from './notices.js';
import { merchantPaymentProgress, waitForPaymentResult } from './payment-result.js';
import { registerPagePaymentSecrets } from './page-privacy.js';
import {
  isInFlightPaymentIntentState,
  PaymentIntentStore,
  verificationDeadline,
  type PaymentIntentRow,
} from './payment-intent-store.js';
import {
  getBrowserPaymentProvider,
  needsNewAuthorization,
  onPaymentProviderDisconnected,
  resolveActivePaymentProvider,
  validatePublicHttpsUrl,
  type BrowserPaymentProvider,
  type PaymentAuthorizationRequest,
  type PaymentNextAction,
  type PaymentOrphanLookupResult,
  type PaymentProviderCause,
  type PaymentProviderFailure,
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
import { claimRegionWatchCommit, releaseRegionWatchCommit, type RegionWatchClaim } from './watch-state.js';

export const BROWSER_PAYMENT_STATUS_ACTION = 'browser_payment_status';
export const PAYMENT_APPROVAL_TTL_MS = 30 * 60_000;
export const MAX_PAYMENT_CHANGED_INTENTS = MAX_CHANGED_CARDS;

const PAYMENT_POLL_INTERVAL_MS = 3_000;
/** How long a filled card form gets to enable its press: a processor checks the card before it lets the press go. */
const PRESS_ENABLE_TIMEOUT_MS = 10_000;
const PAYMENT_CARD_TEXT_LIMIT = 300;
// The provider only returns its link and next step after authorization. Allow for
// the quoted instruction, 512 characters of link and host, and a localized deadline.
const PROVIDER_STEP_RESERVE = PAYMENT_CARD_TEXT_LIMIT + 512 + 160;
const PAYMENT_CARD_LIMIT = MAX_CARD_QUESTION_LENGTH - ERRAND_ORIGIN_LINE.length - 2;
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

/** Validates an HTTPS URL (no userinfo, whitespace, or control chars; rejects IP literals & private hosts). */
export function validateActionHttpsUrl(
  raw: string | null | undefined,
): { readonly url: string; readonly host: string } | undefined {
  return validatePublicHttpsUrl(raw);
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
 * The spend request's context, which the connector requires to run at least 100 characters: the merchant the host
 * bound and the site whose page takes the card, and the items and amount the browser agent declared, clipped and
 * stripped of line breaks.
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
    ? ` Recurring ${recurringCadence(terms.recurring)} up to ${money} per period.`
    : ' One-time checkout payment.';
  const extraTerms = summarizeHostTermsForContext(facts);
  const platform = facts.generic?.platform;
  const base =
    `Assistant browser checkout on ${facts.site}${platform ? ` through ${platform}` : ''} for ${money} (${terms.currency.toUpperCase()}). ` +
    `Items: ${itemSummary || 'checkout order'}.${recurringNote}${extraTerms}`;
  return base.length >= 100
    ? base
    : `${base} The assistant read this amount from the checkout; the card is capped at it.`;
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
    // The page that takes the card, which may be a payment processor's: the merchant alone would hide it.
    merchantUrl: facts.origin,
    amountMinor: terms.amountMinor,
    currency: terms.currency.toLowerCase(),
    context: synthesizePaymentContext(facts, terms),
    lineItems,
    totals,
    ...(terms.recurring ? { recurring: terms.recurring } : {}),
  };
}

function paymentCard(site: string, terms: ResolvedPaymentAuthorizationTerms, question: string) {
  const amount = `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency.toUpperCase()}`;
  return siteCard(site, `${site} · ${amount}`, `Payment · ${amount}`, question);
}

function paymentSummary(
  facts: PurchaseFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  clock: PrincipalClock,
  changeText?: string,
): string {
  const lines: string[] = [];
  if (changeText) lines.push(changeText);
  const items = facts.generic?.items ?? facts.items.map((item) => item.title);
  const shown = items.slice(0, 5);
  lines.push(...shown.map((item) => quoted(item, PAYMENT_CARD_TEXT_LIMIT)));
  if (items.length > shown.length)
    lines.push(`Plus ${items.length - shown.length} more (${items.length} items in all).`);
  const via = facts.generic?.platform ? ` through ${facts.generic.platform}` : '';
  lines.push(
    terms.recurring
      ? `Repeats ${recurringCadence(terms.recurring)}${via}. Each payment is capped at the checkout total.`
      : `One-time payment${via}. The checkout total is the limit.`,
  );
  const money =
    currencyExponent(facts.currency) === undefined
      ? undefined
      : (amount: number) => formatMoney(amount, facts.currency);
  lines.push(
    ...termLines(facts, facts.reservation?.partySize ?? facts.generic?.booking?.partySize, money, clock),
    ...choiceLines(facts),
  );
  return lines.join('\n');
}

type VerificationStep = PaymentNextAction | 'card_pending' | 'verification_pending';

export function renderExternalStatusCard(input: {
  readonly providerName: string;
  readonly facts: PurchaseFacts;
  readonly terms: ResolvedPaymentAuthorizationTerms;
  readonly approvalUrl?: string;
  readonly nextAction?: VerificationStep;
  readonly expiresAt?: string | null;
  readonly changeText?: string;
  readonly clock?: PrincipalClock;
  /** A verification request can also be the first card the principal sees. */
  readonly followUp?: boolean;
}): string {
  const { providerName, facts, terms, nextAction, expiresAt } = input;
  const clock: PrincipalClock = input.clock ?? (() => 'UTC');
  const action = typeof nextAction === 'object' ? nextAction : undefined;
  const link = validatePublicHttpsUrl(action?.actionUrl) ?? validatePublicHttpsUrl(input.approvalUrl);
  const lines: string[] = [];
  if (nextAction) {
    if (action) lines.push(quoted(action.displayMessage, PAYMENT_CARD_TEXT_LIMIT));
    else if (nextAction === 'card_pending') lines.push(`I’m waiting for ${providerName} to issue the card.`);
    else lines.push(`Finish verification in ${providerName}.`);
    if (action && needsNewAuthorization(action)) lines.push('You’ll need to approve a new payment afterward.');
    else {
      const by = expiresAt ? ` by ${formatLocalTimeWithZone(expiresAt, clock(expiresAt))}` : '';
      lines.push(
        nextAction === 'card_pending'
          ? `If it’s ready${by}, I’ll recheck the order and continue automatically.`
          : `If you finish${by}, I’ll recheck the order and continue automatically.`,
      );
    }
  }
  if (!nextAction || !input.followUp) lines.push(paymentSummary(facts, terms, clock, input.changeText));
  if (link) lines.push(`${nextAction ? 'Open' : 'Approve in'} ${providerName} (${link.host})`, link.url);
  else if (!nextAction) lines.push(`Approve in ${providerName}.`);
  else if (action) lines.push(`Open ${providerName} to continue.`);
  return lines.join('\n');
}

function renderNonResumableNextActionMessage(provider: BrowserPaymentProvider, action: PaymentNextAction): string {
  const link = validatePublicHttpsUrl(action.actionUrl);
  return [
    `${PRIVATE_PAYMENT_STEP} ${provider.displayName}`,
    quoted(action.displayMessage, PAYMENT_CARD_TEXT_LIMIT),
    ...(link ? [`Open ${link.host}`, link.url] : []),
  ].join('\n');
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

// A receipt can arrive while the channel is editing the same message to say it is missing.
const statusEdits = new Map<string, Promise<void>>();
async function editOrWithdrawStatusCard(
  intent: PaymentIntentRow,
  message: string,
  checkPending?: PaymentIntentStore,
): Promise<void> {
  const previous = statusEdits.get(intent.id) ?? Promise.resolve();
  const edit = previous.then(async () => {
    if (checkPending && (await checkPending.get(intent.id))?.state !== 'unconfirmed') return;
    const approval = await detachIntentStatusCard(intent);
    if (approval) await finishApprovalWithdrawal(approval, message);
  });
  const tail = edit.catch(() => undefined);
  statusEdits.set(intent.id, tail);
  try {
    await edit;
  } finally {
    if (statusEdits.get(intent.id) === tail) statusEdits.delete(intent.id);
  }
}

async function postExternalStatusCard(
  sessionId: string,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  facts: PurchaseFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  options: {
    readonly approvalUrl?: string;
    readonly nextAction?: VerificationStep;
    readonly changeText?: string;
    readonly picture?: RequestPicture | null;
  },
  db: DbDriver = getDb(),
): Promise<string | undefined> {
  const session = await getSession(sessionId);
  const approverUserId = await principalApproverUserId();
  if (!session || !approverUserId) return undefined;
  const clock = await loadPrincipalClock();
  const changeText = options.changeText ?? intent.change_text ?? undefined;
  const instructions = {
    providerName: provider.displayName,
    facts,
    terms,
    approvalUrl: options.approvalUrl ?? intent.approval_url ?? undefined,
    nextAction: options.nextAction,
    followUp: Boolean(intent.status_card_approval_id),
    expiresAt: intent.expires_at,
    changeText,
    clock,
  };
  let card = paymentCard(facts.site, terms, renderExternalStatusCard(instructions));
  // Keep the verification deadline, instructions and Cancel action together even if a signed URL is too long.
  // Never shorten a provider URL or substitute the earlier authorization link.
  let separateLink: string | undefined;
  if (options.nextAction && cardQuestionTooLong(card.title, card.question, PAYMENT_CARD_LIMIT)) {
    const action = typeof options.nextAction === 'object' ? options.nextAction : undefined;
    separateLink = (validatePublicHttpsUrl(action?.actionUrl) ?? validatePublicHttpsUrl(instructions.approvalUrl))?.url;
    card = paymentCard(
      facts.site,
      terms,
      renderExternalStatusCard({
        ...instructions,
        approvalUrl: undefined,
        nextAction: action ? { ...action, actionUrl: null } : options.nextAction,
      }),
    );
  }
  if (cardQuestionTooLong(card.title, card.question, PAYMENT_CARD_LIMIT)) return undefined;
  const approvalId = await requestApproval({
    session,
    agentName: 'browser',
    action: BROWSER_PAYMENT_STATUS_ACTION,
    payload: {
      intentId: intent.id,
      jobId: intent.job_id,
      summary: paymentCard(
        facts.site,
        terms,
        intent.status_card_approval_id ? '' : paymentSummary(facts, terms, clock, changeText),
      ).question,
    },
    ...card,
    approverUserId,
    expiresAt: intent.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
    originLine: ERRAND_ORIGIN_LINE,
    options: [
      {
        label: 'Cancel payment',
        selectedLabel: 'Cancellation requested',
        value: REJECT_OPTION,
        style: 'danger',
        reaction: 'thumbs_down',
      },
    ],
    ...(options.picture === undefined ? {} : { pictures: [options.picture] }),
  });
  if (approvalId) {
    const approval = await getPendingApproval(approvalId);
    const attached = await new PaymentIntentStore(db).attachStatusCard(intent.id, approvalId, {
      statusCardJson: approval ? JSON.stringify(approval) : undefined,
      nextActionJson: options.nextAction ? JSON.stringify(options.nextAction) : undefined,
    });
    if (!attached) {
      const orphan = (await detachApproval(approvalId)) ?? approval;
      if (orphan) await finishApprovalWithdrawal(orphan, 'Payment request is no longer active.');
      return undefined;
    }
    if (separateLink && attached.status_card_approval_id === approvalId && attached.state === 'requires_action') {
      await sendPrincipalNotice(
        `${PRIVATE_PAYMENT_STEP} ${provider.displayName}\n${separateLink}`,
        'payment-verification-link',
      );
    }
    if (intent.status_card_approval_id && intent.status_card_approval_id !== approvalId) {
      await editOrWithdrawStatusCard(intent, 'See the latest verification request.');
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

function paymentStatusIntentId(payload: string): string | undefined {
  try {
    const data: unknown = JSON.parse(payload);
    return isRecord(data) && typeof data.intentId === 'string' ? data.intentId : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** A rejection is durable before its finalizer marks the intent cancelled. A verification
 * card can replace the original in that interval, so check every rejected card for this intent. */
async function hasPaymentRejection(db: DbDriver, intent: PaymentIntentRow): Promise<boolean> {
  if (intent.approval_mode !== 'external') return false;
  const rejected = await db.all<{ approval_id: string; payload: string }>(
    "SELECT approval_id,payload FROM pending_approvals WHERE action = ? AND status = 'rejected'",
    BROWSER_PAYMENT_STATUS_ACTION,
  );
  return rejected.some(
    (row) => row.approval_id === intent.status_card_approval_id || paymentStatusIntentId(row.payload) === intent.id,
  );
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
  const created = await db.transaction(async () => {
    const fresh = await intentStore.get(intent.id);
    if (
      !fresh ||
      fresh.state !== intent.state ||
      fresh.updated_at !== intent.updated_at ||
      (fresh.expires_at !== null && fresh.expires_at <= new Date().toISOString()) ||
      (fresh.state !== 'awaiting_approval' && fresh.state !== 'requires_action' && fresh.state !== 'approved_ready') ||
      fresh.cancel_requested === 1 ||
      (await hasPaymentRejection(db, fresh))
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
        expiresAt: fresh.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
      }));
    if (authority.state !== 'live') return undefined;
    // A parked checkout has already consumed its queue request id. Only a fresh approval poll
    // can advance its generation. The payment, authority and eventual attempt keep their ids.
    if (fresh.state === 'requires_action' && fresh.authority_id) {
      await db.run(
        'UPDATE gws_ea_browser_pending_commits SET generation = generation + 1, queued_request_id = NULL WHERE authority_id = ?',
        authority.id,
      );
    }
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

/** The provider returns failures without logging them, so each failed call is logged once, where it was made. */
function logProviderFailure(
  message: string,
  intentId: string,
  providerId: string,
  failure: PaymentProviderFailure,
): void {
  log.warn(message, {
    intentId,
    provider: providerId,
    step: failure.step,
    cause: failure.cause,
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
    retryable: failure.retryable,
  });
}

/** Refused before anything reached the provider, so no request exists for a lookup to find. */
const reachedNoRequest = (cause: PaymentProviderCause): boolean =>
  cause === 'unavailable' || cause === 'auth_refused' || cause === 'invalid_request';

/** Polls repeat every few seconds, so a poll that keeps failing the same way is logged when it starts failing. */
const failingPolls = new Map<string, PaymentProviderCause>();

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
    logProviderFailure(
      'Payment authorization revocation failed; sweeper will retry',
      intent.id,
      intent.provider_id,
      result,
    );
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

export interface StartPaymentIntentOptions {
  /** The line the approval opens with when this payment replaces one that could not complete. */
  readonly changeText?: string;
  /** A view of the checkout near its press, taken before any card detail is filled; it may not show the total. */
  readonly picture?: RequestPicture | null;
}

export interface StartPaymentIntentHooks {
  readonly requestHostCardApproval: (
    context: BrowserExecutionContext,
    facts: PurchaseFacts,
    bounds: PurchaseBounds,
    paymentIntentId: string,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
  readonly executeAuthorizedPurchase: (
    context: BrowserExecutionContext,
    authorityId: string,
  ) => Promise<Record<string, unknown>>;
  readonly enqueueCommit: (queue: BrowserQueue, authorityId: string) => Promise<void>;
}

/**
 * Starts a connector payment for a checkout's declared facts and asks the principal to approve it, in the connector
 * or on a host card. Never returns `approval_url`, `action_url`, or `next_action_json` to the `browser` container.
 */
export async function startPaymentIntent(
  context: BrowserExecutionContext,
  facts: PurchaseFacts,
  bounds: PurchaseBounds,
  surface: BoundPaymentSurface,
  hooks: StartPaymentIntentHooks,
  options: StartPaymentIntentOptions = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const authorityStore = new PurchaseAuthorityStore(db);
  if (await authorityStore.waitOnEarlier(context.job.id, facts.site)) {
    return { status: 'waiting_on_earlier', site: facts.site, repeat_safe: true };
  }

  const resolved = await resolveActivePaymentProvider();
  if (resolved.status !== 'available') {
    return { status: 'card_needed', site: facts.site, repeat_safe: true };
  }
  const provider = resolved.provider;
  const terms = declaredPaymentTerms(facts);
  if (!terms) {
    return { status: 'card_needed', site: facts.site, repeat_safe: true };
  }

  if (provider.approvalMode === 'external') {
    const preview = paymentCard(
      facts.site,
      terms,
      paymentSummary(facts, terms, await loadPrincipalClock(), options.changeText),
    );
    if (cardQuestionTooLong(preview.title, preview.question, PAYMENT_CARD_LIMIT - PROVIDER_STEP_RESERVE))
      return {
        status: 'facts_incomplete',
        missing: ['Checkout terms are too long to show in full.'],
        repeat_safe: false,
      };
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
    return hooks.requestHostCardApproval(context, facts, bounds, claimed.intent.id, options);
  }

  let finishedIntentId = claimed.intent.id;
  try {
    const req = buildAuthorizationRequest(claimed.intent.id, claimed.intent.idempotency_key, facts, surface, terms);
    const created = await provider.createAuthorization(req);
    if (!created.ok) {
      logProviderFailure('Payment authorization create failed', claimed.intent.id, provider.id, created);
      if (created.externalRequestId || !reachedNoRequest(created.cause)) {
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
        const moved = await intentStore.abortToRevokingOrAborted(claimed.intent.id, ['creating'], created.cause, {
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
        await intentStore.finishCreate(claimed.intent.id, { outcome: 'failed', reason: created.cause });
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-create-failed-${claimed.intent.id}`,
        );
      }
      if (created.cause === 'unavailable' || created.cause === 'auth_refused') {
        return { status: 'card_needed', site: facts.site, reason: created.cause, repeat_safe: true };
      }
      return {
        status: 'payment_declined',
        provider: provider.displayName,
        reason: created.cause,
        repeat_safe: false,
      };
    }

    const finished = await intentStore.finishCreate(claimed.intent.id, {
      outcome: 'created',
      externalRequestId: created.externalRequestId,
      status: created.status,
      approvalUrl: created.approvalUrl,
      nextActionJson: created.nextAction ? JSON.stringify(created.nextAction) : undefined,
      expiresAt:
        created.status === 'requires_action'
          ? verificationDeadline(claimed.intent, { providerExpiry: created.expiresAt, action: created.nextAction })
          : created.expiresAt,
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
      return {
        status: 'payment_declined',
        provider: provider.displayName,
        reason: intent.abort_reason ?? 'declined',
        repeat_safe: false,
      };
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
        nextAction:
          created.status === 'requires_action' ? (created.nextAction ?? 'verification_pending') : created.nextAction,
        changeText: options.changeText,
        picture: options.picture,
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
  readonly verifyPlaced: (
    page: Page,
    authority: SpendingAuthority,
    store: PurchaseAuthorityStore,
    facts: PurchaseFacts,
    beforeConfirmations: ReadonlySet<string> | undefined,
    confirmations: readonly ConfirmationEvidence[],
  ) => Promise<
    | {
        readonly evidence: MerchantPurchaseEvidence;
        readonly recordAccount: string | null;
        readonly outcome: Record<string, unknown>;
      }
    | undefined
  >;
  readonly readConfirmationBaseline: (page: Page, facts: PurchaseFacts) => Promise<Set<string> | undefined>;
  readonly startReplacement: (
    context: BrowserExecutionContext,
    facts: PurchaseFacts,
    bounds: PurchaseBounds,
    surface: BoundPaymentSurface,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
}

/**
 * Commits an approved connector payment. Nothing compares the checkout with the approved charge: the connector
 * declines a charge above it, and a retry is a new approval.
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
  const lapsed = (): Record<string, unknown> => ({ status: 'checkout_lapsed', repeat_safe: true });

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
    options: StartPaymentIntentOptions,
  ): Promise<Record<string, unknown>> => {
    try {
      const replacementOutcome = await helpers.startReplacement(
        context,
        replacementFacts,
        bounds,
        replacementSurface,
        options,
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

  assertPaymentDiagnosticsSafe();
  let element: ElementHandle | undefined;
  let activeSurface = JSON.parse(intent.surface_json) as BoundPaymentSurface;
  let externalRequestId = intent.external_request_id;
  let registeredSecrets: readonly string[] = [];
  let activeCvc: string | undefined;
  const writtenFields = new Set<number>();
  let preExistingCvcNodes: PreExistingCvcNode[] = [];
  let checkoutFrameLoaders = new Map<string, string>();
  let releaseHold: (() => void) | undefined;
  let beginCommitted = false;
  let pressAttempted = false;
  let settled = false;
  let watchClaim: RegionWatchClaim | undefined;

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

  /**
   * A begun attempt that never reached its press: nothing was placed, and the connector's approval is revoked. A
   * stop's own answer is what the job hears, now or in the later notice; a repeat is safe only once the filled card is
   * off the page.
   */
  const notPlaced = async (
    reason: string,
    evidence: Record<string, unknown>,
    stop?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const cleared = await clearActiveSecrets(true);
    // A press never made leaves the watch's one booking unspent, as a free press that never reached the page does.
    const claim = watchClaim;
    if (claim) await db.transaction(() => releaseRegionWatchCommit(db, context.job.id, claim));
    const outcome = stop
      ? { ...stop, repeat_safe: cleared && stop.repeat_safe === true }
      : { status: 'not_placed', reason, attempt_id: authority.attempt_id, repeat_safe: false };
    await authorityStore.resolve(authority.attempt_id, { placed: false, source: 'step', evidence, outcome });
    settled = true;
    return abortPreCommit(['committing'], reason, outcome);
  };

  /** A press that may have landed with no page proof either way: its outcome comes from the merchant's email. */
  const settleUnconfirmed = async (status?: 'merchant_reported_paid'): Promise<Record<string, unknown>> => {
    const unconfirmed = await authorityStore.unconfirm(authority.attempt_id, status);
    try {
      await authorityStore.settleRequestedCancellationForJob(context.job.id);
      await editOrWithdrawStatusCard(
        intent,
        status === 'merchant_reported_paid'
          ? `${approvedFacts.site} reports that your payment went through. I’m still checking the order. Don’t pay again.`
          : 'I couldn’t confirm the order. I’ll check for a receipt. Don’t pay again.',
        intentStore,
      );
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
  };

  /** The approved press, found again where a processor re-rendered it once it accepted the card. */
  const refreshed = async (press: ElementHandle): Promise<ElementHandle | undefined> => {
    if (await press.evaluate((node) => node.isConnected).catch(() => false)) return press;
    await press.dispose().catch(() => undefined);
    return locateConnectorControl(page, approvedFacts);
  };

  try {
    let press = await locateConnectorControl(page, approvedFacts);
    element = press;
    if (!press) return await abortPreCommit(['approved_ready'], 'checkout_left', lapsed());
    const rebound = await rebindConnectorSurface(page, press, approvedFacts);
    if (!rebound) return await abortPreCommit(['approved_ready'], 'checkout_left', lapsed());
    activeSurface = rebound;
    if (
      authority.expires_at <= new Date().toISOString() ||
      (intent.expires_at && intent.expires_at <= new Date().toISOString())
    )
      return await abortPreCommit(['approved_ready'], 'expired', { status: 'expired', repeat_safe: false });
    const issuing = await intentStore.claimIssuing(intent.id);
    if (!issuing) return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
    externalRequestId = issuing.external_request_id;

    if (externalRequestId === null) {
      const terms = declaredPaymentTerms(approvedFacts);
      if (!terms) {
        return await abortPreCommit(['issuing'], 'terms_unavailable', {
          status: 'card_needed',
          site: approvedFacts.site,
          repeat_safe: true,
        });
      }
      const req = buildAuthorizationRequest(issuing.id, issuing.idempotency_key, approvedFacts, activeSurface, terms);
      const created = await provider.createAuthorization(req);
      if (!created.ok) {
        logProviderFailure('Payment authorization create failed', issuing.id, provider.id, created);
        let orphanId = created.externalRequestId;
        let forceRevoking = orphanId !== undefined;
        if (!orphanId && !reachedNoRequest(created.cause)) {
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
          created.cause,
          {
            status: 'payment_declined',
            provider: provider.displayName,
            reason: created.cause,
            repeat_safe: false,
          },
          { externalRequestId: orphanId, forceRevoking },
        );
      }
      externalRequestId = created.externalRequestId;
      await intentStore.recordExternalRequestIdInIssuing(issuing.id, externalRequestId, created.expiresAt);
    }

    const assertIssuingActive = async (): Promise<void> => {
      const current = await intentStore.get(issuing.id);
      if (current?.state !== 'issuing' || current.cancel_requested === 1 || (await hasPaymentRejection(db, current)))
        throw new PurchaseAuthorityError('cancelled');
      const now = new Date().toISOString();
      if (authority.expires_at <= now || (current.expires_at && current.expires_at <= now))
        throw new PurchaseAuthorityError('expired');
    };
    const waitForCredential = async (step: VerificationStep, expiresAt?: string): Promise<Record<string, unknown>> => {
      const outcome = await waitForProviderStep(db, orchestratorQueue?.(), issuing, provider, step, expiresAt);
      if (!outcome) throw new PurchaseAuthorityError('cancelled');
      if (outcome.status === 'expired') throw new PurchaseAuthorityError('expired');
      return outcome;
    };
    const issued = await provider.issueCredential(externalRequestId, issuing.instrument_kind);
    await assertIssuingActive();
    if (!issued.ok) {
      if (
        issuing.approval_mode === 'external' &&
        (issued.cause === 'requires_action' ||
          (issued.cause === 'card_not_issued' && issued.retryable && issuing.instrument_kind === 'card'))
      ) {
        return await waitForCredential(
          issued.cause === 'requires_action' ? (issued.nextAction ?? 'verification_pending') : 'card_pending',
          issued.expiresAt,
        );
      }
      if (issued.cause === 'requires_action')
        return await abortPreCommit(['issuing'], 'not_approved', {
          status: 'payment_declined',
          provider: provider.displayName,
          reason: 'not_approved',
          repeat_safe: false,
        });
      logProviderFailure('Payment credential issue failed', issuing.id, provider.id, issued);
      return await abortPreCommit(['issuing'], issued.cause, {
        status: 'payment_declined',
        provider: provider.displayName,
        reason: issued.cause,
        repeat_safe: false,
      });
    }

    const guard = await ensureBrowserNavigationGuard(page);
    let credential = issued.credential;

    // LPT branch: inject token BEFORE store.begin() (so exchange failure never creates a purchase_attempt).
    if (credential.kind === 'steering_token' && activeSurface.kind === 'steering_token') {
      let exchanged = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          // Only a completed cleanup reaches this retry. A challenge can still arrive here.
          const retry = await provider.issueCredential(externalRequestId, 'steering_token');
          await assertIssuingActive();
          if (!retry.ok && retry.cause === 'requires_action' && issuing.approval_mode === 'external') {
            return await waitForCredential(retry.nextAction ?? 'verification_pending', retry.expiresAt);
          }
          if (!retry.ok && retry.cause !== 'requires_action')
            logProviderFailure('Payment credential issue failed', issuing.id, provider.id, retry);
          if (!retry.ok || retry.credential.kind !== 'steering_token') break;
          credential = retry.credential;
        }
        registeredSecrets = await registerPagePaymentSecrets(page, { lpt: credential.token });
        releaseHold = holdOnPaymentDestinations(guard, STRIPE_LPT_SITES, registeredSecrets);
        let cleared = false;
        try {
          // Guard setup and renderer lookups can each outlast the payment. The finally block
          // always clears registered secrets and releases the destination hold before revocation.
          await assertIssuingActive();
          const injectRes = await injectSteeringToken(page, activeSurface, credential.token, async () => {
            await context.assertActive();
            await assertIssuingActive();
          });
          if (injectRes.status === 'exchanged') {
            exchanged = true;
          }
        } finally {
          cleared = await clearActiveSecrets();
        }
        if (!cleared) return await abortPreCommit(['issuing'], 'lpt_cleanup_failed', lapsed());
        await assertIssuingActive();
        if (exchanged) break;
      }

      if (!exchanged) {
        const moved = await intentStore.abortToRevokingOrAborted(issuing.id, ['issuing'], 'lpt_exchange_failed');
        await authorityStore.settleRequestedCancellationForJob(context.job.id);
        let revoked = true;
        if (moved?.state === 'revoking') {
          revoked = await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
        }
        if (revoked) {
          // The site's own card form takes a one-time card instead, under a new approval.
          const fallbackSurface = await inspectPaymentSurface(page, press, {
            checkoutSite: approvedFacts.site,
            allowSteeringToken: false,
          });
          if (fallbackSurface?.kind === 'card_form' && approvedFacts.generic) {
            const recurring = approvedFacts.generic.paymentEntry?.recurring;
            const fallbackFacts: PurchaseFacts = {
              ...approvedFacts,
              generic: {
                ...approvedFacts.generic,
                paymentEntry: { kind: 'card_form', providerId: provider.id, ...(recurring ? { recurring } : {}) },
              },
            };
            return await startReplacementSafely(fallbackFacts, fallbackSurface, {
              changeText: `Instant checkout didn’t work. I cancelled the first request. This one uses a card from ${provider.displayName}.`,
              picture: await connectorCheckoutPicture(context, press),
            });
          }
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-lpt-failed-${issuing.id}`,
        );
        return { status: 'lpt_exchange_failed', repeat_safe: false };
      }
    }

    // Keep the live Cancel button through token exchange and any retry that may need verification.
    // The commit transaction rechecks cancellation and expiry after the card edit.
    if (issuing.approval_mode === 'external' && issuing.status_card_approval_id) {
      await editOrWithdrawStatusCard(issuing, `Approved in ${provider.displayName}. I’m checking out…`);
    }
    const [beforeConfirmations, beforePayment] = await Promise.all([
      helpers.readConfirmationBaseline(page, approvedFacts),
      merchantPaymentProgress(page, approvedFacts),
    ]);

    let claimed: RegionWatchClaim | undefined;
    await authorityStore.begin(context, authority.id, approvedFacts, async (txDb) => {
      if (
        (await hasPaymentRejection(txDb, issuing)) ||
        !(await new PaymentIntentStore(txDb).markCommittingInTx(issuing.id))
      )
        throw new PurchaseAuthorityError('cancelled');
      // A paid purchase in a region watch's job on its site claims the watch's one booking, spent once its press may
      // have landed. A declared charge names no slot to hold against the watch's bounds, so none narrows the claim.
      claimed = await claimRegionWatchCommit(txDb, {
        jobId: context.job.id,
        site: approvedFacts.site,
        attemptId: authority.attempt_id,
        requestId: context.request.id,
        at: new Date().toISOString(),
      });
    });
    watchClaim = claimed;
    beginCommitted = true;

    const allowedPressSites = new Set<string>([approvedFacts.site]);
    if (credential.kind === 'card') {
      if (activeSurface.kind !== 'card_form') return await notPlaced('fill_failed', { reason: 'surface_changed' });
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
        if (fillResult === 'focus_hijacked') await context.runtime.closeJob(context.job.id);
        return await notPlaced(fillResult === 'focus_hijacked' ? 'focus_hijacked' : 'fill_failed', {
          reason: fillResult,
        });
      }
    } else {
      for (const site of STRIPE_LPT_SITES) allowedPressSites.add(site);
    }

    // The consent pass once the card is in, repeated until a pass over the enabled press changes nothing: entering a
    // card can reveal choices of its own, a checkout can keep its press disabled until its terms are agreed, and a
    // processor keeps it disabled until it accepts the card form, revealing wording of its own as it enables it. A
    // press that never settles placed nothing.
    const settleBy = Date.now() + Math.min(PRESS_ENABLE_TIMEOUT_MS, context.remaining());
    for (;;) {
      press = await refreshed(press);
      element = press;
      if (!press) return await notPlaced('fill_failed', { reason: 'checkout_left' });
      const enabledBefore = await press.isEnabled().catch(() => false);
      const consent = await connectorConsent(context, page, press);
      if (consent.status === 'consent_required')
        return await notPlaced(
          'consent_required',
          { reason: 'consent_required' },
          {
            status: 'stopped',
            reason: 'consent_required',
            consent: consentStopsForAgent(consent.stops),
            attempt_id: authority.attempt_id,
            repeat_safe: true,
          },
        );
      if (consent.status !== 'ready') return await notPlaced('consent_unsettled', { reason: 'consent_unsettled' });
      const consented = press;
      press = await refreshed(press);
      element = press;
      if (!press) return await notPlaced('fill_failed', { reason: 'checkout_left' });
      const enabled = await press.isEnabled().catch(() => false);
      // Only a pass that read this very press already enabled, and changed nothing, settles it. A press the page
      // replaced, or enabled during or after the pass, may carry wording no pass has read: the next pass reads it.
      const replaced = press !== consented;
      if (!replaced && enabledBefore && enabled && !consent.changed) break;
      const unsettled = (): Promise<Record<string, unknown>> =>
        consent.changed || replaced || enabled
          ? notPlaced('consent_unsettled', { reason: 'consent_unsettled' })
          : notPlaced('fill_failed', { reason: 'press_disabled' });
      if (Date.now() >= settleBy) return await unsettled();
      if (replaced || enabled) continue;
      try {
        await press.waitForElementState('enabled', { timeout: Math.max(1, settleBy - Date.now()) });
      } catch (error) {
        const detached = !(await press.evaluate((node) => node.isConnected).catch(() => false));
        if (!(error instanceof errors.TimeoutError) && !detached) throw error;
        if (Date.now() >= settleBy) return await unsettled();
      }
    }

    const approvedControl = press;
    await activateControl(
      page,
      approvedControl,
      async () => {
        // An operation that has ended presses nothing: its deadline or abort refuses the press before it is made.
        await context.assertActive();
        const arrived = genericCheckoutSignature
          .waitForResult(page, Math.max(1, Math.min(10_000, context.remaining())))
          .catch(() => undefined);
        pressAttempted = true;
        await approvedControl.click({ timeout: Math.max(1, Math.min(5_000, context.remaining())) });
        await arrived;
      },
      {
        commitAlreadyStarted: true,
        verifyBeforePress: () => {
          if (checkoutMerchant(page) !== approvedFacts.site) throw new BrowserActivationError('purchase_control');
          return Promise.resolve();
        },
        checkout: {
          origin: approvedFacts.origin,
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

    const result = await waitForPaymentResult(
      context,
      page,
      approvedFacts,
      // Reviewed merchants verify placement independently, without a generic reference baseline.
      approvedFacts.generic && !beforeConfirmations ? { kind: 'unreadable' } : beforePayment,
      (confirmations) =>
        helpers.verifyPlaced(page, authority, authorityStore, approvedFacts, beforeConfirmations, confirmations),
    );
    if (result.kind === 'placed') {
      const { placed } = result;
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
          if (committed) await editOrWithdrawStatusCard(committed, 'Order confirmed.');
          await notifyPurchaseOutcome(authority.id, authorityStore);
          await context.wakeWaiters(
            await new SiteLeaseStore(db).release(context.job.id, approvedFacts.site),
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

    if (result.kind === 'declined') {
      const declineOutcome = {
        status: 'not_placed',
        reason: 'declined',
        attempt_id: authority.attempt_id,
        repeat_safe: false,
      };
      await authorityStore.resolve(authority.attempt_id, {
        placed: false,
        source: 'step',
        evidence: { source: page.url(), declined: result.wording },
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

    settled = true;
    return await settleUnconfirmed(result.kind === 'merchant_reported_paid' ? result.kind : undefined);
  } catch (error) {
    await clearActiveSecrets(true);

    if (!settled && beginCommitted && pressAttempted) {
      settled = true;
      return await settleUnconfirmed();
    }
    if (!settled && beginCommitted && !pressAttempted) {
      return await notPlaced('pre_press_error', {
        reason: error instanceof BrowserActivationError ? error.reason : 'pre_press_error',
      });
    }
    if (!beginCommitted && externalRequestId && error instanceof PurchaseAuthorityError) {
      if (error.reason === 'expired')
        return await abortPreCommit(['issuing', 'approved_ready'], 'expired', {
          status: 'expired',
          repeat_safe: false,
        });
      if (error.reason === 'cancelled')
        return await abortPreCommit(['issuing', 'approved_ready'], 'cancelled', {
          status: 'withdrawn',
          reason: 'cancelled',
          repeat_safe: false,
        });
    }
    if (!settled) {
      let orphanId = externalRequestId ?? undefined;
      let forceRevoking = orphanId !== undefined;
      if (!orphanId) {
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
    if (error instanceof BrowserActivationError || error instanceof PurchaseAuthorityError) return lapsed();
    throw error;
  } finally {
    if (registeredSecrets.length === 0) {
      releaseHold?.();
      releaseHold = undefined;
    }
    await element?.dispose().catch(() => undefined);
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
    await editOrWithdrawStatusCard(reconciled, 'Order confirmed.');
  }
}

type VerificationOutcome = { readonly provider: string; readonly site: string } & (
  | { readonly status: 'requires_action'; readonly repeat_safe: false }
  | {
      readonly status: 'requires_action_restart';
      readonly resolution: PaymentNextAction['resolution'];
      readonly repeat_safe: true;
    }
);

/** A resumable step releases the queue worker but keeps this checkout and authorization. */
async function waitForProviderStep(
  db: DbDriver,
  queue: BrowserQueue | undefined,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  step: VerificationStep,
  providerExpiry?: string,
): Promise<VerificationOutcome | { status: 'expired'; repeat_safe: false } | undefined> {
  const store = new PaymentIntentStore(db);
  const transition = await store.applyVerificationStep(intent, {
    providerExpiry,
    action: typeof step === 'object' ? step : undefined,
  });
  if (!transition) return undefined;
  if (transition.kind === 'expired') return { status: 'expired', repeat_safe: false };
  if (transition.kind === 'restart') {
    const { intent: moved, action } = transition;
    const instructions = renderNonResumableNextActionMessage(provider, action);
    const card = await detachIntentStatusCard(moved);
    const resolution = 'This request is closed. Once you’re ready, ask me to start a new payment.';
    if (!card || !(await finishApprovalWithdrawal(card, resolution, 'withdrawn', instructions))) {
      // Missing or deleted cards cannot carry the link. Keep it in the principal's DM.
      await sendPrincipalNotice(
        [`${moved.site} · ${provider.displayName}`, instructions, resolution].join('\n'),
        'payment-verification-restart',
      );
    }
    await store.clearStatusCard(moved.id);
    if (moved.state === 'revoking') {
      await revokeIntentInProvider(db, moved, { queue, skipStatusCardUpdate: true });
    } else {
      const released = await new SiteLeaseStore(db).releaseUnheldPurchases(moved.job_id);
      await queue?.wakeWaiters(released, `payment-requires-action-restart-${moved.id}`);
    }
    return {
      status: 'requires_action_restart',
      provider: provider.displayName,
      site: moved.site,
      resolution: action.resolution,
      repeat_safe: true,
    };
  }
  const waiting = transition.intent;
  await refreshVerificationCard(db, waiting, provider, step);
  return { status: 'requires_action', provider: provider.displayName, site: waiting.site, repeat_safe: false };
}

async function refreshVerificationCard(
  db: DbDriver,
  waiting: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  step: VerificationStep,
): Promise<void> {
  if (!waiting.expires_at || waiting.expires_at <= new Date().toISOString()) return;
  const card = waiting.status_card_approval_id ? await getPendingApproval(waiting.status_card_approval_id) : undefined;
  // A later card-pending response must not displace a verification link the principal still needs.
  const nextAction =
    typeof step === 'object' || !waiting.next_action_json
      ? step
      : (JSON.parse(waiting.next_action_json) as VerificationStep);
  if (
    card?.status === 'pending' &&
    card.expires_at === waiting.expires_at &&
    JSON.stringify(nextAction) === waiting.next_action_json
  )
    return;
  const job = await new BrowserStore(db).getJob(waiting.job_id);
  const facts = JSON.parse(waiting.facts_json) as PurchaseFacts;
  const terms = declaredPaymentTerms(facts);
  if (job && terms)
    await postExternalStatusCard(job.browser_session_id, waiting, provider, facts, terms, { nextAction }, db);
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
       JOIN gws_ea_browser_payment_intents i ON i.id = a.payment_intent_id
       WHERE pc.queued_request_id IS NULL
         AND a.state = 'live'
         AND i.state = 'approved_ready'`,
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
  const pollableIds = new Set(pollable.map((intent) => intent.id));
  for (const intentId of failingPolls.keys()) {
    if (!pollableIds.has(intentId)) failingPolls.delete(intentId);
  }
  for (const intent of pollable) {
    if (pollerStopped) break;
    if (!intent.external_request_id) continue;
    if (intent.expires_at && intent.expires_at <= new Date().toISOString()) continue;
    const provider = getBrowserPaymentProvider(intent.provider_id);
    if (!provider) continue;
    try {
      const polled = await provider.pollAuthorization(intent.external_request_id);
      if (pollerStopped) break;
      if (!polled.ok) {
        if (polled.cause === 'not_found') {
          const aborted = await intentStore.markTerminalFromProvider(intent.id, 'provider_not_found');
          if (aborted) {
            await editOrWithdrawStatusCard(aborted, 'Payment request is no longer active.');
            await queue.wakeWaiters(
              await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id),
              `payment-not-found-${aborted.id}`,
            );
            await notifyBrowserPaymentResult(db, aborted, {
              status: 'payment_declined',
              provider: provider.displayName,
              reason: 'not_found',
            });
          }
        } else if (failingPolls.get(intent.id) !== polled.cause) {
          failingPolls.set(intent.id, polled.cause);
          logProviderFailure('External payment intent poll failed', intent.id, provider.id, polled);
        }
        continue;
      }
      failingPolls.delete(intent.id);

      if (polled.status === 'approved' || (polled.status === 'pending' && intent.state !== 'requires_action')) {
        await intentStore.shortenExpiry(intent, polled.expiresAt);
      }
      if (polled.status === 'approved') {
        if (pollerStopped) break;
        // Approval may precede issuance. Keep Cancel available until the credential arrives.
        await promoteExternalIntentToCommit(db, queue, intent, enqueueCommit);
        continue;
      }

      if (polled.status === 'requires_action' || (polled.status === 'pending' && intent.state === 'requires_action')) {
        const outcome = await waitForProviderStep(
          db,
          queue,
          intent,
          provider,
          polled.nextAction ?? 'verification_pending',
          polled.expiresAt,
        );
        if (outcome?.status === 'requires_action_restart') {
          // Notices are read as JSON. A direct tool result with a message would hide the other fields.
          await notifyBrowserPaymentResult(db, intent, {
            status: outcome.status,
            provider: outcome.provider,
            site: outcome.site,
            resolution: outcome.resolution,
            message: `${outcome.provider} requires the principal to complete a verification step in the payment app before purchase can be retried.`,
            repeat_safe: outcome.repeat_safe,
          });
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
            provider: provider.displayName,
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
  // Expire on the polling cadence too, including when a slow provider returned after the cutoff.
  if (!pollerStopped) await expireWaitingPayments(queue, intentStore);
}

async function expireWaitingPayments(queue: BrowserQueue, intentStore: PaymentIntentStore): Promise<void> {
  const db = queue.store.db;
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
}

export async function sweepBrowserPaymentIntents(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);
  await expireWaitingPayments(queue, intentStore);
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
              'I lost access to the payment app before I could confirm cancellation. Open the app and cancel any pending request.',
            );
            const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(row.job_id);
            if (queue && waiting.length) {
              await queue.wakeWaiters(waiting, `payment-disconnected-${row.id}`);
            }
          }
        } else if (row.state === 'aborted') {
          await editOrWithdrawStatusCard(row, 'Payment cancelled. The payment app was disconnected.');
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
  const intentId = paymentStatusIntentId(event.approval.payload);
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
