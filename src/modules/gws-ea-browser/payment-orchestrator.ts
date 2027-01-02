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
import { clickControl } from './click.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator, type BrowserErrandRow } from './errands.js';
import {
  captureElementSnapshot,
  verifyBrowserActionAlignment,
  type JudgeEvaluateFn,
  type ObservedActionKind,
  type PinnedHandleSnapshot,
} from './judge.js';
import { SiteLeaseStore } from './leases.js';
import { ensureLeanNavigationGuard, registrableSite } from './navigation-guard.js';
import { writeBrowserNotice } from './notices.js';
import { pageMayShowSecret, paymentSecretValues, redactPageText, registerPagePaymentSecrets } from './page-privacy.js';
import { bounded } from './page-targets.js';
import {
  isInFlightPaymentIntentState,
  isJobLive,
  PaymentIntentStore,
  verificationDeadline,
  type PaymentIntentRow,
} from './payment-intent-store.js';
import { unlistedCardRecipient } from './payment-destinations.js';
import {
  getBrowserPaymentProvider,
  needsNewAuthorization,
  onFilePaymentProvider,
  onPaymentProviderDisconnected,
  resolveActivePaymentProvider,
  validatePublicHttpsUrl,
  type BrowserPaymentProvider,
  type PaymentAuthorizationRequest,
  type PaymentInstrumentKind,
  type PaymentNextAction,
  type PaymentOrphanLookupResult,
  type PaymentProviderCause,
  type PaymentProviderFailure,
  type PaymentRecurringTerms,
} from './payment-provider.js';
import {
  isBaselineCoveredConfirmation,
  isSameConfirmationFrame,
  readPaymentBaseline,
  waitForPaymentResult,
} from './payment-result.js';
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
  BROWSER_HOLD_SETTLED_LINE,
  checkPaymentVerdictAlignment,
  ERRAND_PAYMENT_ORIGIN_LINE,
  formatMoney,
  parseStoredPaymentFacts,
  PAY_MESSAGES,
  PAYMENT_APPROVAL_TTL_MS,
  asksOnlyForCharge,
  type TotalReading,
  recurringCadence,
  resolvedPaymentTerms,
  type PaymentFacts,
  type ResolvedPaymentAuthorizationTerms,
} from './payment-types.js';
import type { BrowserQueue } from './queue.js';
import { discardSecretPage } from './fill.js';
import { holdOnPaymentDestinations } from './submission-hold.js';
import { attachModalController } from './vendor/modal-state.js';
import { settleAfterAction } from './vendor/settling.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';

export const BROWSER_PAYMENT_STATUS_ACTION = 'browser_payment_status';
export const MAX_PAYMENT_CHANGED_INTENTS = 3;

const PAYMENT_POLL_INTERVAL_MS = 3_000;
const PRESS_ENABLE_TIMEOUT_MS = 10_000;
const PAYMENT_CARD_TEXT_LIMIT = 300;
const PROVIDER_STEP_RESERVE = PAYMENT_CARD_TEXT_LIMIT + 512 + 160;
const PAYMENT_CARD_LIMIT = MAX_CARD_QUESTION_LENGTH - ERRAND_PAYMENT_ORIGIN_LINE.length - 2;
const STRIPE_LPT_SITES: ReadonlySet<string> = new Set(['stripe.com', 'stripe.network']);
const ALREADY_SETTLED_RE = /already\s+(?:used|completed|settled|issued|captured|consumed|charged|finalized)/iu;
const POST_PRESS_STATES = new Set<PaymentIntentRow['state']>(['committing', 'unconfirmed', 'committed']);

let orchestratorQueue: (() => BrowserQueue) | undefined;
let pollerTimer: NodeJS.Timeout | undefined;
let polling = false;
let pollerStopped = false;
let activePollPromise: Promise<void> | undefined;
let disconnectUnsubscribe: (() => void) | undefined;
const statusEdits = new Map<string, Promise<void>>();
const failingPolls = new Map<string, PaymentProviderCause>();

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const reachedNoRequest = (cause: PaymentProviderCause): boolean =>
  cause === 'unavailable' || cause === 'auth_refused' || cause === 'invalid_request';

export function validateActionHttpsUrl(
  raw: string | null | undefined,
): { readonly url: string; readonly host: string } | undefined {
  return validatePublicHttpsUrl(raw);
}

