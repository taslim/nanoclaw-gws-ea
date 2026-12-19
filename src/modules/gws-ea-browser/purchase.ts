import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';

import { forbidden, invalidArgs } from '../../cli/delivery-action.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/lifecycle.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import { admissionStop } from './admission-stops.js';
import { browserAvailability } from './availability.js';
import { BrowserStore, type BrowserRequest } from './db.js';
import { captureViewportPicture } from './decision-approval.js';
import { captureBrowserDiagnosticRefusal } from './diagnostics.js';
import {
  ErrandControlCoordinator,
  parseErrandMandate,
  type BrowserErrandRow,
  type BrowserIdentityContext,
} from './errands.js';
import { captureElementSnapshot, type JudgeEvaluateFn } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import {
  ErrandFramesUnreadyError,
  ErrandSiteBusyError,
  registrableSite,
  withErrandNavigationGuard,
} from './navigation-guard.js';
import { BrowserRefError, disposeBrowserRefs, pinBrowserRefs, readBrowserRef } from './observe.js';
import { sanitizeBrowserUrl } from './page-privacy.js';
import { hasUnallowlistedCardFrame, isPaymentFrameOriginBound } from './payment-destinations.js';
import { isJobLive, PaymentIntentStore, type PaymentIntentRow } from './payment-intent-store.js';
import {
  cardNotes,
  declaredPaymentFacts,
  executeProviderPaymentCommit,
  notifyBrowserPaymentResult,
  revokeIntentInProvider,
  settleWatchClaim,
  renderHostPaymentCard,
  startPaymentIntent,
  verifyPaymentCheckoutAlignment,
  withdrawSettleHoldApprovals,
  type PaymentAlignmentCheckResult,
  type StartPaymentIntentHooks,
  type StartPaymentIntentOptions,
} from './payment-orchestrator.js';
import { readPaymentConfirmations, type PaymentConfirmationEvidence } from './payment-result.js';
import { inspectPaymentSurface, type BoundPaymentSurface } from './payment-submit.js';
import {
  ERRAND_PAYMENT_ORIGIN_LINE,
  formatMoney,
  overSpendLimitNote,
  parseDeclaredPaymentSummary,
  parseStoredPaymentFacts,
  PAY_MESSAGES,
  PAYMENT_APPROVAL_TTL_MS,
  resolvedPaymentTerms,
  type DeclaredPaymentSummary,
  type PaymentFacts,
  type TotalReading,
} from './payment-types.js';
import type { BrowserQueue } from './queue.js';
import { boundsOf, checkWatchWindowsCalendar, getBrowserWatch, type WatchBounds } from './watch-state.js';

export const PURCHASE_APPROVAL = 'browser_purchase';

let getPurchaseQueue: (() => BrowserQueue) | undefined;
let commitsReady = false;
let paymentJudgeModelOverride: JudgeEvaluateFn | undefined;

/** Test hook to supply a deterministic judge model runner for payment visual verification. */
export function configurePaymentJudgeModelForTests(runner: JudgeEvaluateFn | undefined): void {
  paymentJudgeModelOverride = runner;
}

