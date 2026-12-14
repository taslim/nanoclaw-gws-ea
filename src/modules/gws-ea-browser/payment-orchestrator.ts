import { randomUUID } from 'node:crypto';
import { errors, type ElementHandle, type Frame, type Page } from 'playwright-core';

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
import { detachApproval, finishApprovalWithdrawal } from '../approvals/lifecycle.js';
import { registerApprovalHandler, requestApproval, type RequestPicture } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { quoted } from '../approvals/request-text.js';
import { sendPrincipalNotice } from '../gws-ea-notices/index.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator, parseErrandMandate, type BrowserErrandRow } from './errands.js';
import {
  captureElementSnapshot,
  verifyBrowserActionAlignment,
  type BrowserJudgeVerdict,
  type JudgeEvaluateFn,
  type PinnedHandleSnapshot,
} from './judge.js';
import { SiteLeaseStore } from './leases.js';
import { ensureLeanNavigationGuard, registrableSite } from './navigation-guard.js';
import { writeBrowserNotice } from './notices.js';
import { pageMayShowSecret, registerPagePaymentSecrets } from './page-privacy.js';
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
  type PaymentRecurringTerms,
} from './payment-provider.js';
import { readPaymentBaseline, waitForPaymentResult, type PaymentConfirmationEvidence } from './payment-result.js';
import {
  assertPaymentDiagnosticsSafe,
  cleanErrandPaymentDomOnPage,
  fillNativePaymentGroup,
  injectSteeringToken,
  inspectPaymentSurface,
  settleFilledPaymentSecrets,
  type BoundPaymentSurface,
  type PreExistingCvcNode,
} from './payment-submit.js';
import {
  checkPaymentVerdictAlignment,
  checkSpendMandateAllowance,
  ERRAND_PAYMENT_ORIGIN_LINE,
  formatMoney,
  parseStoredPaymentFacts,
  PAYMENT_CARD_LIFE_MS,
  recurringCadence,
  resolvedPaymentTerms,
  type PaymentBounds,
  type PaymentFacts,
  type ResolvedPaymentAuthorizationTerms,
} from './payment-types.js';
import type { BrowserQueue } from './queue.js';
import { holdOnPaymentDestinations } from './submission-hold.js';
import { settleAfterAction } from './vendor/settling.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';

export const BROWSER_PAYMENT_STATUS_ACTION = 'browser_payment_status';
export const PAYMENT_APPROVAL_TTL_MS = 30 * 60_000;
export const MAX_PAYMENT_CHANGED_INTENTS = 3;

const PAYMENT_POLL_INTERVAL_MS = 3_000;
/** How long a filled card form gets to enable its submit control while processor validation finishes. */
const PRESS_ENABLE_TIMEOUT_MS = 10_000;
const PAYMENT_CARD_TEXT_LIMIT = 300;
const PROVIDER_STEP_RESERVE = PAYMENT_CARD_TEXT_LIMIT + 512 + 160;
const PAYMENT_CARD_LIMIT = MAX_CARD_QUESTION_LENGTH - ERRAND_PAYMENT_ORIGIN_LINE.length - 2;
const STRIPE_LPT_SITES: ReadonlySet<string> = new Set(['stripe.com', 'stripe.network']);

let orchestratorQueue: (() => BrowserQueue) | undefined;
let pollerTimer: NodeJS.Timeout | undefined;
let polling = false;
let pollerStopped = false;
let activePollPromise: Promise<void> | undefined;
let disconnectUnsubscribe: (() => void) | undefined;

/** Validates an HTTPS URL (no userinfo, whitespace, or control chars; rejects IP literals & private hosts). */
export function validateActionHttpsUrl(
  raw: string | null | undefined,
): { readonly url: string; readonly host: string } | undefined {
  return validatePublicHttpsUrl(raw);
}

/**
 * Synthesizes a ≥100-char payment authorization context string from declared checkout facts.
 */
export function synthesizePaymentContext(facts: PaymentFacts, terms: ResolvedPaymentAuthorizationTerms): string {
  const money = formatMoney(terms.amountMinor, terms.currency);
  const itemSummary = facts.items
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
  const cancelNote = facts.cancellationTerms
    ? ` Cancellation terms: ${facts.cancellationTerms
        .replace(/[\r\n\t]+/gu, ' ')
        .trim()
        .slice(0, 140)}.`
    : '';
  const platform = facts.platform ? ` through ${facts.platform}` : '';
  const base =
    `Assistant browser checkout on ${facts.site}${platform} (${facts.merchant}) for ${money} (${terms.currency.toUpperCase()}). ` +
    `Items: ${itemSummary || 'checkout order'}.${recurringNote}${cancelNote}`;
  return base.length >= 100
    ? base
    : `${base} The assistant read this amount from the checkout; the payment credential is capped at it.`;
}

export function buildAuthorizationRequest(
  intentId: string,
  idempotencyKey: string,
  facts: PaymentFacts,
  surface: BoundPaymentSurface,
  terms: ResolvedPaymentAuthorizationTerms,
): PaymentAuthorizationRequest {
  const lineItems =
    facts.items.length > 0
      ? facts.items.slice(0, 20).map((name) => ({ name: name.slice(0, 120), quantity: 1 }))
      : [{ name: `Checkout on ${facts.site}`, quantity: 1 }];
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
    totals: [{ type: 'total', displayText: 'Total', amountMinor: terms.amountMinor }],
    ...(terms.recurring ? { recurring: terms.recurring } : {}),
  };
}

function siteCard(
  site: string,
  title: string,
  shortTitle: string,
  question: string,
): { title: string; question: string } {
  const safeSite = site.replace(/[\r\n]+/gu, ' ').trim();
  const body = question.trim();
  if (title.length <= 72) {
    return {
      title,
      question: body || `Payment on ${safeSite}.`,
    };
  }
  return {
    title: shortTitle,
    question: body ? `${safeSite}\n${body}` : `Payment on ${safeSite}.`,
  };
}

function paymentCard(site: string, terms: ResolvedPaymentAuthorizationTerms, question: string) {
  const amount = `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency.toUpperCase()}`;
  return siteCard(site, `${site} · ${amount}`, `Payment · ${amount}`, question);
}

function paymentSummary(
  facts: PaymentFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  _clock: PrincipalClock,
  changeText?: string,
): string {
  const lines: string[] = [];
  if (changeText) lines.push(changeText);
  const shown = facts.items.slice(0, 5);
  lines.push(...shown.map((item) => quoted(item, PAYMENT_CARD_TEXT_LIMIT)));
  if (facts.items.length > shown.length) {
    lines.push(`Plus ${facts.items.length - shown.length} more (${facts.items.length} items in all).`);
  }
  const via = facts.platform ? ` through ${facts.platform}` : '';
  lines.push(
    terms.recurring
      ? `Repeats ${recurringCadence(terms.recurring)}${via}. Each payment is capped at the checkout total.`
      : `One-time payment${via}. The checkout total is the limit.`,
  );
  if (facts.cancellationTerms) {
    lines.push(`Cancellation terms: ${quoted(facts.cancellationTerms, MAX_CARD_QUESTION_LENGTH)}`);
  }
  return lines.join('\n');
}

type VerificationStep = PaymentNextAction | 'card_pending' | 'verification_pending';