export function synthesizePaymentContext(facts: PaymentFacts, terms: ResolvedPaymentAuthorizationTerms): string {
  const money = formatMoney(terms.amountMinor, terms.currency);
  const itemSummary = facts.items
    .slice(0, 5)
    .map((i) =>
      i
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
  const recipient = facts.cardRecipient ? ` The card is entered in a form from ${facts.cardRecipient}.` : '';
  const base = `Assistant browser checkout on ${facts.site}${platform} (${facts.merchant}) for ${money} (${terms.currency.toUpperCase()}). Items: ${itemSummary || 'checkout order'}.${recurringNote}${cancelNote}${recipient}`;
  return base.length >= 100
    ? base
    : `${base} The assistant read this amount from the checkout; the payment credential is capped at it.`;
}

function instrumentFor(surface: BoundPaymentSurface): PaymentInstrumentKind {
  return surface.kind === 'card_form' ? 'card' : surface.kind;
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
    instrumentKind: instrumentFor(surface),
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

function paymentCard(
  site: string,
  terms: ResolvedPaymentAuthorizationTerms,
  question: string,
): { title: string; question: string } {
  const amount = `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency.toUpperCase()}`;
  const title = `${site} · ${amount}`;
  const safeSite = site.replace(/[\r\n]+/gu, ' ').trim();
  const body = question.trim();
  return title.length <= 72
    ? { title, question: body || `Payment on ${safeSite}.` }
    : { title: `Payment · ${amount}`, question: body ? `${safeSite}\n${body}` : `Payment on ${safeSite}.` };
}

function itemLines(facts: PaymentFacts): string[] {
  const shown = facts.items.slice(0, 5);
  return [
    ...shown.map((item) => quoted(item, PAYMENT_CARD_TEXT_LIMIT)),
    ...(facts.items.length > shown.length
      ? [`Plus ${facts.items.length - shown.length} more (${facts.items.length} items in all).`]
      : []),
  ];
}

function cardRecipientLines({ cardRecipient }: PaymentFacts): string[] {
  return cardRecipient
    ? [`I’ll enter the card in a form from ${cardRecipient}. I don’t recognize that payment company.`]
    : [];
}

/** The card for a checkout the site settles itself. It names the control, because approving it presses that control. */
export function renderHostPaymentCard(
  facts: PaymentFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  notes: readonly string[],
): { title: string; question: string } {
  const total = `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency.toUpperCase()}`;
  const method = facts.paymentEntry?.paymentMethod;
  return {
    title: terms.amountMinor === 0 ? 'Approve booking · nothing to pay' : `Approve payment · ${total}`,
    question: [
      ...notes,
      `Merchant: ${quoted(facts.merchant, PAYMENT_CARD_TEXT_LIMIT)} on ${facts.site}${facts.platform ? ` through ${facts.platform}` : ''}`,
      ...itemLines(facts),
      `Total: ${total}${terms.recurring ? `, ${recurringCadence(terms.recurring)}` : ''}`,
      ...(method ? [`Pays with: ${quoted(method, PAYMENT_CARD_TEXT_LIMIT)}`] : []),
      ...cardRecipientLines(facts),
      ...(facts.cancellationTerms
        ? [`Cancellation terms: ${quoted(facts.cancellationTerms, MAX_CARD_QUESTION_LENGTH)}`]
        : []),
      `If you approve, I’ll press ${quoted(facts.controlLabel, PAYMENT_CARD_TEXT_LIMIT)}.`,
    ].join('\n'),
  };
}

function paymentSummary(
  facts: PaymentFacts,
  terms: ResolvedPaymentAuthorizationTerms,
  notes: readonly string[] = [],
): string {
  const via = facts.platform ? ` through ${facts.platform}` : '';
  return [
    ...notes,
    ...itemLines(facts),
    terms.recurring
      ? `Repeats ${recurringCadence(terms.recurring)}${via}. Each payment is capped at the checkout total.`
      : `One-time payment${via}. The checkout total is the limit.`,
    ...cardRecipientLines(facts),
    ...(facts.cancellationTerms
      ? [`Cancellation terms: ${quoted(facts.cancellationTerms, MAX_CARD_QUESTION_LENGTH)}`]
      : []),
  ].join('\n');
}

type VerificationStep = PaymentNextAction | 'card_pending' | 'verification_pending';

export function renderExternalStatusCard(input: {
  readonly providerName: string;
  readonly facts: PaymentFacts;
  readonly terms: ResolvedPaymentAuthorizationTerms;
  readonly approvalUrl?: string;
  readonly nextAction?: VerificationStep;
  readonly expiresAt?: string | null;
  readonly notes?: readonly string[];
  readonly clock?: PrincipalClock;
  readonly followUp?: boolean;
}): string {
  const { providerName, facts, terms, nextAction, expiresAt } = input;
  const clock: PrincipalClock = input.clock ?? (() => 'UTC');
  const action = typeof nextAction === 'object' ? nextAction : undefined;
  const link = validatePublicHttpsUrl(action?.actionUrl) ?? validatePublicHttpsUrl(input.approvalUrl);
  const lines: string[] = [];
  if (nextAction) {
    lines.push(
      action
        ? quoted(action.displayMessage, PAYMENT_CARD_TEXT_LIMIT)
        : nextAction === 'card_pending'
          ? `I’m waiting for ${providerName} to issue the card.`
          : `Finish verification in ${providerName}.`,
    );
    if (action && needsNewAuthorization(action)) {
      lines.push('You’ll need to approve a new payment afterward.');
    } else {
      const by = expiresAt ? ` by ${formatLocalTimeWithZone(expiresAt, clock(expiresAt))}` : '';
      lines.push(
        nextAction === 'card_pending'
          ? `If it’s ready${by}, I’ll recheck the order and continue automatically.`
          : `If you finish${by}, I’ll recheck the order and continue automatically.`,
      );
    }
  }
  if (!nextAction || !input.followUp) lines.push(paymentSummary(facts, terms, input.notes));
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

async function editOrWithdrawStatusCard(
  intent: PaymentIntentRow,
  message: string,
  checkPending?: PaymentIntentStore,
): Promise<void> {
  const edit = (statusEdits.get(intent.id) ?? Promise.resolve()).then(async () => {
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

export async function withdrawSettleHoldApprovals(approvals: readonly PendingApproval[]): Promise<void> {
  for (const detached of approvals) {
    let edited = false;
    try {
      edited = await finishApprovalWithdrawal(detached, BROWSER_HOLD_SETTLED_LINE, 'withdrawn');
      // eslint-disable-next-line no-catch-all/no-catch-all -- card edit failure falls back to a principal notice and never aborts settlement
    } catch (error) {
      log.warn('Failed to withdraw settle-hold approval card', {
        approvalId: detached.approval_id,
        error: errMsg(error),
      });
    }
    if (!edited) {
      const notice = detached.title ? `${detached.title}\n${BROWSER_HOLD_SETTLED_LINE}` : BROWSER_HOLD_SETTLED_LINE;
      await sendPrincipalNotice(notice, 'browser-hold-settled').catch((error: unknown) => {
        log.warn('Failed to send fallback principal notice for settled browser hold', {
          approvalId: detached.approval_id,
          error: errMsg(error),
        });
      });
    }
  }
}

async function releaseUnheldAndWake(
  db: DbDriver,
  jobId: string,
  eventId: string,
  waker?: Pick<BrowserExecutionContext, 'wakeWaiters'> | Pick<BrowserQueue, 'wakeWaiters'>,
): Promise<void> {
  const waiting = await new SiteLeaseStore(db).releaseUnheldPurchases(jobId);
  if (waker && waiting.length) await waker.wakeWaiters(waiting, eventId);
}

async function resolveErrandSessionId(db: DbDriver, jobId: string): Promise<string | undefined> {
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await db.get<{ browser_session_id: string | null }>(
      'SELECT browser_session_id FROM gws_ea_browser_errands WHERE id = ?',
      jobId,
    );
    if (errand?.browser_session_id) return errand.browser_session_id;
  }
  return (await new BrowserStore(db).getJob(jobId))?.browser_session_id;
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
    readonly notes?: readonly string[];
    readonly picture?: RequestPicture | null;
  },
  db: DbDriver = getDb(),
): Promise<string | undefined> {
  const session = await getSession(sessionId);
  const approverUserId = await principalApproverUserId();
  if (!session || !approverUserId) return undefined;
  const clock = await loadPrincipalClock();
  const notes = options.notes ?? (intent.change_text ? [intent.change_text] : []);
  const instructions = {
    providerName: provider.displayName,
    facts,
    terms,
    approvalUrl: options.approvalUrl ?? intent.approval_url ?? undefined,
    nextAction: options.nextAction,
    followUp: Boolean(intent.status_card_approval_id),
    expiresAt: intent.expires_at,
    notes,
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
      summary: paymentCard(facts.site, terms, intent.status_card_approval_id ? '' : paymentSummary(facts, terms, notes))
        .question,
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
  const sessionId = options.sessionId ?? (await resolveErrandSessionId(db, intent.job_id));
  const session = sessionId ? await getSession(sessionId) : undefined;
  if (!session) return;
  const sanitized = { ...data };
  delete sanitized.approval_url;
  delete sanitized.action_url;
  delete sanitized.next_action_json;
  try {
    await writeBrowserNotice(
      session,
      options.eventId ?? `browser-payment-${intent.id}-${String(data.status ?? 'settled')}`,
      JSON.stringify({ type: 'browser_purchase_outcome', job: intent.job_id, intent_id: intent.id, ...sanitized }),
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
  return (
    (await db.get<{ found: number }>(
      `SELECT 1 AS found FROM pending_approvals
       WHERE action = ? AND status = 'rejected'
         AND ((? IS NOT NULL AND approval_id = ?) OR json_extract(payload, '$.intentId') = ?) LIMIT 1`,
      BROWSER_PAYMENT_STATUS_ACTION,
      intent.status_card_approval_id,
      intent.status_card_approval_id,
      intent.id,
    )) !== undefined
  );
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
      !(await isJobLive(db, fresh.job_id)) ||
      (await hasPaymentRejection(db, fresh))
    ) {
      return undefined;
    }
    if (fresh.state !== 'approved_ready') {
      if (!(await intentStore.promoteApproved(fresh.id, { authorityId: fresh.id }))) return undefined;
    } else if (!fresh.authority_id) {
      await intentStore.bindAuthority(fresh.id, fresh.id);
    }
    return fresh.id;
  });
  if (promotedId && queue) await enqueueCommit(queue, promotedId);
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
    log.warn('Payment orphan authorization lookup failed', { provider: provider.id, intentId, error: errMsg(error) });
    return { status: 'inconclusive', reason: 'lookup_error' };
  }
}

async function lookupOrphanForAbort(
  provider: BrowserPaymentProvider | undefined,
  intentId: string,
  knownExternalId: string | undefined,
  skipLookup = false,
): Promise<{ externalRequestId?: string; forceRevoking: boolean; lookupInconclusive: boolean }> {
  if (knownExternalId) return { externalRequestId: knownExternalId, forceRevoking: true, lookupInconclusive: false };
  if (skipLookup) return { forceRevoking: false, lookupInconclusive: false };
  const lookup = await resolveOrphanLookup(provider, intentId);
  if (lookup.status === 'found')
    return { externalRequestId: lookup.externalRequestId, forceRevoking: true, lookupInconclusive: false };
  if (lookup.status === 'inconclusive') return { forceRevoking: true, lookupInconclusive: true };
  return { forceRevoking: false, lookupInconclusive: false };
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
  if (!options.skipLeaseRelease)
    await releaseUnheldAndWake(db, aborted.job_id, `payment-revoked-${aborted.id}`, options.queue);
}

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
  if (POST_PRESS_STATES.has(current.state))
    return { cancelled: false, alreadySubmitted: true, reason: 'payment_already_submitted' };
  if (current.state === 'aborted') return { cancelled: true, alreadySubmitted: false };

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
      if (refreshed && POST_PRESS_STATES.has(refreshed.state))
        return { cancelled: false, alreadySubmitted: true, reason: 'payment_already_submitted' };
      return refreshed?.state === 'aborted'
        ? { cancelled: true, alreadySubmitted: false }
        : { cancelled: false, alreadySubmitted: false, reason: 'state_changed' };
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
      await finalizeAbortedRevocation(db, await intentStore.completeRevocation(working.id), options);
      return { cancelled: true, alreadySubmitted: false };
    }
  }

  if (!provider) return { cancelled: false, alreadySubmitted: false, reason: 'provider_unavailable' };
  const principalSettledNotPlaced = working.abort_reason === 'reconciled_not_placed';
  const result = await provider.cancelAuthorization(externalRequestId, { reason: options.reason ?? 'normal' });
  if (!result.ok) {
    logProviderFailure('Payment authorization revocation failed', working.id, working.provider_id, result);
    if (result.detail && ALREADY_SETTLED_RE.test(result.detail)) {
      if (principalSettledNotPlaced) {
        log.warn('Payment provider credential cleanup reported already settled after principal settled not_placed', {
          intentId: working.id,
          provider: working.provider_id,
          detail: result.detail,
        });
        return { cancelled: false, alreadySubmitted: false, reason: 'provider_cleanup_already_settled' };
      }
      await intentStore.markUnconfirmed(working.id);
      return { cancelled: false, alreadySubmitted: true, reason: 'orphan_already_settled' };
    }
    if (result.cause === 'invalid_request' || !result.retryable) {
      const polled = await provider.pollAuthorization(externalRequestId).catch(() => undefined);
      if (
        polled?.ok &&
        (polled.status === 'cancelled' || polled.status === 'declined' || polled.status === 'expired')
      ) {
        await finalizeAbortedRevocation(db, await intentStore.completeRevocation(working.id), options);
        return { cancelled: true, alreadySubmitted: false };
      }
      if (polled?.ok && polled.status === 'approved') {
        if (principalSettledNotPlaced) {
          log.warn('Payment provider credential cleanup still sees approved after principal settled not_placed', {
            intentId: working.id,
            provider: working.provider_id,
          });
          return { cancelled: false, alreadySubmitted: false, reason: 'provider_cleanup_still_approved' };
        }
        await intentStore.markUnconfirmed(working.id);
        return { cancelled: false, alreadySubmitted: true, reason: 'orphan_already_approved_or_issued' };
      }
    }
    return { cancelled: false, alreadySubmitted: false, reason: result.cause };
  }

  if (result.status === 'already_terminal') {
    const polled = await provider.pollAuthorization(externalRequestId).catch(() => undefined);
    if (!(
      polled?.ok === true &&
      (polled.status === 'cancelled' || polled.status === 'declined' || polled.status === 'expired')
    )) {
      if (principalSettledNotPlaced) {
        log.warn(
          'Payment provider credential cleanup inconclusive on already_terminal after principal settled not_placed',
          {
            intentId: working.id,
            provider: working.provider_id,
            polledStatus: polled?.ok ? polled.status : (polled?.cause ?? 'poll_error'),
          },
        );
        return { cancelled: false, alreadySubmitted: false, reason: 'provider_cleanup_unconfirmed' };
      }
      await intentStore.markUnconfirmed(working.id);
      return { cancelled: false, alreadySubmitted: true, reason: 'already_terminal_possibly_settled' };
    }
  }
  await finalizeAbortedRevocation(db, await intentStore.completeRevocation(working.id), options);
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
  return (await reconcileRemotePaymentCancellation(db, intent, intent.job_id, options)).cancelled;
}