function stableId(prefix: string, seed: string): string {
  return `${prefix}-${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

export const browserPurchaseGuard = defineGuardedAction({
  action: 'gws_ea_browser.purchase',
  grantActionName: PURCHASE_APPROVAL,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload }) {
    if (actor.kind !== 'agent' || !actor.sessionId) return DENY(PAY_MESSAGES.liveErrandRequired);
    const session = await getSession(actor.sessionId);
    const db = getDb();
    const jobId = typeof payload.jobId === 'string' ? payload.jobId : undefined;
    let live = false;
    if (session && jobId && session.agent_group_id === actor.agentGroupId && session.status === 'active') {
      if (await isJobLive(db, jobId)) {
        const errandOwner = (await db.hasTable('gws_ea_browser_errands'))
          ? await db.get<{ browser_session_id: string | null }>(
              'SELECT browser_session_id FROM gws_ea_browser_errands WHERE id = ?',
              jobId,
            )
          : undefined;
        live = errandOwner?.browser_session_id === session.id;
      }
    }
    if (!live) return DENY(PAY_MESSAGES.noLiveErrand);
    if (!(await browserAvailability()).available) return DENY(PAY_MESSAGES.browserUnavailable);
    const principal = await principalApproverUserId();
    return principal ? HOLD(PAY_MESSAGES.principalApprovalRequired, principal) : DENY(noVerifiedPrincipalMessage());
  },
});

/** Validates the collapsed `pay` action payload (and legacy `purchase` callers). */
export function validatePurchaseRequest(content: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set([
    'action',
    'requestId',
    'operation',
    'target',
    'attempt_id',
    'summary',
    'confirmation_found',
    'proof',
    'budget_ms',
    'watch_id',
  ]);
  if (Object.keys(content).some((key) => !allowed.has(key))) {
    throw invalidArgs(PAY_MESSAGES.unknownField);
  }
  const operation = content.operation ?? 'commit';
  if (operation !== 'commit' && operation !== 'reconcile') {
    throw invalidArgs(PAY_MESSAGES.invalidOperation);
  }
  if (operation === 'reconcile') {
    if (typeof content.attempt_id !== 'string' || !content.attempt_id.trim() || content.summary !== undefined) {
      throw invalidArgs(PAY_MESSAGES.reconcileRequiresAttempt);
    }
    const target =
      content.target !== undefined ? readBrowserRef(content.target, PAY_MESSAGES.invalidTargetRef) : undefined;
    if (content.confirmation_found !== undefined && typeof content.confirmation_found !== 'boolean') {
      throw invalidArgs(PAY_MESSAGES.reconcileProof);
    }
    if (content.confirmation_found === true && (!isRecord(content.proof) || !hasText(content.proof))) {
      throw invalidArgs(PAY_MESSAGES.reconcileProof);
    }
    return {
      operation,
      ...(target ? { target } : {}),
      attempt_id: content.attempt_id.trim(),
      ...(content.confirmation_found === true ? { confirmation_found: true, proof: content.proof } : {}),
    };
  }
  const ref = readBrowserRef(content.target, PAY_MESSAGES.invalidTargetRef);
  if (content.attempt_id !== undefined || content.confirmation_found !== undefined || content.proof !== undefined) {
    throw invalidArgs(PAY_MESSAGES.attemptIdOnlyOnReconcile);
  }
  const summary = parseDeclaredPaymentSummary(content.summary);
  const watchId = typeof content.watch_id === 'string' && content.watch_id.trim() ? content.watch_id.trim() : undefined;
  return {
    operation,
    target: ref,
    summary,
    ...(watchId ? { watch_id: watchId } : {}),
  };
}

async function requestHostCardApproval(
  context: BrowserExecutionContext,
  facts: PaymentFacts,
  intent: PaymentIntentRow,
  options: StartPaymentIntentOptions,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  const paymentIntentId = intent.id;
  const payload = { intentId: paymentIntentId, jobId: context.job.id };
  const decision = await guard(browserPurchaseGuard, {
    actor: { kind: 'agent', agentGroupId: context.session.agent_group_id, sessionId: context.session.id },
    payload,
  });
  if (decision.effect === 'deny') {
    await intentStore.abortToRevokingOrAborted(paymentIntentId, ['awaiting_approval'], 'denied');
    throw forbidden(decision.reason);
  }
  if (decision.effect !== 'hold') {
    await intentStore.abortToRevokingOrAborted(paymentIntentId, ['awaiting_approval'], 'not_held');
    throw forbidden(PAY_MESSAGES.approvalNotHeld);
  }
  const terms = resolvedPaymentTerms(facts);
  if (!terms) {
    await intentStore.abortToRevokingOrAborted(paymentIntentId, ['awaiting_approval'], 'terms_unavailable');
    return { status: 'withdrawn', reason: 'terms_unavailable', repeat_safe: true };
  }
  const approvalId = await requestApproval({
    session: context.session,
    agentName: 'browser',
    action: PURCHASE_APPROVAL,
    payload,
    ...renderHostPaymentCard(facts, terms, cardNotes(options)),
    approverUserId: decision.approverUserId,
    expiresAt: intent.expires_at ?? new Date(Date.now() + PAYMENT_APPROVAL_TTL_MS).toISOString(),
    originLine: ERRAND_PAYMENT_ORIGIN_LINE,
    ...(options.picture ? { pictures: [options.picture] } : {}),
  });
  if (!approvalId) {
    await intentStore.abortToRevokingOrAborted(paymentIntentId, ['awaiting_approval'], 'card_delivery_failed');
    await context.wakeWaiters(
      await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      `host-card-failed-${paymentIntentId}`,
    );
    return { status: 'withdrawn', reason: 'card_delivery_failed', repeat_safe: false };
  }
  const posted = await getPendingApproval(approvalId);
  const attached = await intentStore.attachStatusCard(paymentIntentId, approvalId, {
    statusCardJson: posted ? JSON.stringify(posted) : undefined,
  });
  if (!attached) {
    const orphan = (await detachApproval(approvalId)) ?? posted;
    if (orphan) await finishApprovalWithdrawal(orphan, PAY_MESSAGES.paymentNoLongerActive);
    return { status: 'withdrawn', reason: 'cancelled', repeat_safe: false };
  }
  return { status: 'awaiting_principal', intent_id: paymentIntentId, repeat_safe: false };
}

registerApprovalHandler(
  PURCHASE_APPROVAL,
  async ({ session, payload, approval, userId }) => {
    if (!(await isVerifiedPrincipalUser(userId)) || userId !== approval.approver_user_id) return;
    const intentId = typeof payload.intentId === 'string' ? payload.intentId : undefined;
    const jobId = typeof payload.jobId === 'string' ? payload.jobId : undefined;
    if (!intentId || !jobId) return;
    const decision = await guard(browserPurchaseGuard, {
      actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
      payload: { intentId, jobId },
      grant: approval,
    });
    if (decision.effect !== 'allow') return;
    const promoted = await new PaymentIntentStore(getDb()).promoteApproved(intentId, { authorityId: intentId });
    if (promoted && commitsReady && getPurchaseQueue) {
      await enqueuePurchaseCommit(getPurchaseQueue(), promoted.id);
    }
  },
  { restartSafe: true, rejectionNote: () => null, finalizeRejection: settleHostPurchaseCardOutcome },
);

async function settleHostPurchaseCardOutcome({ approval, outcome }: ApprovalResolvedEvent): Promise<void> {
  if (approval.action !== PURCHASE_APPROVAL || outcome === 'approve') return;
  const payload = JSON.parse(approval.payload) as { intentId?: string; jobId?: string };
  if (!payload.intentId) return;
  const status = outcome === 'reject' ? 'rejected' : outcome;
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const moved = await new PaymentIntentStore(db).abortToRevokingOrAborted(
    payload.intentId,
    ['awaiting_approval'],
    status,
  );
  if (!moved) return;
  await notifyBrowserPaymentResult(db, moved, {
    status: outcome === 'expired' ? 'expired' : 'withdrawn',
    reason: status,
    repeat_safe: false,
  });
  if (getPurchaseQueue) {
    const queue = getPurchaseQueue();
    await queue.wakeWaiters(await queue.leases.releaseUnheldPurchases(moved.job_id), `card-${moved.id}-${status}`);
  }
}

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'reject') await settleHostPurchaseCardOutcome(event);
});

function paymentIntentHooks(): StartPaymentIntentHooks {
  return {
    requestHostCardApproval,
    executeAuthorizedPurchase,
    enqueueCommit: enqueuePurchaseCommit,
  };
}

/** Executes an already-approved payment intent (with mandatory post-approval checkout re-verification). */
export async function executeAuthorizedPurchase(
  context: BrowserExecutionContext,
  intentId: string,
  options: { readonly alreadyReviewed?: boolean } = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intent = await new PaymentIntentStore(db).get(intentId);
  if (!intent || intent.job_id !== context.job.id) {
    return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
  }
  if (intent.state === 'requires_action') {
    return { status: 'requires_action', site: intent.site, repeat_safe: false };
  }
  // Another request already carried this approval to its press, and that request reports the outcome.
  if (
    intent.state === 'issuing' ||
    intent.state === 'committing' ||
    intent.state === 'committed' ||
    intent.state === 'unconfirmed'
  ) {
    return { status: 'already_submitted', attempt_id: intent.id, repeat_safe: false };
  }
  if (intent.state !== 'approved_ready') {
    return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
  }
  const identityContext: BrowserIdentityContext = (await db.hasTable('gws_ea_browser_errands'))
    ? ((await new ErrandControlCoordinator(db).getErrand(context.job.id))?.identity_context ?? 'assistant')
    : 'assistant';
  const page = context.runtime?.pageForErrand
    ? await context.runtime.pageForErrand(context.job.id, identityContext)
    : await context.page();
  const windowId = context.runtime?.tabManagerForErrand?.(context.job.id)?.windowIdForErrand(context.job.id);
  return withErrandNavigationGuard(
    {
      errandId: context.job.id,
      identityContext,
      leases: new SiteLeaseStore(db),
      ...(windowId !== undefined ? { windowId } : {}),
      onWakeWaiters: (ids) => context.wakeWaiters(ids, `${context.request.id}:pay-commit-nav`),
    },
    page,
    () =>
      executeProviderPaymentCommit(context, page, intent, {
        startReplacement: (ctx, nextFacts, nextSurface, options) =>
          startPaymentIntent(ctx, nextFacts, nextSurface, paymentIntentHooks(), options),
        ...(options.alreadyReviewed ? { alreadyReviewed: true } : {}),
        ...(paymentJudgeModelOverride ? { judgeModel: paymentJudgeModelOverride } : {}),
      }),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function textContainsAttemptToken(text: string | undefined, token: string): boolean {
  if (!text) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(token)}(?:$|[^A-Za-z0-9_-])`, 'u').test(text);
}