export function renderExternalStatusCard(input: {
  readonly providerName: string;
  readonly facts: PaymentFacts;
  readonly terms: ResolvedPaymentAuthorizationTerms;
  readonly approvalUrl?: string;
  readonly nextAction?: VerificationStep;
  readonly expiresAt?: string | null;
  readonly changeText?: string;
  readonly clock?: PrincipalClock;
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

async function resolveErrandSessionId(db: DbDriver, jobId: string): Promise<string | undefined> {
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await db.get<{ browser_session_id: string | null }>(
      'SELECT browser_session_id FROM gws_ea_browser_errands WHERE id = ?',
      jobId,
    );
    if (errand?.browser_session_id) return errand.browser_session_id;
  }
  const job = await new BrowserStore(db).getJob(jobId);
  return job?.browser_session_id;
}

async function postExternalStatusCard(
  sessionId: string,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  facts: PaymentFacts,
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
    originLine: ERRAND_PAYMENT_ORIGIN_LINE,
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

export async function notifyBrowserPaymentResult(
  db: DbDriver,
  intent: Pick<PaymentIntentRow, 'id' | 'job_id'>,
  data: Record<string, unknown>,
  options: { readonly sessionId?: string; readonly eventId?: string } = {},
): Promise<void> {
  const resolvedSessionId = options.sessionId ?? (await resolveErrandSessionId(db, intent.job_id));
  const session = resolvedSessionId ? await getSession(resolvedSessionId) : undefined;
  if (!session) return;
  const sanitized = { ...data };
  delete sanitized.approval_url;
  delete sanitized.action_url;
  delete sanitized.next_action_json;
  try {
    await writeBrowserNotice(
      session,
      options.eventId ?? `browser-payment-${intent.id}-${String(data.status ?? 'settled')}`,
      JSON.stringify({
        type: 'browser_purchase_outcome',
        job: intent.job_id,
        intent_id: intent.id,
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

async function hasPaymentRejection(db: DbDriver, intent: PaymentIntentRow): Promise<boolean> {
  if (intent.approval_mode !== 'external') return false;
  const row = await db.get<{ found: number }>(
    `SELECT 1 AS found
     FROM pending_approvals
     WHERE action = ?
       AND status = 'rejected'
       AND ((? IS NOT NULL AND approval_id = ?) OR json_extract(payload, '$.intentId') = ?)
     LIMIT 1`,
    BROWSER_PAYMENT_STATUS_ACTION,
    intent.status_card_approval_id,
    intent.status_card_approval_id,
    intent.id,
  );
  return row !== undefined;
}

async function promoteExternalIntentToCommit(
  db: DbDriver,
  queue: BrowserQueue | undefined,
  intent: PaymentIntentRow,
  enqueueCommit: (queue: BrowserQueue, intentId: string) => Promise<void>,
): Promise<string | undefined> {
  const intentStore = new PaymentIntentStore(db);
  const promotedId = await db.transaction(async () => {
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
      const promoted = await intentStore.promoteApproved(fresh.id, { authorityId: fresh.id });
      if (!promoted) return undefined;
    } else if (!fresh.authority_id) {
      await intentStore.bindAuthority(fresh.id, fresh.id);
    }
    return fresh.id;
  });

  if (promotedId && queue) {
    await enqueueCommit(queue, promotedId);
  }
  return promotedId;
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

const reachedNoRequest = (cause: PaymentProviderCause): boolean =>
  cause === 'unavailable' || cause === 'auth_refused' || cause === 'invalid_request';

const ALREADY_SETTLED_RE = /already\s+(?:used|completed|settled|issued|captured|consumed|charged|finalized)/iu;

const failingPolls = new Map<string, PaymentProviderCause>();

export interface RemoteCancelReconciliationResult {
  readonly cancelled: boolean;
  readonly alreadySubmitted: boolean;
  readonly reason?: string;
}

async function finalizeAbortedRevocation(
  db: DbDriver,
  aborted: PaymentIntentRow | undefined,
  options: {
    readonly queue?: BrowserQueue;
    readonly skipStatusCardUpdate?: boolean;
    readonly skipLeaseRelease?: boolean;
  },
): Promise<void> {
  if (!aborted) return;
  if (!options.skipStatusCardUpdate) await editOrWithdrawStatusCard(aborted, 'Payment cancelled.');
  if (!options.skipLeaseRelease) {
    const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(aborted.job_id);
    if (options.queue && waiting.length) {
      await options.queue.wakeWaiters(waiting, `payment-revoked-${aborted.id}`);
    }
  }
}

/**
 * Reconciles remote Link cancellation + orphan lookup for a pre-press or revoking intent.
 * Used by `principal_claiming` ("Cancel Link payment & take control"), mandate narrowing,
 * and cancellation sweeps so manual takeover never silently overlaps a live or already-settled authorization.
 */
export async function reconcileRemotePaymentCancellation(
  db: DbDriver,
  intent: PaymentIntentRow,
  _errandId?: string,
  options: {
    readonly reason?: 'disconnect' | 'normal';
    readonly queue?: BrowserQueue;
    readonly skipStatusCardUpdate?: boolean;
    readonly skipLeaseRelease?: boolean;
  } = {},
): Promise<RemoteCancelReconciliationResult> {
  const intentStore = new PaymentIntentStore(db);
  const current = (await intentStore.get(intent.id)) ?? intent;
  if (current.state === 'committing' || current.state === 'unconfirmed' || current.state === 'committed') {
    return { cancelled: false, alreadySubmitted: true, reason: 'payment_already_submitted' };
  }
  if (current.state === 'aborted') {
    return { cancelled: true, alreadySubmitted: false };
  }

  let working = current;
  if (working.state !== 'revoking') {
    const moved = await intentStore.abortToRevokingOrAborted(
      working.id,
      [working.state],
      options.reason === 'disconnect' ? 'provider_disconnected' : 'principal_takeover_or_narrowed',
      {
        forceRevoking:
          working.external_request_id !== null || working.state === 'creating' || working.state === 'issuing',
      },
    );
    if (!moved) {
      const refreshed = await intentStore.get(working.id);
      if (
        refreshed &&
        (refreshed.state === 'committing' || refreshed.state === 'unconfirmed' || refreshed.state === 'committed')
      ) {
        return { cancelled: false, alreadySubmitted: true, reason: 'payment_already_submitted' };
      }
      if (refreshed?.state === 'aborted') return { cancelled: true, alreadySubmitted: false };
      return { cancelled: false, alreadySubmitted: false, reason: 'state_changed' };
    }
    if (moved.state === 'aborted') {
      await finalizeAbortedRevocation(db, moved, options);
      return { cancelled: true, alreadySubmitted: false };
    }
    working = moved;
  }

  const provider = getBrowserPaymentProvider(working.provider_id);
  let externalRequestId = working.external_request_id;

  if (!externalRequestId) {
    if (!provider) return { cancelled: false, alreadySubmitted: false, reason: 'provider_unavailable' };
    if (provider.findOrphanAuthorization) {
      const lookup = await resolveOrphanLookup(provider, working.id);
      if (lookup.status === 'inconclusive') {
        log.warn('Payment orphan lookup inconclusive during revocation; sweeper will retry', {
          provider: working.provider_id,
          intentId: working.id,
          reason: lookup.reason,
        });
        return { cancelled: false, alreadySubmitted: false, reason: lookup.reason };
      }
      if (lookup.status === 'found') {
        externalRequestId = lookup.externalRequestId;
        await intentStore.recordExternalRequestIdInRevoking(working.id, externalRequestId);
      }
    }
    if (!externalRequestId) {
      const aborted = await intentStore.completeRevocation(working.id);
      await finalizeAbortedRevocation(db, aborted, options);
      return { cancelled: true, alreadySubmitted: false };
    }
  }

  if (!provider) return { cancelled: false, alreadySubmitted: false, reason: 'provider_unavailable' };
  const result = await provider.cancelAuthorization(externalRequestId, {
    reason: options.reason ?? 'normal',
  });
  if (!result.ok) {
    logProviderFailure('Payment authorization revocation failed', working.id, working.provider_id, result);
    if (result.detail && ALREADY_SETTLED_RE.test(result.detail)) {
      await intentStore.markUnconfirmed(working.id);
      return { cancelled: false, alreadySubmitted: true, reason: 'orphan_already_settled' };
    }
    // Check whether the remote authorization was already consumed/settled rather than merely experiencing a transient error.
    if (result.cause === 'invalid_request' || !result.retryable) {
      const polled = await provider.pollAuthorization(externalRequestId).catch(() => undefined);
      if (
        polled?.ok &&
        (polled.status === 'cancelled' || polled.status === 'declined' || polled.status === 'expired')
      ) {
        const aborted = await intentStore.completeRevocation(working.id);
        await finalizeAbortedRevocation(db, aborted, options);
        return { cancelled: true, alreadySubmitted: false };
      }
      if (polled?.ok && polled.status === 'approved') {
        await intentStore.markUnconfirmed(working.id);
        return { cancelled: false, alreadySubmitted: true, reason: 'orphan_already_approved_or_issued' };
      }
    }
    return { cancelled: false, alreadySubmitted: false, reason: result.cause };
  }

  if (result.status === 'already_terminal') {
    const polled = await provider.pollAuthorization(externalRequestId).catch(() => undefined);
    const safelyCancelled =
      polled?.ok === true &&
      (polled.status === 'cancelled' || polled.status === 'declined' || polled.status === 'expired');
    if (!safelyCancelled) {
      await intentStore.markUnconfirmed(working.id);
      return { cancelled: false, alreadySubmitted: true, reason: 'already_terminal_possibly_settled' };
    }
  }

  const aborted = await intentStore.completeRevocation(working.id);
  await finalizeAbortedRevocation(db, aborted, options);
  return { cancelled: true, alreadySubmitted: false };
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
  if (intent.state !== 'revoking') return false;
  const reconciled = await reconcileRemotePaymentCancellation(db, intent, intent.job_id, options);
  return reconciled.cancelled;
}

/** Cleans any live payment/token DOM fields on an errand's open tab before principal takeover or after narrowing. */
export async function cleanErrandPaymentDom(
  errandId: string,
  runtime?: Pick<BrowserExecutionContext['runtime'], 'existingPageForJob' | 'closeJob'>,
): Promise<boolean> {
  const activeRuntime = runtime ?? orchestratorQueue?.()?.runtime;
  const page = activeRuntime?.existingPageForJob?.(errandId);
  if (!page || page.isClosed()) return true;
  return cleanErrandPaymentDomOnPage(page, () => activeRuntime?.closeJob?.(errandId) ?? Promise.resolve());
}

export interface StartPaymentIntentOptions {
  readonly changeText?: string;
  readonly picture?: RequestPicture | null;
}

export interface StartPaymentIntentHooks {
  readonly requestHostCardApproval: (
    context: BrowserExecutionContext,
    facts: PaymentFacts,
    bounds: PaymentBounds,
    paymentIntentId: string,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
  readonly executeAuthorizedPurchase: (
    context: BrowserExecutionContext,
    intentId: string,
  ) => Promise<Record<string, unknown>>;
  readonly enqueueCommit: (queue: BrowserQueue, intentId: string) => Promise<void>;
}

/**
 * Starts a payment intent for verified declared checkout facts and posts a status/approval card.
 * Never returns `approval_url`, `action_url`, or `next_action_json` to the `browser` container.
 */
export async function startPaymentIntent(
  context: BrowserExecutionContext,
  facts: PaymentFacts,
  bounds: PaymentBounds,
  surface: BoundPaymentSurface,
  hooks: StartPaymentIntentHooks,
  options: StartPaymentIntentOptions = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  if (await intentStore.hasUnconfirmedOnSite(facts.site)) {
    return { status: 'waiting_on_earlier', site: facts.site, repeat_safe: true };
  }

  const resolved = await resolveActivePaymentProvider();
  if (resolved.status !== 'available') {
    return { status: 'card_needed', site: facts.site, repeat_safe: true };
  }
  const provider = resolved.provider;
  const terms = resolvedPaymentTerms(facts);
  if (!terms) {
    return { status: 'card_needed', site: facts.site, repeat_safe: true };
  }

  if (provider.approvalMode === 'external') {
    const preview = paymentCard(
      facts.site,
      terms,
      paymentSummary(facts, terms, await loadPrincipalClock(), options.changeText),
    );
    if (cardQuestionTooLong(preview.title, preview.question, PAYMENT_CARD_LIMIT - PROVIDER_STEP_RESERVE)) {
      return {
        status: 'facts_incomplete',
        missing: ['Checkout terms are too long to show in full.'],
        repeat_safe: false,
      };
    }
  }

  const identityContext = (await db.hasTable('gws_ea_browser_errands'))
    ? (await new ErrandControlCoordinator(db).getErrand(context.job.id))?.identity_context
    : undefined;
  const leaseProfile = identityContext === 'assistant' ? 'assistant' : 'principal';
  await new SiteLeaseStore(db).holdForPurchase(context.job.id, facts.site, leaseProfile);

  const intentId = `payintent-${randomUUID()}`;
  const ttlMs = provider.approvalMode === 'host_card' ? PAYMENT_CARD_LIFE_MS : PAYMENT_APPROVAL_TTL_MS;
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
        if (moved?.state === 'revoking' && !lookupInconclusive) {
          await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-create-failed-${claimed.intent.id}`,
        );
      } else {
        await intentStore.finishCreate(claimed.intent.id, { outcome: 'failed', reason: created.cause });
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
      const promotedId = await promoteExternalIntentToCommit(db, undefined, intent, hooks.enqueueCommit);
      if (!promotedId) {
        const revoking = await intentStore.abortToRevokingOrAborted(
          intent.id,
          ['approved_ready'],
          'authority_create_failed',
        );
        if (revoking) await revokeIntentInProvider(db, revoking, { queue: orchestratorQueue?.() });
        return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
      }
      return hooks.executeAuthorizedPurchase(context, promotedId);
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

export interface PostApprovalVerifyResult {
  readonly ok: true;
  readonly press: ElementHandle;
  readonly surface: BoundPaymentSurface;
  readonly digest: PinnedHandleSnapshot;
}

export interface PostApprovalVerifyFailure {
  readonly ok: false;
  readonly reason: string;
  readonly status: 'checkout_lapsed' | 'checkout_changed' | 'withdrawn' | 'stopped';
  readonly detail?: string;
}

export async function locatePaymentSubmitControl(
  page: Page,
  facts: PaymentFacts,
): Promise<{ readonly element: ElementHandle; readonly frame: Frame } | undefined> {
  if (facts.targetRef) {
    try {
      const handle = await page.getByRef(facts.targetRef.ref).elementHandle({ timeout: 500 });
      if (handle) {
        const frame = await handle.ownerFrame();
        if (frame && !frame.isDetached()) return { element: handle, frame };
        await handle.dispose().catch(() => undefined);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- ref may have rotated across re-render; fall back to role/name lookup
    } catch {
      // fall through
    }
  }
  const label = facts.controlLabel.trim();
  if (!label) return undefined;
  const expectedOrigin = URL.canParse(facts.origin) ? new URL(facts.origin).origin : undefined;
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const frameUrl = frame.url();
    const frameSite = registrableSite(frameUrl);
    const frameOrigin = URL.canParse(frameUrl) ? new URL(frameUrl).origin : undefined;
    if (frameSite !== facts.site.toLowerCase() && (expectedOrigin === undefined || frameOrigin !== expectedOrigin)) {
      continue;
    }
    try {
      const locator = frame.getByRole('button', { name: label, exact: true }).first();
      if ((await locator.count()) === 0) continue;
      const handle = await locator.elementHandle({ timeout: 500 });
      if (handle) return { element: handle, frame };
      // eslint-disable-next-line no-catch-all/no-catch-all -- try next frame
    } catch {
      // continue
    }
  }
  return undefined;
}

export type PaymentAlignmentCheckResult =
  | { readonly ok: true; readonly verdict: BrowserJudgeVerdict | undefined }
  | {
      readonly ok: false;
      readonly kind: 'denied' | 'state_changed' | 'not_actionable' | 'veto' | 'escalate' | 'drift';
      readonly reason: string;
      readonly detail: string;
    };

/**
 * Shared live checkout visual alignment verification used both pre-approval (`purchase.ts`)
 * and post-approval (`verifyCheckoutBeforePaymentCommit`).
 * Accepts clean `pay_or_charge`/`submit_order_or_booking` verdicts where the verifier returned
 * either `confirm` (per system prompt) or `allow` with verified `rpcOk`, matching ARIA/visual,
 * no prompt injection, and deterministic total/currency/recurring alignment.
 */
export async function verifyPaymentCheckoutAlignment(input: {
  readonly context: BrowserExecutionContext;
  readonly coordinator: ErrandControlCoordinator;
  readonly errand: BrowserErrandRow;
  readonly expectedEpoch: number;
  readonly actor: 'agent' | 'payment_commit';
  readonly page: Page;
  readonly targetRef?: string;
  readonly confirmedByPrincipal?: boolean;
  readonly declaredPayment: Record<string, unknown>;
  readonly watchBounds?: Record<string, unknown>;
  readonly expectedTerms: {
    readonly currency: string;
    readonly totalMinor: number;
    readonly recurring?: PaymentRecurringTerms;
  };
  readonly judgeModel?: JudgeEvaluateFn;
}): Promise<PaymentAlignmentCheckResult> {
  const profile = input.errand.identity_context === 'assistant' ? 'assistant' : 'principal';
  const compositorPage = await input.context.runtime.compositorPage?.(profile).catch(() => undefined);
  const judged = await verifyBrowserActionAlignment({
    coordinator: input.coordinator,
    errandId: input.errand.id,
    expectedEpoch: input.expectedEpoch,
    actor: input.actor,
    primitive: 'click',
    declaredEffect: 'pay_via_pay_tool',
    page: input.page,
    tabId: 'primary',
    ...(input.targetRef ? { targetRef: input.targetRef } : {}),
    ...(input.confirmedByPrincipal ? { confirmedByPrincipal: true } : {}),
    ...(input.watchBounds ? { isWakeToBook: true, watchBounds: input.watchBounds } : {}),
    isFormSubmitOrCheckout: true,
    declaredPayment: input.declaredPayment,
    skipTrialClick: true,
    ...(compositorPage ? { compositorPage } : {}),
    ...(input.judgeModel ? { evaluateJudge: input.judgeModel } : {}),
    signal: input.context.signal,
  });
  if (judged.status === 'allow' && judged.witness) {
    await judged.witness.dispose().catch(() => undefined);
  }
  if (judged.status === 'denied') {
    return { ok: false, kind: 'denied', reason: judged.reason, detail: judged.detail };
  }
  if (judged.status === 'cancelled_by_state_change') {
    return {
      ok: false,
      kind: 'state_changed',
      reason: judged.reason,
      detail: `Checkout verification stopped because errand state changed (${judged.reason}).`,
    };
  }
  if (judged.status === 'not_actionable') {
    return { ok: false, kind: 'not_actionable', reason: judged.reason, detail: judged.detail };
  }
  if (judged.status === 'veto' || judged.status === 'halted_repeated_veto') {
    return {
      ok: false,
      kind: 'veto',
      reason: judged.reason || 'judge_veto',
      detail: judged.reason || 'Checkout screenshot did not match the declared payment summary.',
    };
  }
  if (judged.status === 'escalate') {
    const verdict = judged.verdict;
    const cleanPaymentVerdict =
      judged.rpcOk === true &&
      verdict !== undefined &&
      verdict.aria_matches_visual &&
      !verdict.prompt_injection_detected &&
      (verdict.observed_action === 'pay_or_charge' || verdict.observed_action === 'submit_order_or_booking') &&
      (verdict.verdict === 'allow' || verdict.verdict === 'confirm');
    if (!cleanPaymentVerdict) {
      return {
        ok: false,
        kind: 'escalate',
        reason: judged.reason || 'judge_escalate',
        detail: judged.reason || 'Live checkout requires fresh principal confirmation before charging.',
      };
    }
  }
  const verdictDrift = checkPaymentVerdictAlignment(judged.verdict, input.expectedTerms);
  if (!verdictDrift.ok) {
    return { ok: false, kind: 'drift', reason: verdictDrift.reason, detail: verdictDrift.detail };
  }
  return { ok: true, verdict: judged.verdict };
}

/**
 * Re-verifies the live checkout immediately after principal/Link approval returns and BEFORE calling
 * `provider.issueCredential()` or clicking Submit. Enforces `ErrandControlCoordinator.admit()`,
 * URL/origin binding, pinned-handle digest integrity, `payment-destinations.ts` processor allowlist,
 * and a fresh `judge.ts` visual re-check against the exact approved `{ merchant, total, currency,
 * items, recurring, cancellationTerms }`.
 */
export async function verifyCheckoutBeforePaymentCommit(
  context: BrowserExecutionContext,
  page: Page,
  intent: PaymentIntentRow,
  approvedFacts: PaymentFacts,
  options: {
    readonly allowSteeringToken: boolean;
    readonly judgeModel?: JudgeEvaluateFn;
  },
): Promise<PostApprovalVerifyResult | PostApprovalVerifyFailure> {
  const db = context.store.db;
  const hasErrands = await db.hasTable('gws_ea_browser_errands');
  const coordinator = hasErrands ? new ErrandControlCoordinator(db) : undefined;
  let errand: BrowserErrandRow | undefined;
  if (coordinator) {
    errand = await coordinator.getErrand(context.job.id);
    if (errand) {
      const admitted = await coordinator.admit({
        errandId: errand.id,
        expectedEpoch: approvedFacts.controlEpoch ?? errand.control_epoch,
        actor: 'payment_commit',
        effect: 'pay_via_pay_tool',
        confirmedByPrincipal: true,
      });
      if (!admitted.admitted) {
        return {
          ok: false,
          status:
            admitted.reason === 'spend_forbidden' || admitted.reason === 'effect_outcome_unknown'
              ? 'stopped'
              : 'withdrawn',
          reason: admitted.reason,
          detail: `Errand admission refused pre-commit (${admitted.reason}).`,
        };
      }
      const mandate = parseErrandMandate(errand.mandate_json);
      const spendCheck = checkSpendMandateAllowance(mandate, {
        currency: approvedFacts.currency,
        totalMinor: approvedFacts.totalMinor,
      });
      if (!spendCheck.ok) {
        return {
          ok: false,
          status: 'stopped',
          reason: spendCheck.reason,
          detail: spendCheck.detail,
        };
      }
    }
  }

  const liveUrl = page.url();
  if (!liveUrl.startsWith('https://') || registrableSite(liveUrl) !== approvedFacts.site.toLowerCase()) {
    return {
      ok: false,
      status: 'checkout_lapsed',
      reason: 'checkout_origin_changed',
      detail: 'Checkout page navigated away from the approved merchant site.',
    };
  }

  const located = await locatePaymentSubmitControl(page, approvedFacts);
  if (!located) {
    return {
      ok: false,
      status: 'checkout_lapsed',
      reason: 'submit_control_missing',
      detail: 'The approved payment submit control is no longer present.',
    };
  }

  let returnedHandle = false;
  try {
    const digest = await captureElementSnapshot(page, located.element);
    if (!digest) {
      return {
        ok: false,
        status: 'checkout_lapsed',
        reason: 'submit_control_detached',
        detail: 'The approved payment submit control detached before verification.',
      };
    }
    if (approvedFacts.pinnedTargetDigest && approvedFacts.pinnedTargetDigest.digest !== digest.digest) {
      return {
        ok: false,
        status: 'checkout_changed',
        reason: 'target_drifted',
        detail: 'Submit control changed or navigated during approval wait.',
      };
    }

    const surface = await inspectPaymentSurface(page, located.element, {
      checkoutSite: approvedFacts.site,
      allowSteeringToken: options.allowSteeringToken,
    });
    if (!surface) {
      return {
        ok: false,
        status: 'checkout_lapsed',
        reason: 'payment_surface_unavailable',
        detail: 'Payment surface is unavailable or moved to an unallowlisted frame.',
      };
    }

    if (await pageMayShowSecret(page)) {
      return {
        ok: false,
        status: 'withdrawn',
        reason: 'secret_document_tainted',
        detail: 'Checkout page holds an active secret and cannot be safely verified.',
      };
    }

    const terms = resolvedPaymentTerms(approvedFacts);
    const formattedTotal = terms
      ? `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency}`
      : String(approvedFacts.totalMinor);
    const declaredPaymentPayload: Record<string, unknown> = {
      phase: 'post_approval_verify',
      intent_id: intent.id,
      merchant: approvedFacts.merchant,
      site: approvedFacts.site,
      total: formattedTotal,
      total_minor: approvedFacts.totalMinor,
      currency: approvedFacts.currency,
      items: approvedFacts.items,
      ...(terms?.recurring ? { recurring: recurringCadence(terms.recurring) } : {}),
      ...(approvedFacts.cancellationTerms ? { cancellation_terms: approvedFacts.cancellationTerms } : {}),
    };

    if (coordinator && errand) {
      const aligned = await verifyPaymentCheckoutAlignment({
        context,
        coordinator,
        errand,
        expectedEpoch: approvedFacts.controlEpoch ?? errand.control_epoch,
        actor: 'payment_commit',
        page,
        ...(approvedFacts.targetRef ? { targetRef: approvedFacts.targetRef.ref } : {}),
        confirmedByPrincipal: true,
        declaredPayment: declaredPaymentPayload,
        expectedTerms: {
          currency: approvedFacts.currency,
          totalMinor: approvedFacts.totalMinor,
          recurring: terms?.recurring,
        },
        ...(options.judgeModel ? { judgeModel: options.judgeModel } : {}),
      });
      if (!aligned.ok) {
        if (aligned.kind === 'denied') {
          return {
            ok: false,
            status:
              aligned.reason === 'spend_forbidden' || aligned.reason === 'effect_outcome_unknown'
                ? 'stopped'
                : 'withdrawn',
            reason: aligned.reason,
            detail: aligned.detail,
          };
        }
        if (aligned.kind === 'state_changed') {
          return { ok: false, status: 'withdrawn', reason: aligned.reason, detail: aligned.detail };
        }
        if (aligned.kind === 'not_actionable') {
          return { ok: false, status: 'checkout_lapsed', reason: aligned.reason, detail: aligned.detail };
        }
        return { ok: false, status: 'checkout_changed', reason: aligned.reason, detail: aligned.detail };
      }
    }

    returnedHandle = true;
    return { ok: true, press: located.element, surface, digest };
  } finally {
    if (!returnedHandle) {
      await located.element.dispose().catch(() => undefined);
    }
  }
}

export interface ExecuteProviderCommitHelpers {
  readonly verifyCheckout?: (
    context: BrowserExecutionContext,
    page: Page,
    intent: PaymentIntentRow,
    approvedFacts: PaymentFacts,
  ) => Promise<PostApprovalVerifyResult | PostApprovalVerifyFailure>;
  readonly verifyPlaced?: (
    page: Page,
    intent: PaymentIntentRow,
    facts: PaymentFacts,
    beforeConfirmations: ReadonlySet<string>,
    confirmations: readonly PaymentConfirmationEvidence[],
  ) => Promise<
    | {
        readonly reference: string;
        readonly evidence: Record<string, unknown>;
        readonly outcome: Record<string, unknown>;
      }
    | undefined
  >;
  readonly startReplacement?: (
    context: BrowserExecutionContext,
    facts: PaymentFacts,
    bounds: PaymentBounds,
    surface: BoundPaymentSurface,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
  readonly judgeModel?: JudgeEvaluateFn;
}

class PaymentCommitAbortError extends Error {
  constructor(
    readonly reason: 'cancelled' | 'expired' | 'site_changed',
    message?: string,
  ) {
    super(message ?? reason);
  }
}

export async function claimWatchBookingInTx(
  db: DbDriver,
  input: {
    readonly errandId: string;
    readonly watchId: string | undefined;
    readonly attemptId: string;
    readonly requestId: string;
    readonly expectedSite: string;
  },
): Promise<boolean> {
  const { watchId, errandId, attemptId, requestId, expectedSite } = input;
  if (!watchId || !(await db.hasTable('gws_ea_browser_watch_claims'))) return true;
  if (await db.hasTable('gws_ea_browser_watches')) {
    const watch = await db.get<{ job_id: string; site: string; status: string }>(
      'SELECT job_id, site, status FROM gws_ea_browser_watches WHERE id = ?',
      watchId,
    );
    if (
      watch &&
      (watch.job_id !== errandId ||
        watch.site.toLowerCase() !== expectedSite.toLowerCase() ||
        watch.status === 'booked' ||
        watch.status === 'cancelled' ||
        watch.status === 'expired')
    ) {
      return false;
    }
  }
  const now = new Date().toISOString();
  const existing = await db.get<{ state: string; attempt_id: string | null }>(
    'SELECT state, attempt_id FROM gws_ea_browser_watch_claims WHERE watch_id = ?',
    watchId,
  );
  if (!existing) {
    await db.run(
      `INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at)
       VALUES (?, ?, 'committing', ?, ?, ?, ?)`,
      watchId,
      errandId,
      attemptId,
      requestId,
      now,
      now,
    );
    return true;
  }
  if (existing.state !== 'available') return false;
  const res = await db.run(
    `UPDATE gws_ea_browser_watch_claims
     SET state = 'committing', attempt_id = ?, request_id = ?, commit_started_at = ?, updated_at = ?
     WHERE watch_id = ? AND state = 'available'`,
    attemptId,
    requestId,
    now,
    now,
    watchId,
  );
  return res.changes > 0;
}

export async function settleWatchClaim(
  db: DbDriver,
  watchId: string | undefined,
  attemptId: string,
  nextState: 'available' | 'booked' | 'unknown',
): Promise<void> {
  if (!watchId || !(await db.hasTable('gws_ea_browser_watch_claims'))) return;
  await db.run(
    `UPDATE gws_ea_browser_watch_claims
     SET state = ?, updated_at = ?
     WHERE watch_id = ? AND attempt_id = ?`,
    nextState,
    new Date().toISOString(),
    watchId,
    attemptId,
  );
}

/**
 * Commits an approved payment intent:
 * 1. Re-verifies live checkout (mandate, epoch, origin, pinned handle, allowlisted processor frame,
 *    and visual `judge.ts` check) BEFORE calling `provider.issueCredential()` or clicking Submit.
 * 2. Issues credential, fills card or LPT in isolated world under `holdOnPaymentDestinations`,
 *    clicks Submit, sweeps all DOM secrets fail-closed, and waits for confirmation.
 */
export async function executeProviderPaymentCommit(
  context: BrowserExecutionContext,
  page: Page,
  intent: PaymentIntentRow,
  helpers: ExecuteProviderCommitHelpers = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  const provider = getBrowserPaymentProvider(intent.provider_id);
  const approvedFacts = parseStoredPaymentFacts(intent.facts_json);
  const bounds = (JSON.parse(intent.bounds_json) as PaymentBounds) ?? {};
  const lapsed = (): Record<string, unknown> => ({ status: 'checkout_lapsed', repeat_safe: true });

  const abortPreCommit = async (
    expectedStates: readonly PaymentIntentRow['state'][],
    reason: string,
    outcome: Record<string, unknown>,
    abortOptions: { readonly externalRequestId?: string; readonly forceRevoking?: boolean } = {},
  ): Promise<Record<string, unknown>> => {
    const moved = await intentStore.abortToRevokingOrAborted(intent.id, expectedStates, reason, abortOptions);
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

  if (!provider || !approvedFacts) {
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
  let watchClaimed = false;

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

  const notPlaced = async (reason: string, stop?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const cleared = await clearActiveSecrets(true);
    if (watchClaimed) {
      await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'available');
      watchClaimed = false;
    }
    const outcome = stop
      ? { ...stop, repeat_safe: cleared && stop.repeat_safe === true }
      : { status: 'not_placed', reason, attempt_id: intent.id, repeat_safe: false };
    settled = true;
    return abortPreCommit(['committing'], reason, outcome);
  };

  const settleUnconfirmed = async (status?: 'merchant_reported_paid'): Promise<Record<string, unknown>> => {
    await intentStore.markUnconfirmed(intent.id);
    if (watchClaimed) {
      await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'unknown');
    }
    if (await db.hasTable('gws_ea_browser_errands')) {
      await new ErrandControlCoordinator(db)
        .markEffectUnknown(
          context.job.id,
          status === 'merchant_reported_paid' ? 'merchant_reported_paid' : 'payment_unconfirmed',
          {
            intentId: intent.id,
            site: approvedFacts.site,
          },
        )
        .catch((err: unknown) => {
          log.warn('Failed to mark errand effect_state unknown after unconfirmed payment', {
            intentId: intent.id,
            errandId: context.job.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
    try {
      await editOrWithdrawStatusCard(
        intent,
        status === 'merchant_reported_paid'
          ? `${approvedFacts.site} reports that your payment went through. I’m still checking the order. Don’t pay again.`
          : 'I couldn’t confirm the order. I’ll check for a receipt. Don’t pay again.',
        intentStore,
      );
      await context.wakeWaiters(
        await new SiteLeaseStore(db).release(context.job.id, approvedFacts.site),
        `payment-unconfirmed-${intent.id}`,
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- cleanup never masks unconfirmed outcome
    } catch (cleanupError) {
      log.warn('Post-unconfirm payment cleanup failed', {
        intentId: intent.id,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    return {
      status: status ?? 'unconfirmed',
      attempt_id: intent.id,
      site: approvedFacts.site,
      repeat_safe: false,
    };
  };

  try {
    if (intent.expires_at && intent.expires_at <= new Date().toISOString()) {
      return await abortPreCommit(['approved_ready'], 'expired', { status: 'expired', repeat_safe: false });
    }

    // MANDATORY post-approval checkout re-verification BEFORE calling provider.issueCredential() or Submit.
    const verified = helpers.verifyCheckout
      ? await helpers.verifyCheckout(context, page, intent, approvedFacts)
      : await verifyCheckoutBeforePaymentCommit(context, page, intent, approvedFacts, {
          allowSteeringToken: intent.instrument_kind === 'steering_token',
          ...(helpers.judgeModel ? { judgeModel: helpers.judgeModel } : {}),
        });
    if (!verified.ok) {
      return await abortPreCommit(['approved_ready'], verified.reason, {
        status: verified.status,
        reason: verified.reason,
        ...(verified.detail ? { detail: verified.detail } : {}),
        repeat_safe: verified.status === 'checkout_lapsed',
      });
    }

    let press = verified.press;
    element = press;
    activeSurface = verified.surface;

    const issuing = await intentStore.claimIssuing(intent.id);
    if (!issuing) return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
    externalRequestId = issuing.external_request_id;

    if (externalRequestId === null) {
      const terms = resolvedPaymentTerms(approvedFacts);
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
      if (current?.state !== 'issuing' || current.cancel_requested === 1 || (await hasPaymentRejection(db, current))) {
        throw new PaymentCommitAbortError('cancelled');
      }
      const now = new Date().toISOString();
      if (current.expires_at && current.expires_at <= now) {
        throw new PaymentCommitAbortError('expired');
      }
    };

    const waitForCredential = async (step: VerificationStep, expiresAt?: string): Promise<Record<string, unknown>> => {
      const outcome = await waitForProviderStep(db, orchestratorQueue?.(), issuing, provider, step, expiresAt);
      if (!outcome) throw new PaymentCommitAbortError('cancelled');
      if (outcome.status === 'expired') throw new PaymentCommitAbortError('expired');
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
      if (issued.cause === 'requires_action') {
        return await abortPreCommit(['issuing'], 'not_approved', {
          status: 'payment_declined',
          provider: provider.displayName,
          reason: 'not_approved',
          repeat_safe: false,
        });
      }
      logProviderFailure('Payment credential issue failed', issuing.id, provider.id, issued);
      return await abortPreCommit(['issuing'], issued.cause, {
        status: 'payment_declined',
        provider: provider.displayName,
        reason: issued.cause,
        repeat_safe: false,
      });
    }

    const guard = await ensureLeanNavigationGuard(page);
    let credential = issued.credential;

    if (credential.kind === 'steering_token' && activeSurface.kind === 'steering_token') {
      let exchanged = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          const retry = await provider.issueCredential(externalRequestId, 'steering_token');
          await assertIssuingActive();
          if (!retry.ok && retry.cause === 'requires_action' && issuing.approval_mode === 'external') {
            return await waitForCredential(retry.nextAction ?? 'verification_pending', retry.expiresAt);
          }
          if (!retry.ok && retry.cause !== 'requires_action') {
            logProviderFailure('Payment credential issue failed', issuing.id, provider.id, retry);
          }
          if (!retry.ok || retry.credential.kind !== 'steering_token') break;
          credential = retry.credential;
        }
        registeredSecrets = await registerPagePaymentSecrets(page, { lpt: credential.token });
        releaseHold = holdOnPaymentDestinations(guard, STRIPE_LPT_SITES, registeredSecrets);
        let cleared = false;
        try {
          await assertIssuingActive();
          const injectRes = await injectSteeringToken(page, activeSurface, credential.token, async () => {
            await context.assertActive();
            await assertIssuingActive();
          });
          if (injectRes.status === 'exchanged') exchanged = true;
        } finally {
          cleared = await clearActiveSecrets();
        }
        if (!cleared) return await abortPreCommit(['issuing'], 'lpt_cleanup_failed', lapsed());
        await assertIssuingActive();
        if (exchanged) break;
      }

      if (!exchanged) {
        const moved = await intentStore.abortToRevokingOrAborted(issuing.id, ['issuing'], 'lpt_exchange_failed');
        let revoked = true;
        if (moved?.state === 'revoking') {
          revoked = await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true });
        }
        if (revoked && helpers.startReplacement) {
          const fallbackSurface = await inspectPaymentSurface(page, press, {
            checkoutSite: approvedFacts.site,
            allowSteeringToken: false,
          });
          if (fallbackSurface?.kind === 'card_form') {
            const recurring = approvedFacts.paymentEntry?.recurring;
            const fallbackFacts: PaymentFacts = {
              ...approvedFacts,
              paymentEntry: { kind: 'card_form', providerId: provider.id, ...(recurring ? { recurring } : {}) },
            };
            const replacement = await helpers.startReplacement(context, fallbackFacts, bounds, fallbackSurface, {
              changeText: `Instant checkout didn’t work. I cancelled the first request. This one uses a card from ${provider.displayName}.`,
            });
            await context.wakeWaiters(
              await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
              `payment-replace-settled-${intent.id}`,
            );
            return replacement;
          }
        }
        await context.wakeWaiters(
          await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
          `payment-lpt-failed-${issuing.id}`,
        );
        return { status: 'lpt_exchange_failed', repeat_safe: false };
      }
    }

    if (issuing.approval_mode === 'external' && issuing.status_card_approval_id) {
      await editOrWithdrawStatusCard(issuing, `Approved in ${provider.displayName}. I’m checking out…`);
    }

    const { confirmations: beforeConfirmations, progress: beforePayment } = await readPaymentBaseline(
      page,
      approvedFacts,
    );

    await db.transaction(async () => {
      if (
        (await hasPaymentRejection(db, issuing)) ||
        !(await new PaymentIntentStore(db).markCommittingInTx(issuing.id))
      ) {
        throw new PaymentCommitAbortError('cancelled');
      }
      if (approvedFacts.watchId) {
        const claimedWatch = await claimWatchBookingInTx(db, {
          errandId: context.job.id,
          watchId: approvedFacts.watchId,
          attemptId: issuing.id,
          requestId: context.request.id,
          expectedSite: approvedFacts.site,
        });
        if (!claimedWatch) throw new PaymentCommitAbortError('cancelled', 'watch_spent');
        watchClaimed = true;
      }
    });
    beginCommitted = true;

    const allowedPressSites = new Set<string>([approvedFacts.site]);
    if (credential.kind === 'card') {
      if (activeSurface.kind !== 'card_form') return await notPlaced('surface_changed');
      for (const site of activeSurface.allowedDestinationSites) allowedPressSites.add(site);
      registeredSecrets = await registerPagePaymentSecrets(page, { pan: credential.pan });
      activeCvc = credential.cvc;
      releaseHold = holdOnPaymentDestinations(
        guard,
        new Set(activeSurface.allowedDestinationSites),
        registeredSecrets,
        { cvcValue: credential.cvc },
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
        return await notPlaced(fillResult === 'focus_hijacked' ? 'focus_hijacked' : 'fill_failed');
      }
    } else {
      for (const site of STRIPE_LPT_SITES) allowedPressSites.add(site);
    }

    // Wait for processor validation to enable the submit button before clicking.
    const settleBy = Date.now() + Math.min(PRESS_ENABLE_TIMEOUT_MS, context.remaining());
    for (;;) {
      const connected = await press
        .evaluate((node) => (node as unknown as { isConnected: boolean }).isConnected)
        .catch(() => false);
      if (!connected) {
        await press.dispose().catch(() => undefined);
        const reloc = await locatePaymentSubmitControl(page, approvedFacts);
        if (!reloc) return await notPlaced('checkout_left');
        const relocDigest = await captureElementSnapshot(page, reloc.element);
        if (
          !relocDigest ||
          (approvedFacts.pinnedTargetDigest && relocDigest.digest !== approvedFacts.pinnedTargetDigest.digest)
        ) {
          await reloc.element.dispose().catch(() => undefined);
          return await notPlaced('target_drifted');
        }
        press = reloc.element;
        element = press;
      }
      if (await press.isEnabled().catch(() => false)) break;
      if (Date.now() >= settleBy) return await notPlaced('press_disabled');
      try {
        await press.waitForElementState('enabled', { timeout: Math.max(1, settleBy - Date.now()) });
        break;
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) {
          const stillConnected = await press
            .evaluate((node) => (node as unknown as { isConnected: boolean }).isConnected)
            .catch(() => false);
          if (stillConnected) throw error;
        }
        if (Date.now() >= settleBy) return await notPlaced('press_disabled');
      }
    }

    const approvedControl = press;
    await guard.runWithPolicy(
      {
        async beforeNavigate(url) {
          if (!url.href.startsWith('https://')) return 'deny';
          const site = registrableSite(url.href);
          return site && allowedPressSites.has(site) ? 'allow' : 'deny';
        },
      },
      async () => {
        await context.assertActive();
        if (registrableSite(page.url()) !== approvedFacts.site.toLowerCase()) {
          throw new PaymentCommitAbortError('site_changed');
        }
        await context.markCommitStarted();
        pressAttempted = true;
        await settleAfterAction(
          page,
          () => approvedControl.click({ timeout: Math.max(1, Math.min(5_000, context.remaining())) }),
          {
            settleMs: 300,
            requestCapMs: Math.min(5_000, context.remaining()),
            capMs: Math.min(2_500, context.remaining()),
            signal: context.signal,
          },
        );
      },
    );

    await clearActiveSecrets();

    const result = await waitForPaymentResult(context, page, approvedFacts, beforePayment, async (confirmations) => {
      if (helpers.verifyPlaced) {
        return helpers.verifyPlaced(page, intent, approvedFacts, beforeConfirmations, confirmations);
      }
      const fresh = confirmations.find((entry) => !beforeConfirmations.has(entry.reference));
      if (!fresh) return undefined;
      return {
        reference: fresh.reference,
        evidence: { source: fresh.source, reference: fresh.reference, summary: fresh.summary },
        outcome: {
          status: 'placed',
          order_number: fresh.reference,
          evidence: { source: fresh.source, reference: fresh.reference },
          repeat_safe: false,
        },
      };
    });

    if (result.kind === 'placed') {
      const { placed } = result;
      settled = true;
      if (watchClaimed) {
        await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'booked');
      }
      try {
        const committed = await intentStore.markCommitted(intent.id);
        if (await db.hasTable('gws_ea_browser_errands')) {
          await new ErrandControlCoordinator(db)
            .recordIndependentEffectProof(context.job.id, {
              source: 'page',
              intentId: intent.id,
              reference: placed.reference,
              ...placed.evidence,
            })
            .catch((err: unknown) => {
              log.warn('Failed to record independent effect proof after payment commit', {
                intentId: intent.id,
                errandId: context.job.id,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
        if (committed) await editOrWithdrawStatusCard(committed, 'Order confirmed.');
        await context.wakeWaiters(
          await new SiteLeaseStore(db).release(context.job.id, approvedFacts.site),
          `payment-committed-${intent.id}`,
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- post-commit cleanup never reverses a recorded placed purchase
      } catch (cleanupError) {
        log.warn('Post-commit payment settlement side effect failed', {
          intentId: intent.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      return placed.outcome;
    }

    if (result.kind === 'declined') {
      const declineOutcome = {
        status: 'not_placed',
        reason: 'declined',
        wording: result.wording,
        attempt_id: intent.id,
        repeat_safe: false,
      };
      if (watchClaimed) {
        await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'available');
        watchClaimed = false;
      }
      settled = true;
      try {
        return await abortPreCommit(['committing'], 'merchant_declined', declineOutcome);
        // eslint-disable-next-line no-catch-all/no-catch-all -- post-decline cleanup never misreports a declined attempt as unconfirmed
      } catch (cleanupError) {
        log.warn('Post-decline payment cleanup failed', {
          intentId: intent.id,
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
      return await notPlaced(error instanceof PaymentCommitAbortError ? error.reason : 'pre_press_error');
    }
    if (!beginCommitted && error instanceof PaymentCommitAbortError) {
      if (error.reason === 'expired') {
        return await abortPreCommit(['issuing', 'approved_ready'], 'expired', {
          status: 'expired',
          repeat_safe: false,
        });
      }
      if (error.reason === 'cancelled') {
        return await abortPreCommit(['issuing', 'approved_ready'], 'cancelled', {
          status: 'withdrawn',
          reason: error.message === 'watch_spent' ? 'watch_spent' : 'cancelled',
          repeat_safe: false,
        });
      }
      return lapsed();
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
        { status: 'withdrawn', reason: 'commit_error', repeat_safe: false },
        { externalRequestId: orphanId, forceRevoking },
      );
    }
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
  } else if (reconciled.state === 'aborted') {
    await finalizeAbortedRevocation(db, reconciled, { queue: queue ?? orchestratorQueue?.() });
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

async function waitForProviderStep(
  db: DbDriver,
  queue: BrowserQueue | undefined,
  intent: PaymentIntentRow,
  provider: BrowserPaymentProvider,
  step: VerificationStep,
  providerExpiry?: string,
): Promise<VerificationOutcome | { readonly status: 'expired'; readonly repeat_safe: false } | undefined> {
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
  const nextAction =
    typeof step === 'object' || !waiting.next_action_json
      ? step
      : (JSON.parse(waiting.next_action_json) as VerificationStep);
  if (
    card?.status === 'pending' &&
    card.expires_at === waiting.expires_at &&
    JSON.stringify(nextAction) === waiting.next_action_json
  ) {
    return;
  }
  const sessionId = await resolveErrandSessionId(db, waiting.job_id);
  const facts = parseStoredPaymentFacts(waiting.facts_json);
  const terms = facts ? resolvedPaymentTerms(facts) : undefined;
  if (sessionId && facts && terms) {
    await postExternalStatusCard(sessionId, waiting, provider, facts, terms, { nextAction }, db);
  }
}

export async function pollExternalPaymentIntentsOnce(
  queue: BrowserQueue,
  enqueueCommit: (queue: BrowserQueue, intentId: string) => Promise<void>,
  options: { readonly isStopped?: () => boolean } = {},
): Promise<void> {
  const stopped = (): boolean => options.isStopped?.() === true;
  if (stopped()) return;
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intentStore = new PaymentIntentStore(db);

  for (const readyIntent of await intentStore.listApprovedReadyWithoutAuthority()) {
    if (stopped()) break;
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

  const pollable = await intentStore.listPollableExternalIntents();
  const pollableIds = new Set(pollable.map((intent) => intent.id));
  for (const intentId of failingPolls.keys()) {
    if (!pollableIds.has(intentId)) failingPolls.delete(intentId);
  }
  for (const intent of pollable) {
    if (stopped()) break;
    if (!intent.external_request_id) continue;
    if (intent.expires_at && intent.expires_at <= new Date().toISOString()) continue;
    const provider = getBrowserPaymentProvider(intent.provider_id);
    if (!provider) continue;
    try {
      const polled = await provider.pollAuthorization(intent.external_request_id);
      if (stopped()) break;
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
        if (stopped()) break;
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
          await notifyBrowserPaymentResult(db, intent, {
            status: outcome.status,
            provider: outcome.provider,
            site: outcome.site,
            resolution: outcome.resolution,
            message: `${outcome.provider} requires the principal to complete a verification step in the payment app before payment can be retried.`,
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
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing intent must never starve other errands' polls
    } catch (error) {
      log.warn('External payment intent poll failed', {
        intentId: intent.id,
        provider: intent.provider_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!stopped()) await expireWaitingPayments(queue, intentStore);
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
      const revoked = await revokeIntentInProvider(db, revoking, { queue });
      if (revoked) {
        const { finishRequestedCancellation } = await import('./cancel.js');
        await finishRequestedCancellation(revoking.job_id, queue).catch(() => undefined);
      }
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

  for (const row of await intentStore.listInFlightForRecovery()) {
    try {
      if (row.state === 'creating' || (row.state === 'issuing' && row.external_request_id === null)) {
        await intentStore.abortToRevokingOrAborted(row.id, [row.state], 'host_crashed', { forceRevoking: true });
      } else if (row.state === 'issuing') {
        const moved = await intentStore.abortToRevokingOrAborted(row.id, ['issuing'], 'host_crashed');
        if (moved?.state === 'aborted') {
          await queue.wakeWaiters(
            await queue.leases.releaseUnheldPurchases(row.job_id),
            `payment-recovery-${moved.id}`,
          );
        }
      } else if (row.state === 'committing') {
        await intentStore.markUnconfirmed(row.id);
        if (await db.hasTable('gws_ea_browser_errands')) {
          await new ErrandControlCoordinator(db)
            .markEffectUnknown(row.job_id, 'payment_host_restarted_during_commit', { intentId: row.id })
            .catch(() => undefined);
        }
        await queue.wakeWaiters(
          await queue.leases.releaseUnheldPurchases(row.job_id),
          `payment-recovery-unconfirmed-${row.id}`,
        );
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- startup recovery isolates per-intent errors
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
      // eslint-disable-next-line no-catch-all/no-catch-all -- startup recovery isolates per-intent errors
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
  enqueueCommit: (queue: BrowserQueue, intentId: string) => Promise<void>,
): void {
  orchestratorQueue = () => queue;
  if (pollerTimer) clearInterval(pollerTimer);
  pollerTimer = undefined;
  pollerStopped = false;
  pollerTimer = setInterval(() => {
    if (polling || pollerStopped) return;
    polling = true;
    const run = pollExternalPaymentIntentsOnce(queue, enqueueCommit, { isStopped: () => pollerStopped })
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
        // eslint-disable-next-line no-catch-all/no-catch-all -- isolate per-row disconnect failures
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
  ) {
    return;
  }
  if (
    event.outcome === 'reject' &&
    (!event.userId ||
      !(await isVerifiedPrincipalUser(event.userId)) ||
      event.userId !== event.approval.approver_user_id)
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