export async function cleanErrandPaymentDom(
  errandId: string,
  runtime?: Pick<BrowserExecutionContext['runtime'], 'existingPageForJob' | 'existingPagesForErrand' | 'discardPage'>,
): Promise<boolean> {
  const activeRuntime = runtime ?? orchestratorQueue?.()?.runtime;
  if (!activeRuntime) return true;
  const pages = activeRuntime.existingPagesForErrand
    ? activeRuntime.existingPagesForErrand(errandId)
    : (() => {
        const single = activeRuntime.existingPageForJob?.(errandId);
        return single ? [single] : [];
      })();
  let allClean = true;
  for (const page of pages) {
    if (page.isClosed()) continue;
    const ok = await cleanErrandPaymentDomOnPage(page, () => discardSecretPage(activeRuntime, errandId, page));
    if (!ok) allClean = false;
  }
  return allClean;
}

export interface StartPaymentIntentOptions {
  readonly changeText?: string;
  /** What the card must say besides the terms, such as a total that could not be read back. */
  readonly notes?: readonly string[];
  readonly picture?: RequestPicture | null;
  /** The principal approved this booking with its watch, so no second card is asked for. */
  readonly approvedByWatch?: true;
}

export function cardNotes(options: StartPaymentIntentOptions): readonly string[] {
  return [...(options.changeText ? [options.changeText] : []), ...(options.notes ?? [])];
}