function attemptTokensForIntent(intent: PaymentIntentRow): readonly string[] {
  return [intent.id, intent.idempotency_key, intent.external_request_id]
    .filter((token): token is string => typeof token === 'string' && token.trim().length > 0)
    .map((token) => token.trim());
}

function confirmationRecordMatchesTokens(entry: PaymentConfirmationEvidence, tokens: readonly string[]): boolean {
  return tokens.some(
    (token) =>
      textContainsAttemptToken(entry.reference, token) ||
      textContainsAttemptToken(entry.source, token) ||
      textContainsAttemptToken(entry.recordText, token),
  );
}

function selectReconciledConfirmation(
  confirmations: readonly PaymentConfirmationEvidence[],
  intent: PaymentIntentRow,
): PaymentConfirmationEvidence | undefined {
  const tokens = attemptTokensForIntent(intent);
  if (tokens.length === 0 || confirmations.length === 0) return undefined;
  const recordMatches = confirmations.filter((entry) => confirmationRecordMatchesTokens(entry, tokens));
  if (recordMatches.length > 0) {
    const distinctRefs = new Set(recordMatches.map((entry) => entry.reference));
    return distinctRefs.size === 1 ? recordMatches[0] : undefined;
  }
  const allDistinctRefs = new Set(confirmations.map((entry) => entry.reference));
  if (allDistinctRefs.size !== 1) return undefined;
  return confirmations.find((entry) =>
    tokens.some(
      (token) => textContainsAttemptToken(entry.summary, token) || textContainsAttemptToken(entry.documentText, token),
    ),
  );
}

