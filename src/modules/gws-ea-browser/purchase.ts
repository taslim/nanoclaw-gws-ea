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
import { registerApprovalHandler, requestApproval, type RequestPicture } from '../approvals/index.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/lifecycle.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import { browserAvailability } from './availability.js';
import type { BrowserRequest } from './db.js';
import { captureBrowserDiagnosticRefusal } from './diagnostics.js';
import {
  ErrandControlCoordinator,
  parseErrandMandate,
  type BrowserErrandRow,
  type BrowserIdentityContext,
} from './errands.js';
import { readIsoTime, zonedInstant } from './iso-time.js';
import { captureElementSnapshot, type JudgeEvaluateFn } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import {
  ensureLeanNavigationGuard,
  ErrandFramesUnreadyError,
  ErrandSiteBusyError,
  registrableSite,
  withErrandNavigationGuard,
} from './navigation-guard.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  pinBrowserRefs,
  readBrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { pageMayShowSecret } from './page-privacy.js';
import { hasUnallowlistedCardFrame, isPaymentFrameOriginBound } from './payment-destinations.js';
import { isJobLive, PaymentIntentStore, type PaymentIntentRow } from './payment-intent-store.js';
import {
  claimWatchBookingInTx,
  executeProviderPaymentCommit,
  notifyBrowserPaymentResult,
  revokeIntentInProvider,
  settleWatchClaim,
  startPaymentIntent,
  verifyPaymentCheckoutAlignment,
  withdrawSettleHoldApprovals,
  type StartPaymentIntentHooks,
  type StartPaymentIntentOptions,
} from './payment-orchestrator.js';
import {
  isBaselineCoveredConfirmation,
  isSameConfirmationFrame,
  readPaymentBaseline,
  readPaymentConfirmations,
  waitForPaymentResult,
  type PaymentConfirmationEvidence,
} from './payment-result.js';
import { inspectPaymentSurface } from './payment-submit.js';
import {
  checkSpendMandateAllowance,
  ERRAND_PAYMENT_ORIGIN_LINE,
  formatMoney,
  parseDeclaredPaymentSummary,
  parseStoredPaymentFacts,
  PAY_MESSAGES,
  PAYMENT_CARD_LIFE_MS,
  PAYMENT_FLOW_ID,
  recurringCadence,
  resolvedPaymentTerms,
  type DeclaredPaymentSummary,
  type PaymentBounds,
  type PaymentFacts,
} from './payment-types.js';
import type { BrowserQueue } from './queue.js';
import { settleAfterAction } from './vendor/settling.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';
import {
  boundsOf,
  checkWatchWindowsCalendar,
  getBrowserWatch,
  type WatchBounds,
  type WatchRow,
} from './watch-state.js';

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

function iso(value: unknown): string {
  const parsed = readIsoTime(value, 'optional');
  if (!parsed) throw invalidArgs(PAY_MESSAGES.isoTimestampExpected);
  return parsed;
}

function calendarDate(value: unknown): string {
  return iso(value).slice(0, 10);
}