export interface StartPaymentIntentHooks {
  readonly requestHostCardApproval: (
    context: BrowserExecutionContext,
    facts: PaymentFacts,
    intent: PaymentIntentRow,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
  readonly executeAuthorizedPurchase: (
    context: BrowserExecutionContext,
    intentId: string,
    options?: { readonly alreadyReviewed?: boolean },
  ) => Promise<Record<string, unknown>>;
  readonly enqueueCommit: (queue: BrowserQueue, intentId: string) => Promise<void>;
}

export async function startPaymentIntent(
  context: BrowserExecutionContext,
  charge: PaymentFacts,
  surface: BoundPaymentSurface,
  hooks: StartPaymentIntentHooks,
  options: StartPaymentIntentOptions = {},
): Promise<Record<string, unknown>> {
  const cardRecipient =
    surface.kind === 'card_form' ? unlistedCardRecipient(surface.allowedDestinationSites, charge.site) : undefined;
  const facts: PaymentFacts = { ...charge, ...(cardRecipient ? { cardRecipient } : {}) };
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  if (await intentStore.hasUnconfirmedOnSite(facts.site))
    return { status: 'waiting_on_earlier', site: facts.site, repeat_safe: true };
  const resolved =
    surface.kind === 'on_file'
      ? { status: 'available' as const, provider: onFilePaymentProvider }
      : await resolveActivePaymentProvider();
  const terms = resolvedPaymentTerms(facts);
  if (resolved.status !== 'available' || !terms)
    return { status: 'card_needed', site: facts.site, detail: PAY_MESSAGES.noCardProvider, repeat_safe: true };
  const provider = resolved.provider;

  const external = provider.approvalMode === 'external';
  const preview = external
    ? paymentCard(facts.site, terms, paymentSummary(facts, terms, cardNotes(options)))
    : renderHostPaymentCard(facts, terms, cardNotes(options));
  const cardLimit = external ? PAYMENT_CARD_LIMIT - PROVIDER_STEP_RESERVE : PAYMENT_CARD_LIMIT;
  if (cardQuestionTooLong(preview.title, preview.question, cardLimit)) {
    return {
      status: 'facts_incomplete',
      missing: ['Checkout terms are too long to show in full.'],
      repeat_safe: false,
    };
  }

  const identityContext = (await db.hasTable('gws_ea_browser_errands'))
    ? (await new ErrandControlCoordinator(db).getErrand(context.job.id))?.identity_context
    : undefined;
  await new SiteLeaseStore(db).holdForPurchase(context.job.id, facts.site, identityContext ?? 'principal');

  const claimInput = {
    id: `payintent-${randomUUID()}`,
    jobId: context.job.id,
    requestId: context.request.id,
    site: facts.site,
    providerId: provider.id,
    instrumentKind: instrumentFor(surface),
    factsJson: JSON.stringify(facts),
    boundsJson: '{}',
    surfaceJson: JSON.stringify(surface),
    changeText: options.changeText,
    expiresAt: new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
  };
  const claimed =
    provider.approvalMode === 'host_card'
      ? await intentStore.claimHostCardAwaitingApproval(claimInput, {
          maxChangedReplacements: MAX_PAYMENT_CHANGED_INTENTS,
        })
      : await intentStore.claimCreating(claimInput, { maxChangedReplacements: MAX_PAYMENT_CHANGED_INTENTS });
  if (!claimed.ok) {
    return claimed.reason === 'change_cap_reached'
      ? {
          status: 'checkout_changing',
          message: options.changeText ?? 'The checkout kept changing before payment could complete.',
          repeat_safe: false,
        }
      : { status: 'withdrawn', reason: claimed.reason, repeat_safe: false };
  }
  if (options.approvedByWatch) {
    await intentStore.promoteApproved(claimed.intent.id, { authorityId: claimed.intent.id });
    return hooks.executeAuthorizedPurchase(context, claimed.intent.id, { alreadyReviewed: true });
  }
  if (provider.approvalMode === 'host_card')
    return hooks.requestHostCardApproval(context, facts, claimed.intent, options);

  let finishedIntentId = claimed.intent.id;
  try {
    const created = await provider.createAuthorization(
      buildAuthorizationRequest(claimed.intent.id, claimed.intent.idempotency_key, facts, surface, terms),
    );
    if (!created.ok) {
      logProviderFailure('Payment authorization create failed', claimed.intent.id, provider.id, created);
      if (created.externalRequestId || !reachedNoRequest(created.cause)) {
        const orphan = await lookupOrphanForAbort(provider, claimed.intent.id, created.externalRequestId);
        const moved = await intentStore.abortToRevokingOrAborted(
          claimed.intent.id,
          ['creating'],
          created.cause,
          orphan,
        );
        if (moved?.state === 'revoking' && !orphan.lookupInconclusive)
          await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
      } else {
        await intentStore.finishCreate(claimed.intent.id, { outcome: 'failed', reason: created.cause });
      }
      await releaseUnheldAndWake(db, context.job.id, `payment-create-failed-${claimed.intent.id}`, context);
      return created.cause === 'unavailable' || created.cause === 'auth_refused'
        ? {
            status: 'card_needed',
            site: facts.site,
            reason: created.cause,
            detail: PAY_MESSAGES.noCardProvider,
            repeat_safe: true,
          }
        : { status: 'payment_declined', provider: provider.displayName, reason: created.cause, repeat_safe: false };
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
    if (!finished.ok) return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
    const intent = finished.intent;
    finishedIntentId = intent.id;

    if (intent.state === 'revoking') {
      await revokeIntentInProvider(db, intent, { queue: orchestratorQueue?.() });
      return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
    }
    if (intent.state === 'aborted') {
      await releaseUnheldAndWake(db, context.job.id, `payment-aborted-${intent.id}`, context);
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
        notes: cardNotes(options),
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
        const cur = await intentStore.get(intent.id);
        if (
          cur &&
          (cur.state === 'approved_ready' ||
            cur.state === 'issuing' ||
            cur.state === 'committing' ||
            cur.state === 'committed')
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
      if (moved.state === 'revoking') await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
      else await releaseUnheldAndWake(db, context.job.id, `payment-card-failed-${intent.id}`, context);
      return { status: 'withdrawn', reason: 'card_delivery_failed', repeat_safe: false };
    }
    return {
      status: intent.state === 'requires_action' ? 'requires_action' : 'awaiting_external_approval',
      provider: provider.displayName,
      site: facts.site,
      repeat_safe: false,
    };
  } catch (error) {
    const cur = await intentStore.get(finishedIntentId).catch(() => undefined);
    if (
      cur &&
      (cur.state === 'creating' ||
        cur.state === 'awaiting_approval' ||
        cur.state === 'requires_action' ||
        cur.state === 'approved_ready')
    ) {
      const orphan = await lookupOrphanForAbort(
        provider,
        cur.id,
        cur.external_request_id ?? undefined,
        cur.state !== 'creating',
      );
      const moved = await intentStore
        .abortToRevokingOrAborted(
          cur.id,
          ['creating', 'awaiting_approval', 'requires_action', 'approved_ready'],
          'create_error',
          orphan,
        )
        .catch(() => undefined);
      if (moved?.state === 'revoking')
        await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() }).catch(() => undefined);
      await releaseUnheldAndWake(db, context.job.id, `payment-create-error-${cur.id}`, context).catch(() => undefined);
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
    const frameOrigin = URL.canParse(frameUrl) ? new URL(frameUrl).origin : undefined;
    if (
      registrableSite(frameUrl) !== facts.site.toLowerCase() &&
      registrableSite(frameUrl) !== facts.platform &&
      (expectedOrigin === undefined || frameOrigin !== expectedOrigin)
    )
      continue;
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
  | ({ readonly ok: true } & TotalReading)
  | {
      readonly ok: false;
      readonly kind:
        'denied' | 'state_changed' | 'not_actionable' | 'veto' | 'unavailable' | 'not_a_checkout' | 'drift';
      readonly reason: string;
      readonly detail: string;
    };

/** Controls no purchase approval should press: they lead elsewhere, or change the account instead of buying. */
const NOT_A_CHECKOUT: ReadonlySet<ObservedActionKind> = new Set<ObservedActionKind>([
  'browse_or_filter',
  'form_fill_or_select',
  'login_or_auth',
  'delete_or_cancel',
  'account_or_security_change',
  'download_or_upload',
]);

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
  const compositorPage = await input.context.runtime
    .compositorPage?.(input.errand.identity_context === 'assistant' ? 'assistant' : 'principal')
    .catch(() => undefined);
  const review = () =>
    verifyBrowserActionAlignment({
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
      skipClickCheck: true,
      ...(compositorPage ? { compositorPage } : {}),
      ...(input.judgeModel ? { evaluateJudge: input.judgeModel } : {}),
      signal: input.context.signal,
    });
  let judged = await review();
  if (judged.status === 'unavailable') judged = await review();
  if (judged.status === 'allow' && judged.witness) await judged.witness.dispose().catch(() => undefined);
  if (judged.status === 'denied') return { ok: false, kind: 'denied', reason: judged.reason, detail: judged.detail };
  if (judged.status === 'cancelled_by_state_change') {
    return {
      ok: false,
      kind: 'state_changed',
      reason: judged.reason,
      detail: `Checkout verification stopped because errand state changed (${judged.reason}).`,
    };
  }
  if (judged.status === 'not_actionable')
    return { ok: false, kind: 'not_actionable', reason: judged.reason, detail: judged.detail };
  if (judged.status === 'veto' || judged.status === 'halted_repeated_veto') {
    return {
      ok: false,
      kind: 'veto',
      reason: judged.reason || 'judge_veto',
      detail: PAY_MESSAGES.judgeVetoDetail(judged.reason || PAY_MESSAGES.judgeVetoFallback),
    };
  }
  const verdict = 'verdict' in judged ? judged.verdict : undefined;
  if (!verdict) {
    return { ok: false, kind: 'unavailable', reason: 'judge_unavailable', detail: PAY_MESSAGES.judgeUnavailable };
  }
  if (NOT_A_CHECKOUT.has(verdict.observed_action)) {
    return {
      ok: false,
      kind: 'not_a_checkout',
      reason: 'not_a_checkout',
      detail: PAY_MESSAGES.notACheckoutAction(verdict.observed_action.replaceAll('_', ' ')),
    };
  }
  const terms = checkPaymentVerdictAlignment(verdict, input.expectedTerms, await readCheckoutText(input.page));
  return terms.ok ? terms : { ok: false, kind: 'drift', reason: terms.reason, detail: terms.detail };
}

async function readCheckoutText(page: Page): Promise<string> {
  const site = registrableSite(page.url());
  const texts = await Promise.all(
    page
      .frames()
      .filter((frame) => registrableSite(frame.url()) === site)
      .map((frame) =>
        bounded(frame.evaluate('document.body ? document.body.innerText.slice(0, 50000) : ""')).catch(() => ''),
      ),
  );
  return texts.filter((text): text is string => typeof text === 'string').join('\n');
}

/** The charge as the judge compares it with the page. */
export function declaredPaymentFacts(
  facts: Pick<
    PaymentFacts,
    'merchant' | 'site' | 'currency' | 'totalMinor' | 'items' | 'cancellationTerms' | 'paymentEntry'
  >,
): Record<string, unknown> {
  const { paymentMethod, recurring } = facts.paymentEntry ?? {};
  return {
    merchant: facts.merchant,
    site: facts.site,
    total: `${formatMoney(facts.totalMinor, facts.currency)} ${facts.currency}`,
    total_minor: facts.totalMinor,
    currency: facts.currency,
    items: facts.items,
    ...(paymentMethod ? { payment_method: paymentMethod } : {}),
    ...(recurring ? { recurring: recurringCadence(recurring) } : {}),
    ...(facts.cancellationTerms ? { cancellation_terms: facts.cancellationTerms } : {}),
  };
}

export async function verifyCheckoutBeforePaymentCommit(
  context: BrowserExecutionContext,
  page: Page,
  intent: PaymentIntentRow,
  approvedFacts: PaymentFacts,
  options: { readonly alreadyReviewed?: boolean; readonly judgeModel?: JudgeEvaluateFn },
): Promise<PostApprovalVerifyResult | PostApprovalVerifyFailure> {
  const db = context.store.db;
  const coordinator = (await db.hasTable('gws_ea_browser_errands')) ? new ErrandControlCoordinator(db) : undefined;
  const errand = coordinator ? await coordinator.getErrand(context.job.id) : undefined;
  if (coordinator && errand) {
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
    if (!digest)
      return {
        ok: false,
        status: 'checkout_lapsed',
        reason: 'submit_control_detached',
        detail: 'The approved payment submit control detached before verification.',
      };
    if (approvedFacts.pinnedTargetDigest && approvedFacts.pinnedTargetDigest.digest !== digest.digest) {
      return {
        ok: false,
        status: 'checkout_changed',
        reason: 'target_drifted',
        detail: 'Submit control changed or navigated during approval wait.',
      };
    }
    const surface: BoundPaymentSurface | undefined =
      intent.instrument_kind === 'on_file'
        ? { kind: 'on_file' }
        : await inspectPaymentSurface(page, located.element, {
            checkoutSite: approvedFacts.site,
            allowSteeringToken: intent.instrument_kind === 'steering_token',
          });
    if (!surface)
      return {
        ok: false,
        status: 'checkout_lapsed',
        reason: 'payment_surface_unavailable',
        detail: 'The checkout no longer shows one complete payment form.',
      };
    if (surface.kind === 'card_form') {
      const approved = JSON.parse(intent.surface_json) as BoundPaymentSurface;
      const approvedSites = approved.kind === 'card_form' ? approved.allowedDestinationSites : [];
      if (surface.allowedDestinationSites.some((site) => !approvedSites.includes(site))) {
        return {
          ok: false,
          status: 'checkout_changed',
          reason: 'card_recipient_changed',
          detail: 'The card would now go to a different company than the one approved.',
        };
      }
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
    if (coordinator && errand && !options.alreadyReviewed) {
      const aligned = await verifyPaymentCheckoutAlignment({
        context,
        coordinator,
        errand,
        expectedEpoch: approvedFacts.controlEpoch ?? errand.control_epoch,
        actor: 'payment_commit',
        page,
        ...(approvedFacts.targetRef ? { targetRef: approvedFacts.targetRef.ref } : {}),
        confirmedByPrincipal: true,
        declaredPayment: {
          phase: 'post_approval_verify',
          intent_id: intent.id,
          ...declaredPaymentFacts(approvedFacts),
        },
        expectedTerms: {
          currency: approvedFacts.currency,
          totalMinor: approvedFacts.totalMinor,
          recurring: terms?.recurring,
        },
        ...(options.judgeModel ? { judgeModel: options.judgeModel } : {}),
      });
      if (!aligned.ok) {
        const status =
          aligned.kind === 'denied'
            ? aligned.reason === 'spend_forbidden' || aligned.reason === 'effect_outcome_unknown'
              ? 'stopped'
              : 'withdrawn'
            : aligned.kind === 'state_changed'
              ? 'withdrawn'
              : aligned.kind === 'not_actionable' || aligned.kind === 'unavailable'
                ? 'checkout_lapsed'
                : 'checkout_changed';
        return { ok: false, status, reason: aligned.reason, detail: aligned.detail };
      }
      if (
        aligned.higherTotalMinor !== undefined &&
        aligned.higherTotalMinor > Math.max(approvedFacts.totalMinor, approvedFacts.higherTotalMinor ?? 0)
      ) {
        return {
          ok: false,
          status: 'checkout_changed',
          reason: 'total_increased',
          detail: `The page now shows a higher total, ${formatMoney(aligned.higherTotalMinor, approvedFacts.currency)} ${approvedFacts.currency}.`,
        };
      }
      if (!aligned.totalVerified && !approvedFacts.totalUnverified) {
        return {
          ok: false,
          status: 'checkout_changed',
          reason: 'total_unreadable',
          detail: 'The approved total no longer shows on the page.',
        };
      }
    }
    returnedHandle = true;
    return { ok: true, press: located.element, surface, digest };
  } finally {
    if (!returnedHandle) await located.element.dispose().catch(() => undefined);
  }
}

export interface ExecuteProviderCommitHelpers {
  readonly verifyCheckout?: (
    context: BrowserExecutionContext,
    page: Page,
    intent: PaymentIntentRow,
    approvedFacts: PaymentFacts,
  ) => Promise<PostApprovalVerifyResult | PostApprovalVerifyFailure>;
  readonly startReplacement?: (
    context: BrowserExecutionContext,
    facts: PaymentFacts,
    surface: BoundPaymentSurface,
    options: StartPaymentIntentOptions,
  ) => Promise<Record<string, unknown>>;
  readonly judgeModel?: JudgeEvaluateFn;
  /** This same request just reviewed the page, so it is not reviewed twice before the press. */
  readonly alreadyReviewed?: boolean;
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
    readonly recurring?: PaymentRecurringTerms;
  },
): Promise<boolean> {
  const { watchId, errandId, attemptId, requestId, expectedSite, recurring } = input;
  if (!watchId || !(await db.hasTable('gws_ea_browser_watch_claims'))) return true;
  if (recurring) return false;
  if (await db.hasTable('gws_ea_browser_watches')) {
    const w = await db.get<{
      job_id: string;
      site: string;
      status: string;
      on_match: string;
      approval_id: string | null;
      approval_finished_at: string | null;
    }>(
      'SELECT job_id, site, status, on_match, approval_id, approval_finished_at FROM gws_ea_browser_watches WHERE id = ?',
      watchId,
    );
    if (
      !w ||
      w.job_id !== errandId ||
      w.site.toLowerCase() !== expectedSite.toLowerCase() ||
      w.on_match !== 'wake_to_book' ||
      w.approval_id === null ||
      w.approval_finished_at === null ||
      (w.status !== 'armed' && w.status !== 'triggered' && w.status !== 'preparing' && w.status !== 'booking')
    ) {
      return false;
    }
  }
  const now = new Date().toISOString();
  const existing = await db.get<{ state: string }>(
    'SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?',
    watchId,
  );
  if (!existing) {
    await db.run(
      "INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at) VALUES (?, ?, 'committing', ?, ?, ?, ?)",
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
  return (
    (
      await db.run(
        "UPDATE gws_ea_browser_watch_claims SET state = 'committing', attempt_id = ?, request_id = ?, commit_started_at = ?, updated_at = ? WHERE watch_id = ? AND state = 'available'",
        attemptId,
        requestId,
        now,
        now,
        watchId,
      )
    ).changes > 0
  );
}

export async function settleWatchClaim(
  db: DbDriver,
  watchId: string | undefined,
  attemptId: string,
  nextState: 'available' | 'booked' | 'unknown',
): Promise<void> {
  if (!watchId || !(await db.hasTable('gws_ea_browser_watch_claims'))) return;
  await db.run(
    'UPDATE gws_ea_browser_watch_claims SET state = ?, updated_at = ? WHERE watch_id = ? AND attempt_id = ?',
    nextState,
    new Date().toISOString(),
    watchId,
    attemptId,
  );
}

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
  const lapsed = (): Record<string, unknown> => ({ status: 'checkout_lapsed', repeat_safe: true });

  const finishAbort = async (moved: PaymentIntentRow | undefined): Promise<void> => {
    if (moved?.state === 'revoking') await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.() });
    else if (moved) await editOrWithdrawStatusCard(moved, 'Payment cancelled.');
    await releaseUnheldAndWake(db, context.job.id, `payment-abort-${intent.id}`, context);
  };

  const abortPreCommit = async (
    expectedStates: readonly PaymentIntentRow['state'][],
    reason: string,
    outcome: Record<string, unknown>,
    abortOptions: { readonly externalRequestId?: string; readonly forceRevoking?: boolean } = {},
  ): Promise<Record<string, unknown>> => {
    await finishAbort(await intentStore.abortToRevokingOrAborted(intent.id, expectedStates, reason, abortOptions));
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
  let releaseDialogs: (() => void) | undefined;
  let declinedQuestion: string | undefined;
  let beginCommitted = false;
  let pressAttempted = false;
  let settled = false;
  let watchClaimed = false;

  const clearActiveSecrets = async (swallowErrors = false): Promise<boolean> => {
    let ok = true;
    if (registeredSecrets.length > 0) {
      const cvcId =
        activeSurface.kind === 'card_form'
          ? activeSurface.fields.find((f) => f.role === 'cvc')?.backendNodeId
          : undefined;
      const settling = settleFilledPaymentSecrets(
        page,
        activeSurface,
        registeredSecrets,
        () => discardSecretPage(context.runtime, context.job.id, page),
        {
          ...(activeSurface.kind === 'card_form' ? { writtenFields, preExistingCvcNodes, checkoutFrameLoaders } : {}),
          ...(activeCvc && cvcId !== undefined && writtenFields.has(cvcId) ? { cvcValue: activeCvc } : {}),
        },
      );
      ok = await (swallowErrors ? settling.catch(() => false) : settling);
      if (ok) {
        registeredSecrets = [];
        activeCvc = undefined;
        preExistingCvcNodes = [];
        checkoutFrameLoaders = new Map();
      }
    }
    if (ok) {
      releaseHold?.();
      releaseHold = undefined;
    }
    return ok;
  };

  // Recorded before the page is cleared or closed: either can stop its Chrome, and recovery reads an attempt still
  // `committing` as one that may have charged.
  const notPlaced = async (reason: string): Promise<Record<string, unknown>> => {
    const moved = await intentStore.abortToRevokingOrAborted(intent.id, ['committing'], reason);
    if (watchClaimed) {
      await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'available');
      watchClaimed = false;
    }
    settled = true;
    if (reason === 'focus_hijacked') await discardSecretPage(context.runtime, context.job.id, page);
    await clearActiveSecrets(true);
    await finishAbort(moved);
    return { status: 'not_placed', reason, attempt_id: intent.id, repeat_safe: false };
  };

  const settleUnconfirmed = async (status?: 'merchant_reported_paid'): Promise<Record<string, unknown>> => {
    await intentStore.markUnconfirmed(intent.id);
    if (watchClaimed) await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'unknown');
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
        .catch((err: unknown) =>
          log.warn('Failed to mark errand effect_state unknown after unconfirmed payment', {
            intentId: intent.id,
            errandId: context.job.id,
            error: errMsg(err),
          }),
        );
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
      log.warn('Post-unconfirm payment cleanup failed', { intentId: intent.id, error: errMsg(cleanupError) });
    }
    return {
      status: status ?? 'unconfirmed',
      attempt_id: intent.id,
      site: approvedFacts.site,
      detail: PAY_MESSAGES.unconfirmedDetail,
      // The site wanted more than the approved charge, so the host answered no.
      ...(declinedQuestion ? { declined_question: declinedQuestion } : {}),
      repeat_safe: false,
    };
  };