async function finalizeReconciledPlacedPayment(
  db: DbDriver,
  errandId: string,
  intent: PaymentIntentRow,
  facts: PaymentFacts | undefined,
  proof: Record<string, unknown> = {},
): Promise<void> {
  if (facts?.watchId) await settleWatchClaim(db, facts.watchId, intent.id, 'booked');
  if (!(await db.hasTable('gws_ea_browser_errands'))) return;
  // Fenced to this intent's own attempt, so a newer attempt's unknown outcome stays held.
  const proofResult = await new ErrandControlCoordinator(db).recordIndependentEffectProof(
    errandId,
    { ...proof, source: 'page', intentId: intent.id, ...(facts?.watchId ? { watchId: facts.watchId } : {}) },
    new Date(),
    { allowFromNone: true, expectedEffectAttemptIds: [intent.id] },
  );
  if (proofResult.ok) {
    await withdrawSettleHoldApprovals(proofResult.withdrawnSettleApprovals ?? []);
  } else if (proofResult.reason !== 'stale_attempt') {
    log.warn('reconcile-effect-proof-not-recorded', { errandId, intentId: intent.id, reason: proofResult.reason });
  }
}

/**
 * Settles an attempt whose outcome the press could not show. Either the page carries a confirmation bound to this
 * attempt, or the agent found one elsewhere and quotes it. Only the principal can settle that nothing was placed.
 */
async function reconcilePaymentAttempt(
  context: BrowserExecutionContext,
  page: Page,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  const attemptId = String(payload.attempt_id);
  const intent = await intentStore.get(attemptId);
  if (!intent || intent.job_id !== context.job.id) {
    return { status: 'inconclusive', attempt_id: attemptId, repeat_safe: true };
  }
  const facts = parseStoredPaymentFacts(intent.facts_json);
  const settled = async (
    row: PaymentIntentRow | undefined,
    proof?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (row?.state === 'committed') {
      await finalizeReconciledPlacedPayment(db, context.job.id, row, facts, proof);
      return { status: 'confirmed_placed', attempt_id: intent.id, repeat_safe: true };
    }
    if (row?.state === 'aborted') {
      return { status: 'confirmed_not_placed', attempt_id: intent.id, repeat_safe: true };
    }
    return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
  };
  if (intent.state !== 'unconfirmed' || !facts) return settled(intent);
  const matched = selectReconciledConfirmation(await readPaymentConfirmations(page, facts), intent);
  const proof = matched
    ? { reference: matched.reference }
    : payload.confirmation_found === true && isRecord(payload.proof)
      ? { agent_proof: payload.proof, url: sanitizeBrowserUrl(page, page.url()) ?? null }
      : undefined;
  if (!proof) {
    return { ...(await settled(undefined)), detail: PAY_MESSAGES.unconfirmedDetail };
  }
  const reconciled = await intentStore.reconcileUnconfirmed(intent.id, 'placed');
  const outcome = await settled(reconciled ?? (await intentStore.get(intent.id)), proof);
  return matched && reconciled ? { ...outcome, order_number: matched.reference } : outcome;
}

/** Whether the proof says anything at all, rather than naming fields and leaving them blank. */
const hasText = (proof: Record<string, unknown>): boolean =>
  Object.values(proof).some((value) => (typeof value === 'string' ? value.trim() !== '' : typeof value === 'number'));

function waitingStatus(intent: PaymentIntentRow): 'awaiting_external_approval' | 'awaiting_principal' {
  return intent.approval_mode === 'external' ? 'awaiting_external_approval' : 'awaiting_principal';
}

function stopped(
  reason: 'blocked_policy' | 'needs_principal' | 'not_actionable' | 'transient_error',
  cause: string,
  detail: string | undefined,
  repeatSafe: boolean,
): Record<string, unknown> {
  return { status: 'stopped', reason, cause, ...(detail ? { detail } : {}), repeat_safe: repeatSafe };
}

function alignmentStop(failed: Extract<PaymentAlignmentCheckResult, { ok: false }>): Record<string, unknown> {
  switch (failed.kind) {
    case 'denied':
    case 'state_changed':
      return stopped('needs_principal', failed.reason, failed.detail, false);
    case 'not_actionable':
      return stopped('not_actionable', failed.reason, failed.detail, true);
    case 'unavailable':
      return stopped('transient_error', failed.reason, failed.detail, true);
    case 'not_a_checkout':
      return stopped('not_actionable', failed.reason, failed.detail, true);
    case 'veto':
      return stopped('blocked_policy', 'judge_veto', failed.detail, true);
    case 'drift':
      return stopped('blocked_policy', failed.reason, failed.detail, true);
  }
}

/**
 * The one way an errand spends or commits on any site. The page is reviewed against what the agent declared, the
 * principal approves the exact charge (on a payment provider, or on a card here when the site charges what it already
 * holds), and only then does the host press the control.
 */