/** Validates the collapsed `pay` action payload (and legacy `purchase` callers). */
export function validatePurchaseRequest(content: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set([
    'action',
    'requestId',
    'operation',
    'target',
    'attempt_id',
    'summary',
    'delivery_window',
    'needed_by',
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
    if (
      typeof content.attempt_id !== 'string' ||
      !content.attempt_id.trim() ||
      content.delivery_window !== undefined ||
      content.needed_by !== undefined ||
      content.summary !== undefined
    ) {
      throw invalidArgs(PAY_MESSAGES.reconcileRequiresAttempt);
    }
    const target =
      content.target !== undefined ? readBrowserRef(content.target, PAY_MESSAGES.invalidTargetRef) : undefined;
    return { operation, ...(target ? { target } : {}), attempt_id: content.attempt_id.trim() };
  }
  const ref = readBrowserRef(content.target, PAY_MESSAGES.invalidTargetRef);
  if (content.attempt_id !== undefined) {
    throw invalidArgs(PAY_MESSAGES.attemptIdOnlyOnReconcile);
  }
  let deliveryWindow: PaymentBounds['deliveryWindow'];
  if (content.delivery_window !== undefined) {
    if (
      !isRecord(content.delivery_window) ||
      Object.keys(content.delivery_window).some((key) => !['start', 'end'].includes(key))
    ) {
      throw invalidArgs(PAY_MESSAGES.invalidDeliveryWindow);
    }
    deliveryWindow = {
      start: calendarDate(content.delivery_window.start),
      end: calendarDate(content.delivery_window.end),
    };
    if (deliveryWindow.start > deliveryWindow.end) {
      throw invalidArgs(PAY_MESSAGES.invertedDeliveryWindow);
    }
  }
  const neededBy = content.needed_by === undefined ? undefined : iso(content.needed_by);
  const summary = parseDeclaredPaymentSummary(content.summary);
  const watchId = typeof content.watch_id === 'string' && content.watch_id.trim() ? content.watch_id.trim() : undefined;
  return {
    operation,
    target: ref,
    summary,
    ...(deliveryWindow ? { delivery_window: deliveryWindow } : {}),
    ...(neededBy ? { needed_by: neededBy } : {}),
    ...(watchId ? { watch_id: watchId } : {}),
  };
}

/** A date-only needed-by is the end of that day on the principal's clock. */
export function purchaseBounds(payload: Record<string, unknown>, clock: PrincipalClock): PaymentBounds {
  const bounds: PaymentBounds = {
    ...(isRecord(payload.delivery_window)
      ? { deliveryWindow: payload.delivery_window as { start: string; end: string } }
      : {}),
  };
  if (typeof payload.needed_by !== 'string') return bounds;
  const principalTimeZone = clock(payload.needed_by);
  return {
    ...bounds,
    neededBy: new Date(
      payload.needed_by.length === 10
        ? zonedInstant(`${payload.needed_by}T23:59:59.999`, principalTimeZone)
        : Date.parse(payload.needed_by),
    ).toISOString(),
    principalTimeZone,
  };
}

async function captureViewportPicture(page: Page, site: string): Promise<RequestPicture | null> {
  if (page.isClosed() || (await pageMayShowSecret(page))) return null;
  try {
    const data = await page.screenshot({ type: 'png' });
    return { filename: `checkout-${site}.png`, mimeType: 'image/png', data };
    // eslint-disable-next-line no-catch-all/no-catch-all -- screenshot failure is handled fail-closed by caller
  } catch {
    return null;
  }
}

async function requestHostCardApproval(
  context: BrowserExecutionContext,
  facts: PaymentFacts,
  _bounds: PaymentBounds,
  paymentIntentId: string,
  options: StartPaymentIntentOptions,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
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
  const totalText = terms
    ? `${formatMoney(terms.amountMinor, terms.currency)} ${terms.currency}`
    : `${facts.totalMinor} ${facts.currency}`;
  const lines = [
    ...(options.changeText ? [options.changeText] : []),
    `Merchant: ${facts.merchant} (${facts.site})`,
    `Total: ${totalText}${terms?.recurring ? ` (${recurringCadence(terms.recurring)})` : ''}`,
    `Items: ${facts.items.slice(0, 5).join('; ')}`,
    ...(facts.cancellationTerms ? [`Cancellation terms: ${facts.cancellationTerms}`] : []),
  ];
  const expiresAt = new Date(Date.now() + PAYMENT_CARD_LIFE_MS).toISOString();
  const approvalId = await requestApproval({
    session: context.session,
    agentName: 'browser',
    action: PURCHASE_APPROVAL,
    payload,
    title: `Approve payment · ${totalText}`,
    question: lines.join('\n'),
    approverUserId: decision.approverUserId,
    expiresAt,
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
  if (moved && getPurchaseQueue) {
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
    executeAuthorizedPurchase: (ctx, intentId) => executeAuthorizedPurchase(ctx, intentId),
    enqueueCommit: enqueuePurchaseCommit,
  };
}

/** Executes an already-approved payment intent (with mandatory post-approval checkout re-verification). */
export async function executeAuthorizedPurchase(
  context: BrowserExecutionContext,
  intentId: string,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intent = await new PaymentIntentStore(db).get(intentId);
  if (!intent || intent.job_id !== context.job.id) {
    return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
  }
  if (intent.state === 'requires_action') {
    return { status: 'requires_action', site: intent.site, repeat_safe: false };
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
        startReplacement: (ctx, nextFacts, nextBounds, nextSurface, options) =>
          startPaymentIntent(ctx, nextFacts, nextBounds, nextSurface, paymentIntentHooks(), options),
        ...(paymentJudgeModelOverride ? { judgeModel: paymentJudgeModelOverride } : {}),
      }),
  );
}

/**
 * Executes a watch-bound `$0` or merchant-saved-card booking commit when upfront watch approval
 * covers the site and total, enforcing the 1-booking atomic claim in `gws_ea_browser_watch_claims`.
 */
async function executeWatchBoundBookingCommit(
  context: BrowserExecutionContext,
  page: Page,
  target: PinnedBrowserRef,
  facts: PaymentFacts,
  watchId: string,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const claimed = await db.transaction(() =>
    claimWatchBookingInTx(db, {
      errandId: context.job.id,
      watchId,
      attemptId: context.request.id,
      requestId: context.request.id,
      expectedSite: facts.site,
      ...(facts.paymentEntry?.recurring ? { recurring: facts.paymentEntry.recurring } : {}),
    }),
  );
  if (!claimed) {
    return {
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'watch_already_claimed',
      watch_id: watchId,
      repeat_safe: false,
    };
  }

  let pressed = false;
  try {
    const guardInstance = await ensureLeanNavigationGuard(page);
    const baseline = await readPaymentBaseline(page, facts);
    const { confirmations: beforeConfirmations, progress: beforePayment } = baseline;
    await guardInstance.runWithPolicy(
      {
        async beforeNavigate(url) {
          return url.href.startsWith('https://') && registrableSite(url.href) === facts.site.toLowerCase()
            ? 'allow'
            : 'deny';
        },
      },
      async () => {
        await context.assertActive();
        await context.markCommitStarted();
        pressed = true;
        await settleAfterAction(
          page,
          () => target.element.click({ timeout: Math.max(1, Math.min(5_000, context.remaining())) }),
          {
            settleMs: 300,
            requestCapMs: Math.min(5_000, context.remaining()),
            capMs: Math.min(2_500, context.remaining()),
            signal: context.signal,
          },
        );
      },
    );
    const result = await waitForPaymentResult(context, page, facts, beforePayment, async (confirmations) => {
      if (!baseline.complete) return undefined;
      const fresh = confirmations.find((entry) => {
        if (beforeConfirmations.has(entry.reference)) return false;
        if (isBaselineCoveredConfirmation(baseline, entry, confirmations)) return true;
        // A late-loading, replaced, or navigated child iframe not bound to the pre-click baseline document must explicitly bind to this submission.
        const sameFrameCount = confirmations.filter((candidate) => isSameConfirmationFrame(candidate, entry)).length;
        const sameSourceCount = confirmations.filter((candidate) => candidate.source === entry.source).length;
        const matchSource = sameFrameCount === 1 && sameSourceCount === 1;
        const recordScope = matchSource
          ? (entry.recordText ?? (confirmations.length === 1 ? entry.summary : ''))
          : (entry.recordText ?? '');
        return (
          textContainsAttemptToken(entry.reference, context.request.id) ||
          (matchSource && textContainsAttemptToken(entry.source, context.request.id)) ||
          textContainsAttemptToken(recordScope, context.request.id) ||
          textContainsAttemptToken(entry.reference, watchId) ||
          (matchSource && textContainsAttemptToken(entry.source, watchId)) ||
          textContainsAttemptToken(recordScope, watchId)
        );
      });
      if (!fresh) return undefined;
      return {
        reference: fresh.reference,
        outcome: {
          status: 'booked',
          site: facts.site,
          order_number: fresh.reference,
          watch_id: watchId,
          repeat_safe: false,
        },
      };
    });
    if (result.kind === 'placed') {
      await settleWatchClaim(db, watchId, context.request.id, 'booked');
      if (await db.hasTable('gws_ea_browser_errands')) {
        const proofResult = await new ErrandControlCoordinator(db)
          .recordIndependentEffectProof(
            context.job.id,
            {
              source: 'page',
              watchId,
              attemptId: context.request.id,
              reference: result.placed.reference,
            },
            new Date(),
            { allowFromNone: true },
          )
          .catch((err: unknown) => {
            log.warn('watch-claim-proof', {
              watchId,
              errandId: context.job.id,
              error: err instanceof Error ? err.message : String(err),
            });
            return undefined;
          });
        if (proofResult?.ok) {
          await withdrawSettleHoldApprovals(proofResult.withdrawnSettleApprovals ?? []);
        }
      }
      return result.placed.outcome;
    }
    if (result.kind === 'declined') {
      await settleWatchClaim(db, watchId, context.request.id, 'available');
      return { status: 'not_placed', reason: 'declined', wording: result.wording, repeat_safe: false };
    }
    await settleWatchClaim(db, watchId, context.request.id, 'unknown');
    if (await db.hasTable('gws_ea_browser_errands')) {
      await new ErrandControlCoordinator(db)
        .markEffectUnknown(context.job.id, 'watch_booking_unconfirmed', { watchId, attemptId: context.request.id })
        .catch((err: unknown) => {
          log.warn('watch-claim-unknown', {
            watchId,
            errandId: context.job.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
    return { status: 'unconfirmed', watch_id: watchId, repeat_safe: false };
  } catch (error) {
    await settleWatchClaim(db, watchId, context.request.id, pressed ? 'unknown' : 'available').catch((err: unknown) => {
      log.warn('watch-claim-settle', {
        watchId,
        errandId: context.job.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    if (pressed && (await db.hasTable('gws_ea_browser_errands'))) {
      await new ErrandControlCoordinator(db)
        .markEffectUnknown(context.job.id, 'watch_booking_interrupted', { watchId, attemptId: context.request.id })
        .catch((err: unknown) => {
          log.warn('watch-claim-unknown', {
            watchId,
            errandId: context.job.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
    throw error;
  }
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
  reference?: string,
): Promise<void> {
  if (facts?.watchId) {
    await settleWatchClaim(db, facts.watchId, intent.id, 'booked');
  }
  if (await db.hasTable('gws_ea_browser_errands')) {
    const coordinator = new ErrandControlCoordinator(db);
    let watchClaimOwnedByRequest = false;
    if (
      facts?.watchId &&
      intent.request_id &&
      intent.request_id !== intent.id &&
      (await db.hasTable('gws_ea_browser_watch_claims'))
    ) {
      const claim = await db.get<{ attempt_id: string | null }>(
        `SELECT attempt_id FROM gws_ea_browser_watch_claims
         WHERE watch_id = ? AND errand_id IN (?, ?) AND state = 'unknown' AND attempt_id = ?
         LIMIT 1`,
        facts.watchId,
        errandId,
        intent.job_id,
        intent.request_id,
      );
      if (claim) {
        const blockingSibling = (await db.hasTable('gws_ea_browser_payment_intents'))
          ? await db.get<{ id: string }>(
              `SELECT id FROM gws_ea_browser_payment_intents
               WHERE job_id = ? AND request_id = ? AND id <> ?
                 AND (
                   attempt_seq > ?
                   OR (attempt_seq = ? AND id > ?)
                   OR state IN ('committing', 'unconfirmed')
                 )
               LIMIT 1`,
              intent.job_id,
              intent.request_id,
              intent.id,
              intent.attempt_seq,
              intent.attempt_seq,
              intent.id,
            )
          : undefined;
        watchClaimOwnedByRequest = blockingSibling === undefined;
      }
    }
    // Atomically allow transition from 'none' OR from 'unknown' fenced strictly to this intent's own attempt IDs,
    // so a same-attempt recovery race succeeds while a sibling or newer attempt's 'unknown' hold stays protected.
    const expectedEffectAttemptIds = [intent.id, ...(watchClaimOwnedByRequest ? [intent.request_id] : [])];
    const proofResult = await coordinator.recordIndependentEffectProof(
      errandId,
      {
        source: 'page',
        intentId: intent.id,
        ...(facts?.watchId ? { watchId: facts.watchId } : {}),
        ...(reference ? { reference } : {}),
      },
      new Date(),
      {
        allowFromNone: true,
        expectedEffectAttemptIds,
        ...(watchClaimOwnedByRequest && facts?.watchId ? { settleWatchClaimAttemptId: intent.request_id } : {}),
      },
    );
    if (proofResult.ok) {
      await withdrawSettleHoldApprovals(proofResult.withdrawnSettleApprovals ?? []);
    } else if (proofResult.reason !== 'stale_attempt') {
      log.warn('reconcile-effect-proof-not-recorded', {
        errandId,
        intentId: intent.id,
        reason: proofResult.reason,
      });
    }
  }
}

async function reconcilePaymentAttempt(
  context: BrowserExecutionContext,
  page: Page,
  attemptId: string,
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const intentStore = new PaymentIntentStore(db);
  const intent = await intentStore.get(attemptId);
  if (!intent || intent.job_id !== context.job.id) {
    return { status: 'inconclusive', attempt_id: attemptId, repeat_safe: true };
  }
  const facts = parseStoredPaymentFacts(intent.facts_json);
  if (intent.state === 'committed') {
    await finalizeReconciledPlacedPayment(db, context.job.id, intent, facts);
    return { status: 'confirmed_placed', attempt_id: intent.id, repeat_safe: true };
  }
  if (intent.state === 'aborted') {
    return { status: 'confirmed_not_placed', attempt_id: intent.id, repeat_safe: true };
  }
  if (intent.state !== 'unconfirmed') {
    return { status: 'inconclusive', attempt_id: attemptId, repeat_safe: true };
  }
  if (!facts) return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
  const confirmations = await readPaymentConfirmations(page, facts);
  const matched = selectReconciledConfirmation(confirmations, intent);
  if (!matched) {
    return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
  }
  const reconciled = await intentStore.reconcileUnconfirmed(intent.id, 'placed');
  if (!reconciled) {
    const latest = await intentStore.get(intent.id);
    if (latest?.state === 'committed') {
      await finalizeReconciledPlacedPayment(db, context.job.id, latest, facts, matched.reference);
      return { status: 'confirmed_placed', attempt_id: intent.id, repeat_safe: true };
    }
    if (latest?.state === 'aborted') {
      return { status: 'confirmed_not_placed', attempt_id: intent.id, repeat_safe: true };
    }
    return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
  }
  await finalizeReconciledPlacedPayment(db, context.job.id, reconciled, facts, matched.reference);
  return {
    status: 'confirmed_placed',
    attempt_id: intent.id,
    order_number: matched.reference,
    repeat_safe: false,
  };
}

/**
 * Site-agnostic `pay` entry point:
 * 1. Deterministic `ErrandControlCoordinator.admit()` (blocks `spend: none`, over-cap spend, and `effect_state = 'unknown'` BEFORE judge or Link).
 * 2. Live visual alignment verification via `judge.ts` + viewport screenshot + pinned target digest.
 * 3. Allowlisted processor frame inspection via `payment-destinations.ts` + `inspectPaymentSurface()`.
 * 4. Link SpendRequest / host-card approval / watch-bound `$0` booking commit.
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

  // Deterministic Layer 0/1 admission BEFORE touching the browser judge or payment provider.
  if (payload.operation !== 'reconcile' && coordinator && errand) {
    const admitted = await coordinator.admit({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      actor: 'agent',
      effect: 'pay_via_pay_tool',
    });
    if (!admitted.admitted) {
      if (admitted.reason === 'spend_forbidden') {
        return {
          status: 'stopped',
          reason: 'blocked_policy',
          cause: 'spend_forbidden',
          detail: PAY_MESSAGES.spendForbiddenDetail,
          repeat_safe: true,
        };
      }
      if (admitted.reason === 'effect_outcome_unknown') {
        return {
          status: 'stopped',
          reason: 'needs_principal',
          cause: 'effect_outcome_unknown',
          detail: PAY_MESSAGES.effectUnknownDetail,
          repeat_safe: false,
        };
      }
      if (admitted.reason === 'reconciliation_required') {
        return {
          status: 'stopped',
          reason: 'needs_principal',
          cause: 'reconciliation_required',
          detail: PAY_MESSAGES.reconciliationRequiredDetail,
          repeat_safe: true,
        };
      }
      return {
        status: 'stopped',
        reason: admitted.reason === 'waiting_for_profile' ? 'waiting_for_profile' : 'principal_took_control',
        cause: admitted.reason,
        repeat_safe: false,
      };
    }

    const mandate = parseErrandMandate(errand.mandate_json);
    const declared = payload.summary as DeclaredPaymentSummary | undefined;
    if (declared) {
      const spendCheck = checkSpendMandateAllowance(mandate, {
        currency: declared.currency,
        totalMinor: declared.totalMinor,
        totalText: declared.total,
      });
      if (!spendCheck.ok) {
        return {
          status: 'stopped',
          reason: 'blocked_policy',
          cause: spendCheck.reason,
          detail: spendCheck.detail,
          repeat_safe: true,
        };
      }
    } else if (mandate.spend.mode === 'none') {
      return {
        status: 'stopped',
        reason: 'blocked_policy',
        cause: 'spend_forbidden',
        detail: PAY_MESSAGES.spendForbiddenShort,
        repeat_safe: true,
      };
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
          return reconcilePaymentAttempt(context, page, String(payload.attempt_id));
        }

        // Resume an already-approved intent on this errand if one exists.
        const intentStore = new PaymentIntentStore(db);
        const existingActive = await intentStore.activeForJob(context.job.id);
        if (existingActive?.state === 'approved_ready') {
          return executeAuthorizedPurchase(context, existingActive.id);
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
          if (
            !target.frame.url().startsWith('https://') ||
            (frameSite !== checkoutSite && !isPaymentFrameOriginBound(target.frame.url(), checkoutSite))
          ) {
            return {
              status: 'stopped',
              reason: 'blocked_policy',
              cause: 'unallowlisted_payment_frame',
              detail: PAY_MESSAGES.unallowlistedTargetFrame,
              repeat_safe: false,
            };
          }

          if (
            await hasUnallowlistedCardFrame(page, checkoutSite, {
              signal: context.signal,
              remaining: context.remaining,
            })
          ) {
            return {
              status: 'stopped',
              reason: 'blocked_policy',
              cause: 'unallowlisted_payment_frame',
              detail: PAY_MESSAGES.unallowlistedCardFrame,
              repeat_safe: false,
            };
          }

          const digest = await captureElementSnapshot(page, target.element);
          if (!digest) {
            return { status: 'stopped', reason: 'not_actionable', cause: 'ref_not_found', repeat_safe: true };
          }

          const watchId = typeof payload.watch_id === 'string' ? payload.watch_id : undefined;
          let matchedWatch: WatchRow | undefined;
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
            matchedWatch = await getBrowserWatch(watchId, db);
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

          // Pre-approval visual alignment verification via judge.ts before contacting Link.
          const formatted = `${formatMoney(declared.totalMinor, declared.currency)} ${declared.currency}`;
          const declaredPaymentPayload: Record<string, unknown> = {
            phase: 'pre_approval_verify',
            merchant: declared.merchant,
            site: checkoutSite,
            total: formatted,
            total_minor: declared.totalMinor,
            currency: declared.currency,
            items: declared.items,
            ...(declared.recurring ? { recurring: recurringCadence(declared.recurring) } : {}),
            ...(declared.cancellationTerms ? { cancellation_terms: declared.cancellationTerms } : {}),
          };

          if (coordinator && errand) {
            const aligned = await verifyPaymentCheckoutAlignment({
              context,
              coordinator,
              errand,
              expectedEpoch: errand.control_epoch,
              actor: 'agent',
              page,
              targetRef: targetRef.ref,
              declaredPayment: declaredPaymentPayload,
              ...(matchedWatchBounds ? { watchBounds: matchedWatchBounds as unknown as Record<string, unknown> } : {}),
              expectedTerms: {
                currency: declared.currency,
                totalMinor: declared.totalMinor,
                recurring: declared.recurring,
              },
              ...(paymentJudgeModelOverride ? { judgeModel: paymentJudgeModelOverride } : {}),
            });
            if (!aligned.ok) {
              if (aligned.kind === 'denied') {
                return {
                  status: 'stopped',
                  reason: aligned.reason === 'spend_forbidden' ? 'blocked_policy' : 'needs_principal',
                  cause: aligned.reason,
                  detail: aligned.detail,
                  repeat_safe: false,
                };
              }
              if (aligned.kind === 'state_changed') {
                return {
                  status: 'stopped',
                  reason: 'needs_principal',
                  cause: aligned.reason,
                  detail: PAY_MESSAGES.errandStateChanged(aligned.reason),
                  repeat_safe: false,
                };
              }
              if (aligned.kind === 'not_actionable') {
                return {
                  status: 'stopped',
                  reason: 'not_actionable',
                  cause: aligned.reason,
                  detail: aligned.detail,
                  repeat_safe: true,
                };
              }
              if (aligned.kind === 'veto') {
                return {
                  status: 'stopped',
                  reason: 'blocked_policy',
                  cause: 'judge_veto',
                  detail: aligned.detail || PAY_MESSAGES.judgeVetoFallback,
                  repeat_safe: false,
                };
              }
              if (aligned.kind === 'escalate') {
                return {
                  status: 'stopped',
                  reason: 'needs_principal',
                  cause: 'judge_escalate',
                  detail: aligned.detail || PAY_MESSAGES.judgeEscalateFallback,
                  repeat_safe: true,
                };
              }
              return {
                status: 'stopped',
                reason: 'blocked_policy',
                cause: aligned.reason,
                detail: aligned.detail,
                repeat_safe: false,
              };
            }
          }

          const surface = await inspectPaymentSurface(page, target.element, {
            checkoutSite,
            allowSteeringToken: true,
          });

          const facts: PaymentFacts = {
            flowId: PAYMENT_FLOW_ID,
            site: checkoutSite,
            origin: new URL(liveUrl).origin,
            merchant: declared.merchant,
            currency: declared.currency,
            totalMinor: declared.totalMinor,
            dueNowMinor: declared.totalMinor,
            items: declared.items,
            ...(declared.cancellationTerms ? { cancellationTerms: declared.cancellationTerms } : {}),
            controlLabel: digest.accessibleName || 'Pay',
            targetRef,
            pinnedTargetDigest: digest,
            ...(errand ? { controlEpoch: errand.control_epoch, mandateRevision: errand.mandate_revision } : {}),
            ...(watchId ? { watchId } : {}),
            paymentEntry: {
              kind: surface ? surface.kind : declared.totalMinor === 0 ? 'free_booking' : 'saved_card',
              ...(surface?.kind === 'steering_token' ? { merchantAccountId: surface.merchantAccountId } : {}),
              ...(declared.recurring ? { recurring: declared.recurring } : {}),
            },
          };

          const errandMandate = errand ? parseErrandMandate(errand.mandate_json) : undefined;
          const allowWatchBoundCommit =
            !declared.recurring &&
            errand?.identity_context !== 'principal' &&
            (declared.totalMinor === 0 || errandMandate?.spend.mode !== 'confirm_all');
          const watchCoversSavedCard =
            matchedWatch !== undefined &&
            matchedWatch.approval_id !== null &&
            matchedWatch.approval_finished_at !== null &&
            matchedWatchBounds?.financial !== undefined &&
            declared.totalMinor <= matchedWatchBounds.financial.maxTotalMinor;
          if (
            !surface &&
            watchId &&
            matchedWatch !== undefined &&
            allowWatchBoundCommit &&
            (declared.totalMinor === 0 || watchCoversSavedCard)
          ) {
            return await executeWatchBoundBookingCommit(context, page, target, facts, watchId);
          }

          // No card/LPT form detected (e.g., principal-context saved card on file or bank transfer): escalate to principal.
          if (!surface) {
            return {
              status: 'card_needed',
              site: checkoutSite,
              detail: PAY_MESSAGES.noPaymentSurface,
              repeat_safe: true,
            };
          }

          const picture = await captureViewportPicture(page, checkoutSite);
          if (!picture) {
            return {
              status: 'stopped',
              reason: 'needs_principal',
              cause: 'screenshot_unavailable',
              detail: PAY_MESSAGES.screenshotUnavailable,
              repeat_safe: true,
            };
          }

          const bounds = purchaseBounds(payload, await loadPrincipalClock());
          return await startPaymentIntent(context, facts, bounds, surface, paymentIntentHooks(), { picture });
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
  if (frame.ok && isRecord(frame.data) && frame.data.status === 'requires_action') return;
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
         AND r.status NOT IN ('pending', 'running')
         AND NOT EXISTS (
           SELECT 1 FROM gws_ea_browser_requests active
           WHERE active.job_id = pi.job_id AND active.status IN ('pending', 'running')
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
           AND r.status NOT IN ('pending', 'running')
           AND NOT EXISTS (
             SELECT 1 FROM gws_ea_browser_requests active
             WHERE active.job_id = wc.errand_id AND active.status IN ('pending', 'running')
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
    if (options?.onlyWhenIdle) {
      const active = await db.get<{ id: string }>(
        "SELECT id FROM gws_ea_browser_requests WHERE job_id = ? AND status IN ('pending', 'running') LIMIT 1",
        req.job_id,
      );
      if (active) return;
    }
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