  try {
    if (intent.expires_at && intent.expires_at <= new Date().toISOString()) {
      return await abortPreCommit(['approved_ready'], 'expired', { status: 'expired', repeat_safe: false });
    }
    const verified = helpers.verifyCheckout
      ? await helpers.verifyCheckout(context, page, intent, approvedFacts)
      : await verifyCheckoutBeforePaymentCommit(context, page, intent, approvedFacts, {
          ...(helpers.alreadyReviewed ? { alreadyReviewed: true } : {}),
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
      if (!terms)
        return await abortPreCommit(['issuing'], 'terms_unavailable', {
          status: 'card_needed',
          site: approvedFacts.site,
          repeat_safe: true,
        });
      const created = await provider.createAuthorization(
        buildAuthorizationRequest(issuing.id, issuing.idempotency_key, approvedFacts, activeSurface, terms),
      );
      if (!created.ok) {
        logProviderFailure('Payment authorization create failed', issuing.id, provider.id, created);
        const orphan = await lookupOrphanForAbort(
          provider,
          issuing.id,
          created.externalRequestId,
          reachedNoRequest(created.cause),
        );
        return await abortPreCommit(
          ['issuing'],
          created.cause,
          { status: 'payment_declined', provider: provider.displayName, reason: created.cause, repeat_safe: false },
          orphan,
        );
      }
      externalRequestId = created.externalRequestId;
      await intentStore.recordExternalRequestIdInIssuing(issuing.id, externalRequestId, created.expiresAt);
    }

    const assertIssuingActive = async (): Promise<void> => {
      const current = await intentStore.get(issuing.id);
      if (current?.state !== 'issuing' || current.cancel_requested === 1 || (await hasPaymentRejection(db, current)))
        throw new PaymentCommitAbortError('cancelled');
      if (current.expires_at && current.expires_at <= new Date().toISOString())
        throw new PaymentCommitAbortError('expired');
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
          if (!retry.ok && retry.cause !== 'requires_action')
            logProviderFailure('Payment credential issue failed', issuing.id, provider.id, retry);
          if (!retry.ok || retry.credential.kind !== 'steering_token') break;
          credential = retry.credential;
        }
        const lpt = { lpt: credential.token };
        releaseHold = await holdOnPaymentDestinations(guard, STRIPE_LPT_SITES, paymentSecretValues(lpt), {
          checkoutSite: approvedFacts.site,
        });
        registeredSecrets = await registerPagePaymentSecrets(page, lpt);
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
        const revoked =
          moved?.state === 'revoking'
            ? await revokeIntentInProvider(db, moved, { queue: orchestratorQueue?.(), skipLeaseRelease: true })
            : true;
        if (revoked && helpers.startReplacement) {
          const fallbackSurface = await inspectPaymentSurface(page, press, {
            checkoutSite: approvedFacts.site,
            allowSteeringToken: false,
          });
          if (fallbackSurface?.kind === 'card_form') {
            const recurring = approvedFacts.paymentEntry?.recurring;
            const replacement = await helpers.startReplacement(
              context,
              {
                ...approvedFacts,
                paymentEntry: { kind: 'card_form', ...(recurring ? { recurring } : {}) },
              },
              fallbackSurface,
              {
                changeText: `Instant checkout didn’t work. I cancelled the first request. This one uses a card from ${provider.displayName}.`,
              },
            );
            await releaseUnheldAndWake(db, context.job.id, `payment-replace-settled-${intent.id}`, context);
            return replacement;
          }
        }
        await releaseUnheldAndWake(db, context.job.id, `payment-lpt-failed-${issuing.id}`, context);
        return { status: 'lpt_exchange_failed', repeat_safe: false };
      }
    }