export async function executeBrowserPurchase(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const hasErrands = await db.hasTable('gws_ea_browser_errands');
  const coordinator = hasErrands ? new ErrandControlCoordinator(db) : undefined;
  const errand: BrowserErrandRow | undefined = coordinator ? await coordinator.getErrand(context.job.id) : undefined;
  const identityContext: BrowserIdentityContext = errand?.identity_context ?? 'assistant';

  if (payload.operation !== 'reconcile' && coordinator && errand) {
    const admitted = await coordinator.admit({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      actor: 'agent',
      effect: 'pay_via_pay_tool',
    });
    if (!admitted.admitted) {
      const stop = admissionStop(admitted.reason, admitted.controller);
      return { status: 'stopped', ...stop, repeat_safe: admitted.reason !== 'effect_outcome_unknown' };
    }
  }

  const page = context.runtime?.pageForErrand
    ? await context.runtime.pageForErrand(context.job.id, identityContext)
    : await context.page();
  const windowId = context.runtime?.tabManagerForErrand?.(context.job.id)?.windowIdForErrand(context.job.id);

  try {
    return await withErrandNavigationGuard(
      {
        errandId: context.job.id,
        identityContext,
        leases: new SiteLeaseStore(db),
        ...(windowId !== undefined ? { windowId } : {}),
        onWakeWaiters: (ids) => context.wakeWaiters(ids, `${context.request.id}:pay-nav`),
      },
      page,
      async () => {
        if (payload.operation === 'reconcile') {
          return reconcilePaymentAttempt(context, page, payload);
        }

        // Resume an already-approved intent on this errand if one exists.
        const intentStore = new PaymentIntentStore(db);
        const existingActive = await intentStore.activeForJob(context.job.id);
        if (existingActive?.state === 'approved_ready') {
          return executeAuthorizedPurchase(context, existingActive.id);
        }
        // The card already sent can still be approved, so a second call must not read as its end.
        if (existingActive?.state === 'awaiting_approval' || existingActive?.state === 'requires_action') {
          return {
            status: existingActive.state === 'requires_action' ? 'requires_action' : waitingStatus(existingActive),
            intent_id: existingActive.id,
            site: existingActive.site,
            repeat_safe: false,
          };
        }

        const declared = payload.summary as DeclaredPaymentSummary | undefined;
        if (!declared) {
          return { status: 'facts_incomplete', missing: ['summary'], repeat_safe: true };
        }

        const liveUrl = page.url();
        const checkoutSite = registrableSite(liveUrl);
        if (!liveUrl.startsWith('https://') || !checkoutSite) {
          return {
            status: 'stopped',
            reason: 'blocked_policy',
            cause: 'insecure_checkout',
            detail: PAY_MESSAGES.insecureCheckoutDetail,
            repeat_safe: false,
          };
        }

        const targetRef = readBrowserRef(payload.target, PAY_MESSAGES.invalidTargetRef);
        const refs = await pinBrowserRefs(page, [targetRef]);
        try {
          const target = refs.get(targetRef.ref);
          if (!target) {
            return { status: 'stopped', reason: 'not_actionable', cause: 'ref_not_found', repeat_safe: true };
          }
          const frameSite = registrableSite(target.frame.url());
          if (!target.frame.url().startsWith('https://') || !frameSite) {
            return stopped('blocked_policy', 'insecure_checkout', PAY_MESSAGES.insecureCheckoutDetail, false);
          }
          const surface = await inspectPaymentSurface(page, target.element, {
            checkoutSite,
            allowSteeringToken: true,
          });
          const onFile = declared.paymentMethod !== undefined || (!surface && declared.totalMinor === 0);
          if (!onFile) {
            // A card is filled only where every frame that takes it is known to belong to a payment processor.
            if (
              (frameSite !== checkoutSite && !isPaymentFrameOriginBound(target.frame.url(), checkoutSite)) ||
              (await hasUnallowlistedCardFrame(page, checkoutSite, {
                signal: context.signal,
                remaining: context.remaining,
              }))
            ) {
              return stopped('blocked_policy', 'unallowlisted_payment_frame', PAY_MESSAGES.unverifiedCardFrame, true);
            }
            if (surface && declared.totalMinor === 0) {
              return {
                status: 'card_needed',
                site: checkoutSite,
                detail: PAY_MESSAGES.noCardProvider,
                repeat_safe: true,
              };
            }
            if (!surface) {
              return {
                status: 'facts_incomplete',
                missing: ['summary.payment_method'],
                detail: PAY_MESSAGES.paymentMethodNeeded,
                repeat_safe: true,
              };
            }
          }
          const paymentSurface: BoundPaymentSurface = onFile || !surface ? { kind: 'on_file' } : surface;

          const digest = await captureElementSnapshot(page, target.element);
          if (!digest) {
            return { status: 'stopped', reason: 'not_actionable', cause: 'ref_not_found', repeat_safe: true };
          }

          const watchId = typeof payload.watch_id === 'string' ? payload.watch_id : undefined;
          let matchedWatchBounds: WatchBounds | undefined;
          if (watchId) {
            if (!(await db.hasTable('gws_ea_browser_watches'))) {
              return {
                status: 'stopped',
                reason: 'blocked_policy',
                cause: 'watch_site_mismatch',
                detail: PAY_MESSAGES.watchSiteMismatch,
                repeat_safe: false,
              };
            }
            const matchedWatch = await getBrowserWatch(watchId, db);
            const activeWatchStatus =
              matchedWatch !== undefined &&
              (matchedWatch.status === 'armed' ||
                matchedWatch.status === 'triggered' ||
                matchedWatch.status === 'preparing' ||
                matchedWatch.status === 'booking');
            const watchApproved =
              matchedWatch !== undefined &&
              matchedWatch.approval_id !== null &&
              matchedWatch.approval_finished_at !== null;
            if (
              !matchedWatch ||
              !activeWatchStatus ||
              !watchApproved ||
              matchedWatch.job_id !== context.job.id ||
              matchedWatch.site.toLowerCase() !== checkoutSite.toLowerCase() ||
              matchedWatch.on_match !== 'wake_to_book'
            ) {
              return {
                status: 'stopped',
                reason: 'blocked_policy',
                cause: 'watch_site_mismatch',
                detail: PAY_MESSAGES.watchSiteMismatch,
                repeat_safe: false,
              };
            }
            matchedWatchBounds = boundsOf(matchedWatch);
            if (
              declared.recurring ||
              (matchedWatchBounds.financial &&
                (declared.currency.toUpperCase() !== matchedWatchBounds.financial.currency.toUpperCase() ||
                  declared.totalMinor > matchedWatchBounds.financial.maxTotalMinor))
            ) {
              return {
                status: 'stopped',
                reason: 'needs_principal',
                cause: 'terms_over_bounds',
                detail: PAY_MESSAGES.watchTermsOverBounds,
                repeat_safe: false,
              };
            }
            if (matchedWatchBounds.windows.length > 0) {
              const calStatus = await checkWatchWindowsCalendar(matchedWatchBounds);
              if (calStatus !== 'free') {
                return {
                  status: 'stopped',
                  reason: 'blocked_policy',
                  cause: calStatus,
                  detail: PAY_MESSAGES.watchCalendarBlocked,
                  repeat_safe: false,
                };
              }
            }
          }

          const charge = {
            merchant: declared.merchant,
            site: checkoutSite,
            currency: declared.currency,
            totalMinor: declared.totalMinor,
            items: declared.items,
            ...(declared.cancellationTerms ? { cancellationTerms: declared.cancellationTerms } : {}),
            paymentEntry: {
              kind: paymentSurface.kind,
              ...(declared.paymentMethod ? { paymentMethod: declared.paymentMethod } : {}),
              ...(paymentSurface.kind === 'steering_token'
                ? { merchantAccountId: paymentSurface.merchantAccountId }
                : {}),
              ...(declared.recurring ? { recurring: declared.recurring } : {}),
            },
          };

          let reading: TotalReading = { totalVerified: true };
          if (coordinator && errand) {
            const aligned = await verifyPaymentCheckoutAlignment({
              context,
              coordinator,
              errand,
              expectedEpoch: errand.control_epoch,
              actor: 'agent',
              page,
              targetRef: targetRef.ref,
              declaredPayment: { phase: 'pre_approval_verify', ...declaredPaymentFacts(charge) },
              ...(matchedWatchBounds ? { watchBounds: matchedWatchBounds as unknown as Record<string, unknown> } : {}),
              expectedTerms: {
                currency: declared.currency,
                totalMinor: declared.totalMinor,
                recurring: declared.recurring,
              },
              ...(paymentJudgeModelOverride ? { judgeModel: paymentJudgeModelOverride } : {}),
            });
            if (!aligned.ok) return alignmentStop(aligned);
            reading = aligned;
          }

          const { totalVerified, higherTotalMinor } = reading;
          const facts: PaymentFacts = {
            ...charge,
            origin: new URL(liveUrl).origin,
            ...(onFile && frameSite !== checkoutSite ? { platform: frameSite } : {}),
            controlLabel: digest.accessibleName || 'Pay',
            targetRef,
            pinnedTargetDigest: digest,
            ...(errand ? { controlEpoch: errand.control_epoch } : {}),
            ...(watchId ? { watchId } : {}),
            ...(totalVerified ? {} : { totalUnverified: true as const }),
            ...(higherTotalMinor === undefined ? {} : { higherTotalMinor }),
          };

          const mandate = errand ? parseErrandMandate(errand.mandate_json) : undefined;
          const approvedByWatch =
            onFile &&
            totalVerified &&
            matchedWatchBounds !== undefined &&
            errand?.identity_context !== 'principal' &&
            (declared.totalMinor === 0 ||
              (mandate?.spend.mode === 'up_to' &&
                matchedWatchBounds.financial !== undefined &&
                overSpendLimitNote(mandate, declared) === undefined));
          if (approvedByWatch) {
            return await startPaymentIntent(context, facts, paymentSurface, paymentIntentHooks(), {
              approvedByWatch: true,
            });
          }
          const picture = await captureViewportPicture(page, checkoutSite);
          const overLimit = mandate ? overSpendLimitNote(mandate, declared) : undefined;
          return await startPaymentIntent(context, facts, paymentSurface, paymentIntentHooks(), {
            picture,
            notes: [
              ...(overLimit ? [overLimit] : []),
              ...(higherTotalMinor === undefined
                ? totalVerified
                  ? []
                  : [PAY_MESSAGES.totalUnverifiedNote]
                : [
                    PAY_MESSAGES.higherTotalNote(
                      `${formatMoney(higherTotalMinor, declared.currency)} ${declared.currency}`,
                    ),
                  ]),
              ...(picture ? [] : [PAY_MESSAGES.pictureMissingNote]),
            ],
          });
        } finally {
          await disposeBrowserRefs(refs);
        }
      },
    );
  } catch (error) {
    if (error instanceof ErrandFramesUnreadyError) {
      return { status: 'stopped', reason: 'blocked_address', cause: 'frames_unready', repeat_safe: true };
    }
    if (error instanceof ErrandSiteBusyError) {
      return { status: 'site_purchase_blocked', reason: 'site_busy', repeat_safe: true };
    }
    if (error instanceof BrowserRefError) {
      captureBrowserDiagnosticRefusal(page)('target', undefined, error.reason, error.cause);
      return {
        status: 'stopped',
        reason: 'not_actionable',
        ...(error.cause ? { cause: error.cause } : {}),
        repeat_safe: true,
      };
    }
    throw error;
  }
}