    if (issuing.approval_mode === 'external' && issuing.status_card_approval_id) {
      await editOrWithdrawStatusCard(issuing, `Approved in ${provider.displayName}. I’m checking out…`);
    }
    const baseline = await readPaymentBaseline(page, approvedFacts);
    const { confirmations: beforeConfirmations, progress: beforePayment } = baseline;

    // Held before the commit is claimed: a wait cut short here leaves an attempt that placed nothing.
    if (credential.kind === 'card' && activeSurface.kind === 'card_form') {
      const card = { pan: credential.pan };
      releaseHold = await holdOnPaymentDestinations(
        guard,
        new Set(activeSurface.allowedDestinationSites),
        paymentSecretValues(card),
        { checkoutSite: approvedFacts.site, cvcValue: credential.cvc },
      );
      registeredSecrets = await registerPagePaymentSecrets(page, card);
      activeCvc = credential.cvc;
      await context.assertActive();
    }

    await db.transaction(async () => {
      if (
        (await hasPaymentRejection(db, issuing)) ||
        !(await new PaymentIntentStore(db).markCommittingInTx(issuing.id))
      ) {
        throw new PaymentCommitAbortError('cancelled');
      }
      if (approvedFacts.watchId) {
        if (
          !(await claimWatchBookingInTx(db, {
            errandId: context.job.id,
            watchId: approvedFacts.watchId,
            attemptId: issuing.id,
            requestId: context.request.id,
            expectedSite: approvedFacts.site,
            ...(approvedFacts.paymentEntry?.recurring ? { recurring: approvedFacts.paymentEntry.recurring } : {}),
          }))
        ) {
          throw new PaymentCommitAbortError('cancelled', 'watch_spent');
        }
        watchClaimed = true;
      }
    });
    beginCommitted = true;

    const allowedPressSites = new Set<string>([
      approvedFacts.site,
      ...(approvedFacts.platform ? [approvedFacts.platform] : []),
    ]);
    if (credential.kind === 'card') {
      if (activeSurface.kind !== 'card_form') return await notPlaced('surface_changed');
      for (const site of activeSurface.allowedDestinationSites) allowedPressSites.add(site);
      preExistingCvcNodes = [];
      checkoutFrameLoaders = new Map();
      const fillResult = await fillNativePaymentGroup(page, activeSurface, credential, context.assertActive, {
        writtenFields,
        preExistingCvcNodes,
        checkoutFrameLoaders,
      });
      if (fillResult !== 'filled')
        return await notPlaced(fillResult === 'focus_hijacked' ? 'focus_hijacked' : 'fill_failed');
    } else if (credential.kind === 'steering_token') {
      for (const site of STRIPE_LPT_SITES) allowedPressSites.add(site);
    }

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
          if (
            await press.evaluate((node) => (node as unknown as { isConnected: boolean }).isConnected).catch(() => false)
          )
            throw error;
        }
        if (Date.now() >= settleBy) return await notPlaced('press_disabled');
      }
    }

    const approvedControl = press;
    // The approval covers one charge, so it also answers a site that asks, once, whether to go ahead with it.
    let answeredOk = false;
    releaseDialogs = await attachModalController(page).answerDialogs(({ type, message }) => {
      const goesAhead =
        !answeredOk &&
        pressAttempted &&
        type === 'confirm' &&
        asksOnlyForCharge(message, {
          totalMinor: approvedFacts.totalMinor,
          currency: approvedFacts.currency,
          recurring: approvedFacts.paymentEntry?.recurring,
        });
      if (goesAhead) answeredOk = true;
      const accept = goesAhead || type === 'alert' || type === 'beforeunload';
      if (!accept) declinedQuestion ??= redactPageText(page, message).slice(0, 500);
      return accept;
    });
    await guard.runWithPolicy(
      {
        async beforeNavigate(url) {
          const site = url.href.startsWith('https://') ? registrableSite(url.href) : undefined;
          // With nothing filled there is no secret to keep from a site, and the bank's own check may be anywhere.
          return site && (credential.kind === 'on_file' || allowedPressSites.has(site)) ? 'allow' : 'deny';
        },
      },
      async () => {
        await context.assertActive();
        if (registrableSite(page.url()) !== approvedFacts.site.toLowerCase())
          throw new PaymentCommitAbortError('site_changed');
        await context.markCommitStarted();
        pressAttempted = true;
        await settleAfterAction(
          page,
          () => clickControl(approvedControl, { timeout: Math.max(1, Math.min(5_000, context.remaining())) }),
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

    const currentExternalRequestId = externalRequestId;
    const result = await waitForPaymentResult(
      context,
      page,
      approvedFacts,
      beforePayment,
      async (confirmations, notices) => {
        if (!baseline.complete) return undefined;
        const fresh = confirmations.find((entry) => {
          if (beforeConfirmations.has(entry.reference)) return false;
          if (isBaselineCoveredConfirmation(baseline, entry, confirmations)) return true;
          const sameFrameCount = confirmations.filter((candidate) => isSameConfirmationFrame(candidate, entry)).length;
          const sameSourceCount = confirmations.filter((candidate) => candidate.source === entry.source).length;
          const snippet = entry.recordText ?? (confirmations.length === 1 ? entry.summary : '');
          const recordScope =
            sameFrameCount === 1 && sameSourceCount === 1
              ? `${entry.reference} ${entry.source} ${snippet}`
              : `${entry.reference} ${entry.recordText ?? ''}`;
          return (
            recordScope.includes(intent.id) ||
            (Boolean(currentExternalRequestId) && recordScope.includes(currentExternalRequestId)) ||
            recordScope.includes(intent.idempotency_key)
          );
        });
        const notice = notices.find(({ line }) => !baseline.notices.has(line));
        return fresh
          ? {
              reference: fresh.reference,
              evidence: { source: fresh.source, reference: fresh.reference, summary: fresh.summary },
              outcome: {
                status: 'placed',
                order_number: fresh.reference,
                evidence: { source: fresh.source, reference: fresh.reference },
                repeat_safe: false,
              },
            }
          : notice
            ? {
                evidence: { source: notice.source, summary: notice.line },
                outcome: { status: 'placed', evidence: notice, repeat_safe: false },
              }
            : undefined;
      },
    );

    if (result.kind === 'placed') {
      const { placed } = result;
      settled = true;
      if (watchClaimed) await settleWatchClaim(db, approvedFacts.watchId, intent.id, 'booked');
      try {
        const committed = await intentStore.markCommitted(intent.id);
        if (await db.hasTable('gws_ea_browser_errands')) {
          const proofResult = await new ErrandControlCoordinator(db)
            .recordIndependentEffectProof(
              context.job.id,
              {
                intentId: intent.id,
                ...placed.evidence,
              },
              new Date(),
              { allowFromNone: true },
            )
            .catch((err: unknown) => {
              log.warn('Failed to record independent effect proof after payment commit', {
                intentId: intent.id,
                errandId: context.job.id,
                error: errMsg(err),
              });
              return undefined;
            });
          if (proofResult?.ok) {
            await withdrawSettleHoldApprovals(proofResult.withdrawnSettleApprovals ?? []);
          }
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
          error: errMsg(cleanupError),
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
        log.warn('Post-decline payment cleanup failed', { intentId: intent.id, error: errMsg(cleanupError) });
        return declineOutcome;
      }
    }

    settled = true;
    return await settleUnconfirmed(result.kind === 'merchant_reported_paid' ? result.kind : undefined);
  } catch (error) {
    if (!settled && beginCommitted && !pressAttempted)
      return await notPlaced(error instanceof PaymentCommitAbortError ? error.reason : 'pre_press_error');
    await clearActiveSecrets(true);
    if (!settled && beginCommitted) {
      settled = true;
      return await settleUnconfirmed();
    }
    if (!beginCommitted && error instanceof PaymentCommitAbortError) {
      if (error.reason === 'expired')
        return await abortPreCommit(['issuing', 'approved_ready'], 'expired', {
          status: 'expired',
          repeat_safe: false,
        });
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
      const orphan = await lookupOrphanForAbort(provider, intent.id, externalRequestId ?? undefined);
      await abortPreCommit(
        ['issuing', 'approved_ready'],
        'commit_error',
        { status: 'withdrawn', reason: 'commit_error', repeat_safe: false },
        orphan,
      );
    }
    throw error;
  } finally {
    releaseDialogs?.();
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
  const facts = parseStoredPaymentFacts(reconciled.facts_json);
  if (facts?.watchId) {
    if (reconciled.state === 'committed') {
      await settleWatchClaim(db, facts.watchId, reconciled.id, 'booked');
    } else if (reconciled.state === 'revoking' || reconciled.state === 'aborted') {
      await settleWatchClaim(db, facts.watchId, reconciled.id, 'available');
    }
  }
  if (reconciled.state === 'revoking') {
    const activeQueue = queue ?? orchestratorQueue?.();
    const revoked = await revokeIntentInProvider(db, reconciled, { queue: activeQueue });
    if (!revoked) {
      await releaseUnheldAndWake(db, reconciled.job_id, `payment-reconciled-${reconciled.id}`, activeQueue);
    }
  } else if (reconciled.state === 'aborted')
    await finalizeAbortedRevocation(db, reconciled, { queue: queue ?? orchestratorQueue?.() });
  else if (reconciled.state === 'committed') await editOrWithdrawStatusCard(reconciled, 'Order confirmed.');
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
    if (moved.state === 'revoking') await revokeIntentInProvider(db, moved, { queue, skipStatusCardUpdate: true });
    else await releaseUnheldAndWake(db, moved.job_id, `payment-requires-action-restart-${moved.id}`, queue);
    return {
      status: 'requires_action_restart',
      provider: provider.displayName,
      site: moved.site,
      resolution: action.resolution,
      repeat_safe: true,
    };
  }
  await refreshVerificationCard(db, transition.intent, provider, step);
  return {
    status: 'requires_action',
    provider: provider.displayName,
    site: transition.intent.site,
    repeat_safe: false,
  };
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
  )
    return;
  const sessionId = await resolveErrandSessionId(db, waiting.job_id);
  const facts = parseStoredPaymentFacts(waiting.facts_json);
  const terms = facts ? resolvedPaymentTerms(facts) : undefined;
  if (sessionId && facts && terms)
    await postExternalStatusCard(sessionId, waiting, provider, facts, terms, { nextAction }, db);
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

  for (const ready of await intentStore.listApprovedReady()) {
    if (stopped()) break;
    try {
      await promoteExternalIntentToCommit(db, queue, ready, enqueueCommit);
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing recovery promotion must not starve remaining intents
    } catch (error) {
      log.warn('Approved payment intent promotion retry failed', {
        intentId: ready.id,
        provider: ready.provider_id,
        error: errMsg(error),
      });
    }
  }

  const pollable = await intentStore.listPollableExternalIntents();
  const pollableIds = new Set(pollable.map((i) => i.id));
  for (const intentId of failingPolls.keys()) if (!pollableIds.has(intentId)) failingPolls.delete(intentId);
  for (const intent of pollable) {
    if (stopped()) break;
    if (!intent.external_request_id || (intent.expires_at && intent.expires_at <= new Date().toISOString())) continue;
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
            await releaseUnheldAndWake(db, aborted.job_id, `payment-not-found-${aborted.id}`, queue);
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
      } else if (
        polled.status === 'requires_action' ||
        (polled.status === 'pending' && intent.state === 'requires_action')
      ) {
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
      } else if (polled.status === 'declined' || polled.status === 'expired' || polled.status === 'cancelled') {
        const aborted = await intentStore.markTerminalFromProvider(intent.id, `provider_${polled.status}`);
        if (aborted) {
          await editOrWithdrawStatusCard(aborted, `Payment ${polled.status} in ${provider.displayName}.`);
          await releaseUnheldAndWake(db, aborted.job_id, `payment-${polled.status}-${aborted.id}`, queue);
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
        error: errMsg(error),
      });
    }
  }
  if (!stopped()) await expireWaitingPayments(queue, intentStore);
}