async function recoverPurchaseRequest(request: BrowserRequest): Promise<Record<string, unknown> | undefined> {
  await recordUnknownBrowserPurchaseRequest(request.id);
  const db = getDb();
  if (await db.hasTable('gws_ea_browser_payment_intents')) {
    const unconfirmed = (await new PaymentIntentStore(db).listUnconfirmedForJob(request.job_id))[0];
    if (unconfirmed) return { status: 'unconfirmed', attempt_id: unconfirmed.id, repeat_safe: false };
  }
  if (await db.hasTable('gws_ea_browser_watch_claims')) {
    const unknownClaim = await db.get<{ watch_id: string }>(
      `SELECT watch_id FROM gws_ea_browser_watch_claims
       WHERE errand_id = ? AND request_id = ? AND state = 'unknown'
       LIMIT 1`,
      request.job_id,
      request.id,
    );
    if (unknownClaim) return { status: 'unconfirmed', watch_id: unknownClaim.watch_id, repeat_safe: false };
  }
  return undefined;
}

export const purchaseAction: BrowserQueuedAction = {
  validate: validatePurchaseRequest,
  execute: executeBrowserPurchase,
  recover: recoverPurchaseRequest,
};

async function deliverPurchaseCommitAnswer(request: BrowserRequest, frame: ResponseFrame): Promise<void> {
  if (
    frame.ok &&
    isRecord(frame.data) &&
    (frame.data.status === 'requires_action' || frame.data.status === 'already_submitted')
  )
    return;
  const payload = JSON.parse(request.payload_json) as Record<string, unknown>;
  const intentId =
    typeof payload.intent_id === 'string'
      ? payload.intent_id
      : typeof payload.authority_id === 'string'
        ? payload.authority_id
        : undefined;
  if (!intentId) return;
  const data =
    frame.ok && isRecord(frame.data)
      ? frame.data
      : {
          status: 'stopped',
          reason: frame.ok ? 'browser_unavailable' : frame.error.code,
        };
  await notifyBrowserPaymentResult(getDb(), { id: intentId, job_id: request.job_id }, data, {
    sessionId: request.session_id,
    eventId: `browser-commit-${request.id}`,
  });
}