async function expireWaitingPayments(queue: BrowserQueue, intentStore: PaymentIntentStore): Promise<void> {
  const db = queue.store.db;
  const cutoff = new Date();
  for (const expired of await intentStore.listExpiredWaiting(cutoff)) {
    try {
      const moved = await intentStore.abortToRevokingOrAborted(
        expired.id,
        ['awaiting_approval', 'requires_action', 'approved_ready'],
        'expired',
        {
          requireExpiredBefore: cutoff.toISOString(),
          now: cutoff,
        },
      );
      if (moved) {
        if (moved.state === 'revoking') await revokeIntentInProvider(db, moved, { queue });
        else {
          await editOrWithdrawStatusCard(moved, 'Payment approval expired.');
          await releaseUnheldAndWake(db, moved.job_id, `payment-expired-${moved.id}`, queue);
        }
        await notifyBrowserPaymentResult(db, moved, { status: 'expired', repeat_safe: false });
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing intent expiry must not abort remaining sweeps
    } catch (error) {
      log.warn('Payment intent expiry sweep failed', {
        intentId: expired.id,
        provider: expired.provider_id,
        error: errMsg(error),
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
      if (await revokeIntentInProvider(db, revoking, { queue })) {
        const { finishRequestedCancellation } = await import('./cancel.js');
        await finishRequestedCancellation(revoking.job_id, queue).catch(() => undefined);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- one failing revocation retry must not block remaining revocations
    } catch (error) {
      log.warn('Payment intent revocation sweep failed', {
        intentId: revoking.id,
        provider: revoking.provider_id,
        error: errMsg(error),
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
        if (moved?.state === 'aborted')
          await queue.wakeWaiters(
            await queue.leases.releaseUnheldPurchases(row.job_id),
            `payment-recovery-${moved.id}`,
          );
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
        error: errMsg(error),
      });
    }
  }
  for (const ready of await intentStore.listApprovedReadyWithoutAuthority()) {
    try {
      await promoteExternalIntentToCommit(db, undefined, ready, async () => undefined);
      // eslint-disable-next-line no-catch-all/no-catch-all -- startup recovery isolates per-intent errors
    } catch (error) {
      log.warn('Payment intent approved-ready recovery failed', {
        intentId: ready.id,
        provider: ready.provider_id,
        error: errMsg(error),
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
  pollerStopped = false;
  pollerTimer = setInterval(() => {
    if (polling || pollerStopped) return;
    polling = true;
    const run = pollExternalPaymentIntentsOnce(queue, enqueueCommit, { isStopped: () => pollerStopped })
      .catch((error: unknown) => log.warn('External payment poll failed', { error: errMsg(error) }))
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
  await activePollPromise?.catch(() => undefined);
}

export function registerPaymentOrchestratorHandlers(queueGetter: () => BrowserQueue): void {
  orchestratorQueue = queueGetter;
  disconnectUnsubscribe?.();
  disconnectUnsubscribe = onPaymentProviderDisconnected(async (providerId) => {
    const db = getDb();
    if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
    const queue = orchestratorQueue?.();
    for (const row of await new PaymentIntentStore(db).cancelActiveIntentsForProvider(
      providerId,
      'provider_disconnected',
    )) {
      if (isInFlightPaymentIntentState(row.state)) continue;
      try {
        if (row.state === 'revoking') {
          const revoked =
            (await revokeIntentInProvider(db, row, { reason: 'disconnect', queue })) ||
            (await revokeIntentInProvider(db, row, { reason: 'disconnect', queue }));
          if (!revoked) {
            await editOrWithdrawStatusCard(
              row,
              'I lost access to the payment app before I could confirm cancellation. Open the app and cancel any pending request.',
            );
            await releaseUnheldAndWake(db, row.job_id, `payment-disconnected-${row.id}`, queue);
          }
        } else if (row.state === 'aborted') {
          await editOrWithdrawStatusCard(row, 'Payment cancelled. The payment app was disconnected.');
          await releaseUnheldAndWake(db, row.job_id, `payment-disconnected-${row.id}`, queue);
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
          error: errMsg(error),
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
    (!event.userId ||
      !(await isVerifiedPrincipalUser(event.userId)) ||
      event.userId !== event.approval.approver_user_id)
  )
    return;
  const intentId = paymentStatusIntentId(event.approval.payload);
  if (!intentId) return;
  const db = getDb();
  const reason = event.outcome === 'reject' ? 'principal_cancelled' : event.outcome;
  const cancelled = await new PaymentIntentStore(db).requestIntentCancel(intentId, reason);
  if (!cancelled || isInFlightPaymentIntentState(cancelled.state)) return;
  const queue = orchestratorQueue?.();
  if (cancelled.state === 'revoking') await revokeIntentInProvider(db, cancelled, { queue });
  else if (cancelled.state === 'aborted') {
    await editOrWithdrawStatusCard(cancelled, 'Payment cancelled.');
    await releaseUnheldAndWake(db, cancelled.job_id, `payment-cancelled-${cancelled.id}`, queue);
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