export const purchaseCommitAction: BrowserQueuedAction = {
  validate(content) {
    const id =
      typeof content.intent_id === 'string'
        ? content.intent_id
        : typeof content.authority_id === 'string'
          ? content.authority_id
          : undefined;
    if (!id) throw invalidArgs(PAY_MESSAGES.commitIdRequired);
    return { intent_id: id };
  },
  async execute(context, payload) {
    return executeAuthorizedPurchase(context, String(payload.intent_id));
  },
  deliverAnswer: deliverPurchaseCommitAnswer,
  recover: recoverPurchaseRequest,
};

export function configureBrowserPurchaseQueue(queue: () => BrowserQueue): void {
  getPurchaseQueue = queue;
}

export async function enqueuePurchaseCommit(queue: BrowserQueue, intentId: string): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const intent = await new PaymentIntentStore(db).get(intentId);
  if (!intent || intent.state !== 'approved_ready') return;
  if (intent.expires_at && intent.expires_at <= new Date().toISOString()) return;
  const requestId = stableId('purchase-commit', `${intent.id}:${intent.attempt_seq}:${intent.updated_at}`);
  await queue.enqueueInternal(intent.job_id, 'browser_purchase_commit', { intent_id: intent.id }, requestId);
}

export async function recoverBrowserPurchases(queue: BrowserQueue): Promise<void> {
  commitsReady = false;
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  for (const job of await db.all<{ job_id: string }>(
    "SELECT DISTINCT job_id FROM gws_ea_browser_site_leases WHERE state = 'purchase'",
  )) {
    await queue.wakeWaiters(await queue.leases.releaseUnheldPurchases(job.job_id), `purchase-recovery-${job.job_id}`);
  }
}

export async function resumeBrowserPurchaseCommits(queue: BrowserQueue): Promise<void> {
  commitsReady = true;
  if (!getPurchaseQueue) getPurchaseQueue = () => queue;
  if (!(await queue.store.db.hasTable('gws_ea_browser_payment_intents'))) return;
  for (const ready of await new PaymentIntentStore(queue.store.db).listApprovedReady()) {
    await enqueuePurchaseCommit(queue, ready.id);
  }
}

export async function sweepBrowserPurchaseState(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const store = new PaymentIntentStore(db);
  for (const revoking of await store.listRevoking()) {
    await revokeIntentInProvider(db, revoking, { queue }).catch(() => undefined);
  }
  if (await db.hasTable('gws_ea_browser_requests')) {
    const staleRequestIds = new Set<string>();
    // Only recover committing intents when the job has no pending or running request,
    // because a later request (approval resume or commit) may be executing an intent created earlier.
    const staleCommitting = await db.all<{ request_id: string }>(
      `SELECT DISTINCT pi.request_id
       FROM gws_ea_browser_payment_intents pi
       INNER JOIN gws_ea_browser_requests r ON r.id = pi.request_id
       WHERE pi.state = 'committing'
         AND r.answered_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM gws_ea_browser_requests active
           WHERE active.job_id = pi.job_id AND active.answered_at IS NULL
         )`,
    );
    for (const row of staleCommitting) staleRequestIds.add(row.request_id);
    if (await db.hasTable('gws_ea_browser_watch_claims')) {
      const staleClaims = await db.all<{ request_id: string }>(
        `SELECT DISTINCT wc.request_id
         FROM gws_ea_browser_watch_claims wc
         INNER JOIN gws_ea_browser_requests r ON r.id = wc.request_id
         WHERE wc.state = 'committing'
           AND wc.request_id IS NOT NULL
           AND r.answered_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM gws_ea_browser_requests active
             WHERE active.job_id = wc.errand_id AND active.answered_at IS NULL
           )`,
      );
      for (const row of staleClaims) staleRequestIds.add(row.request_id);
    }
    for (const staleRequestId of staleRequestIds) {
      await recordUnknownBrowserPurchaseRequest(staleRequestId, { onlyWhenIdle: true }).catch((err: unknown) => {
        log.warn('sweep-committing-intent-recovery-failed', {
          requestId: staleRequestId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
}

export async function recordUnknownBrowserPurchaseRequest(
  requestId: string,
  options?: { readonly onlyWhenIdle?: boolean },
): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_requests'))) return;
  const req = await db.get<{ job_id: string; payload_json: string }>(
    'SELECT job_id, payload_json FROM gws_ea_browser_requests WHERE id = ?',
    requestId,
  );
  if (!req) return;
  let payloadIntentId: string | undefined;
  /* eslint-disable no-catch-all/no-catch-all -- ignore malformed payload JSON and fall back to request_id lookup */
  try {
    const parsed: unknown = JSON.parse(req.payload_json);
    if (isRecord(parsed)) {
      if (typeof parsed.intent_id === 'string' && parsed.intent_id.trim()) payloadIntentId = parsed.intent_id.trim();
      else if (typeof parsed.authority_id === 'string' && parsed.authority_id.trim())
        payloadIntentId = parsed.authority_id.trim();
    }
  } catch {
    payloadIntentId = undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const hasIntentsTable = await db.hasTable('gws_ea_browser_payment_intents');
  const hasClaimsTable = await db.hasTable('gws_ea_browser_watch_claims');
  if (!hasIntentsTable && !hasClaimsTable) return;
  const intentStore = hasIntentsTable ? new PaymentIntentStore(db) : undefined;
  const hasErrandsTable = await db.hasTable('gws_ea_browser_errands');
  const coordinator = hasErrandsTable ? new ErrandControlCoordinator(db) : undefined;
  await db.transaction(async () => {
    if (options?.onlyWhenIdle && (await new BrowserStore(db).hasPending(req.job_id))) return;
    if (intentStore) {
      const committingIds = new Set<string>();
      if (payloadIntentId) {
        const payloadIntent = await intentStore.get(payloadIntentId);
        if (payloadIntent && payloadIntent.job_id === req.job_id && payloadIntent.state === 'committing') {
          committingIds.add(payloadIntent.id);
        }
      }
      const byRequest = await db.all<{ id: string }>(
        "SELECT id FROM gws_ea_browser_payment_intents WHERE job_id = ? AND request_id = ? AND state = 'committing' ORDER BY created_at ASC",
        req.job_id,
        requestId,
      );
      for (const row of byRequest) committingIds.add(row.id);

      for (const intentId of committingIds) {
        const current = await intentStore.get(intentId);
        if (!current || current.state !== 'committing') continue;
        const moved = await intentStore.markUnconfirmed(intentId);
        if (!moved || moved.state !== 'unconfirmed') continue;
        if (coordinator) {
          await coordinator.markEffectUnknown(req.job_id, 'payment_request_interrupted_during_commit', { intentId });
        }
      }
    }
    if (hasClaimsTable) {
      const claim = await db.get<{ watch_id: string; attempt_id: string }>(
        `SELECT watch_id, attempt_id FROM gws_ea_browser_watch_claims
         WHERE errand_id = ? AND request_id = ? AND state = 'committing'
         LIMIT 1`,
        req.job_id,
        requestId,
      );
      if (claim) {
        await settleWatchClaim(db, claim.watch_id, claim.attempt_id, 'unknown');
        if (coordinator) {
          await coordinator.markEffectUnknown(req.job_id, 'watch_booking_interrupted', {
            watchId: claim.watch_id,
            attemptId: claim.attempt_id,
          });
        }
      }
    }
  });
}
