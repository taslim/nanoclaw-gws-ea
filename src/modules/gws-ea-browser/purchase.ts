import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';

import { forbidden, invalidArgs } from '../../cli/delivery-action.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { requestWake } from '../../request-wake.js';
import { registerApprovalHandler, requestApproval, type RequestPicture } from '../approvals/index.js';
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
import { captureElementSnapshot, verifyBrowserActionAlignment, type JudgeEvaluateFn } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import {
  ensureLeanNavigationGuard,
  ErrandSiteBusyError,
  registrableSite,
  withErrandNavigationGuard,
} from './navigation-guard.js';
import { writeBrowserNotice } from './notices.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  pinBrowserRefs,
  readBrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { pageMayShowSecret } from './page-privacy.js';
import { hasUnallowlistedCardFrame, isPaymentFrameOriginBound } from './payment-destinations.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import {
  executeProviderPaymentCommit,
  revokeIntentInProvider,
  startPaymentIntent,
  type StartPaymentIntentHooks,
  type StartPaymentIntentOptions,
} from './payment-orchestrator.js';
import {
  merchantPaymentProgress,
  readPaymentConfirmationBaseline,
  readPaymentConfirmations,
  waitForPaymentResult,
} from './payment-result.js';
import { inspectPaymentSurface } from './payment-submit.js';
import {
  checkPaymentVerdictAlignment,
  ERRAND_PAYMENT_ORIGIN_LINE,
  formatMoney,
  MAX_PAYMENT_CHANGED_CARDS,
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
import { type BrowserQueue, registerBrowserActionDelivery } from './queue.js';
import { settleAfterAction } from './vendor/settling.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';

export const PURCHASE_APPROVAL = 'browser_purchase';
export const MAX_CHANGED_CARDS = MAX_PAYMENT_CHANGED_CARDS;
export const PURCHASE_CARD_LIFE_MS = PAYMENT_CARD_LIFE_MS;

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
      if (await db.hasTable('gws_ea_browser_errands')) {
        const errand = await db.get<{ browser_session_id: string | null; controller: string }>(
          'SELECT browser_session_id, controller FROM gws_ea_browser_errands WHERE id = ?',
          jobId,
        );
        if (
          errand &&
          errand.browser_session_id === session.id &&
          errand.controller !== 'completed' &&
          errand.controller !== 'cancelled'
        ) {
          live = true;
        }
      }
      if (!live && (await db.hasTable('gws_ea_browser_jobs'))) {
        const job = await db.get<{ browser_session_id: string; cancelled: number; cancel_requested: number }>(
          'SELECT browser_session_id,cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
          jobId,
        );
        if (job && job.browser_session_id === session.id && !job.cancelled && !job.cancel_requested) {
          live = true;
        }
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
  iso(value);
  return (value as string).slice(0, 10);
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
    ...(summary ? { summary } : {}),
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
  await intentStore.attachStatusCard(paymentIntentId, approvalId, {
    statusCardJson: posted ? JSON.stringify(posted) : undefined,
  });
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
  const page = context.runtime.pageForErrand
    ? await context.runtime.pageForErrand(context.job.id, identityContext)
    : await context.page();
  const windowId = context.runtime.tabManagerForErrand?.(context.job.id)?.windowIdForErrand(context.job.id);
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
  const now = new Date().toISOString();
  const claimed = await db.transaction(async () => {
    if (!(await db.hasTable('gws_ea_browser_watch_claims'))) return true;
    const existing = await db.get<{ state: string }>(
      'SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?',
      watchId,
    );
    if (!existing) {
      await db.run(
        `INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at)
         VALUES (?, ?, 'committing', ?, ?, ?, ?)`,
        watchId,
        context.job.id,
        context.request.id,
        context.request.id,
        now,
        now,
      );
      return true;
    }
    if (existing.state !== 'available') return false;
    const updated = await db.run(
      `UPDATE gws_ea_browser_watch_claims
       SET state = 'committing', attempt_id = ?, request_id = ?, commit_started_at = ?, updated_at = ?
       WHERE watch_id = ? AND state = 'available'`,
      context.request.id,
      context.request.id,
      now,
      now,
      watchId,
    );
    return updated.changes > 0;
  });
  if (!claimed) {
    return {
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'watch_already_claimed',
      watch_id: watchId,
      repeat_safe: false,
    };
  }

  const guardInstance = await ensureLeanNavigationGuard(page);
  const [beforeConfirmations, beforePayment] = await Promise.all([
    readPaymentConfirmationBaseline(page, facts),
    merchantPaymentProgress(page, facts),
  ]);
  let pressed = false;
  try {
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
      const fresh = confirmations.find((entry) => !beforeConfirmations.has(entry.reference));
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
      if (await db.hasTable('gws_ea_browser_watch_claims')) {
        await db.run(
          "UPDATE gws_ea_browser_watch_claims SET state = 'booked', updated_at = ? WHERE watch_id = ?",
          new Date().toISOString(),
          watchId,
        );
      }
      if (await db.hasTable('gws_ea_browser_errands')) {
        await new ErrandControlCoordinator(db)
          .recordIndependentEffectProof(context.job.id, {
            source: 'page',
            watchId,
            reference: result.placed.reference,
          })
          .catch(() => undefined);
      }
      return result.placed.outcome;
    }
    if (result.kind === 'declined') {
      if (await db.hasTable('gws_ea_browser_watch_claims')) {
        await db.run(
          "UPDATE gws_ea_browser_watch_claims SET state = 'available', updated_at = ? WHERE watch_id = ?",
          new Date().toISOString(),
          watchId,
        );
      }
      return { status: 'not_placed', reason: 'declined', wording: result.wording, repeat_safe: false };
    }
    if (await db.hasTable('gws_ea_browser_watch_claims')) {
      await db.run(
        "UPDATE gws_ea_browser_watch_claims SET state = 'unknown', updated_at = ? WHERE watch_id = ?",
        new Date().toISOString(),
        watchId,
      );
    }
    if (await db.hasTable('gws_ea_browser_errands')) {
      await new ErrandControlCoordinator(db)
        .markEffectUnknown(context.job.id, 'watch_booking_unconfirmed', { watchId })
        .catch(() => undefined);
    }
    return { status: 'unconfirmed', watch_id: watchId, repeat_safe: false };
  } catch (error) {
    if (!pressed && (await db.hasTable('gws_ea_browser_watch_claims'))) {
      await db.run(
        "UPDATE gws_ea_browser_watch_claims SET state = 'available', updated_at = ? WHERE watch_id = ?",
        new Date().toISOString(),
        watchId,
      );
    } else if (pressed && (await db.hasTable('gws_ea_browser_watch_claims'))) {
      await db.run(
        "UPDATE gws_ea_browser_watch_claims SET state = 'unknown', updated_at = ? WHERE watch_id = ?",
        new Date().toISOString(),
        watchId,
      );
    }
    throw error;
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
  if (intent.state === 'committed') {
    return { status: 'confirmed_placed', attempt_id: intent.id, repeat_safe: true };
  }
  if (intent.state === 'aborted') {
    return { status: 'confirmed_not_placed', attempt_id: intent.id, repeat_safe: true };
  }
  const facts = parseStoredPaymentFacts(intent.facts_json);
  if (!facts) return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
  const confirmations = await readPaymentConfirmations(page, facts);
  const first = confirmations[0];
  if (first) {
    await intentStore.reconcileUnconfirmed(intent.id, 'placed');
    if (await db.hasTable('gws_ea_browser_errands')) {
      await new ErrandControlCoordinator(db)
        .recordIndependentEffectProof(context.job.id, {
          source: 'page',
          intentId: intent.id,
          reference: first.reference,
        })
        .catch(() => undefined);
    }
    return {
      status: 'confirmed_placed',
      attempt_id: intent.id,
      order_number: first.reference,
      repeat_safe: false,
    };
  }
  return { status: 'inconclusive', attempt_id: intent.id, repeat_safe: true };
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
    if (mandate.spend.mode === 'none') {
      return {
        status: 'stopped',
        reason: 'blocked_policy',
        cause: 'spend_forbidden',
        detail: PAY_MESSAGES.spendForbiddenShort,
        repeat_safe: true,
      };
    }
    if (declared && mandate.spend.mode === 'up_to') {
      if (
        declared.currency.toUpperCase() !== mandate.spend.currency.toUpperCase() ||
        declared.totalMinor > mandate.spend.maxMinor
      ) {
        return {
          status: 'stopped',
          reason: 'blocked_policy',
          cause: 'spend_forbidden',
          detail: PAY_MESSAGES.spendCeilingExceeded(
            declared.total,
            declared.currency,
            mandate.spend.maxMinor,
            mandate.spend.currency,
          ),
          repeat_safe: true,
        };
      }
    }
  }

  const page = context.runtime.pageForErrand
    ? await context.runtime.pageForErrand(context.job.id, identityContext)
    : await context.page();
  const windowId = context.runtime.tabManagerForErrand?.(context.job.id)?.windowIdForErrand(context.job.id);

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

          if (await hasUnallowlistedCardFrame(page, checkoutSite)) {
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
            const judged = await verifyBrowserActionAlignment({
              coordinator,
              errandId: errand.id,
              expectedEpoch: errand.control_epoch,
              actor: 'agent',
              primitive: 'click',
              declaredEffect: 'pay_via_pay_tool',
              page,
              tabId: 'primary',
              targetRef: targetRef.ref,
              isFormSubmitOrCheckout: true,
              declaredPayment: declaredPaymentPayload,
              skipTrialClick: true,
              ...(paymentJudgeModelOverride ? { evaluateJudge: paymentJudgeModelOverride } : {}),
            });
            if (judged.status === 'allow' && judged.witness) {
              await judged.witness.dispose().catch(() => undefined);
            }
            if (judged.status === 'denied') {
              return {
                status: 'stopped',
                reason: judged.reason === 'spend_forbidden' ? 'blocked_policy' : 'needs_principal',
                cause: judged.reason,
                detail: judged.detail,
                repeat_safe: false,
              };
            }
            if (judged.status === 'cancelled_by_state_change') {
              return {
                status: 'stopped',
                reason: 'needs_principal',
                cause: judged.reason,
                detail: PAY_MESSAGES.errandStateChanged(judged.reason),
                repeat_safe: false,
              };
            }
            if (judged.status === 'not_actionable') {
              return {
                status: 'stopped',
                reason: 'not_actionable',
                cause: judged.reason,
                detail: judged.detail,
                repeat_safe: true,
              };
            }
            if (judged.status === 'veto' || judged.status === 'halted_repeated_veto') {
              return {
                status: 'stopped',
                reason: 'blocked_policy',
                cause: 'judge_veto',
                detail: judged.reason || PAY_MESSAGES.judgeVetoFallback,
                repeat_safe: false,
              };
            }
            if (judged.status === 'escalate') {
              // In principal context, `pay` itself requests explicit principal confirmation (Link SpendRequest or approval card),
              // so a forced principal-commit escalation where Haiku returned a clean `allow` proceeds into approval.
              const cleanPrincipalProceedToApproval =
                judged.escalateOnlyForced &&
                judged.verdict?.verdict === 'allow' &&
                judged.verdict.aria_matches_visual &&
                !judged.verdict.prompt_injection_detected;
              if (!cleanPrincipalProceedToApproval) {
                return {
                  status: 'stopped',
                  reason: 'needs_principal',
                  cause: 'judge_escalate',
                  detail: judged.reason || PAY_MESSAGES.judgeEscalateFallback,
                  repeat_safe: true,
                };
              }
            }
            const verdictDrift = checkPaymentVerdictAlignment(judged.verdict, {
              currency: declared.currency,
              totalMinor: declared.totalMinor,
              recurring: declared.recurring,
            });
            if (!verdictDrift.ok) {
              return {
                status: 'stopped',
                reason: 'blocked_policy',
                cause: verdictDrift.reason,
                detail: verdictDrift.detail,
                repeat_safe: false,
              };
            }
          }

          const watchId = typeof payload.watch_id === 'string' ? payload.watch_id : undefined;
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

          // Watch-bound $0 or merchant-saved-card wake_to_book commit with upfront watch approval.
          if (!surface && watchId && declared.totalMinor === 0) {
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

          const bounds = purchaseBounds(payload, await loadPrincipalClock());
          return await startPaymentIntent(context, facts, bounds, surface, paymentIntentHooks(), { picture });
        } finally {
          await disposeBrowserRefs(refs);
        }
      },
    );
  } catch (error) {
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

export const purchaseAction: BrowserQueuedAction = {
  validate: validatePurchaseRequest,
  execute: executeBrowserPurchase,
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
  const session = await getSession(request.session_id);
  if (!session) return;
  const data =
    frame.ok && isRecord(frame.data)
      ? frame.data
      : {
          status: 'stopped',
          reason: frame.ok ? 'browser_unavailable' : frame.error.code,
        };
  try {
    await writeBrowserNotice(
      session,
      `browser-commit-${request.id}`,
      JSON.stringify({
        ...data,
        type: 'browser_purchase_outcome',
        job: request.job_id,
        intent_id: intentId,
      }),
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  void requestWake(session, 'browser-purchase-outcome').catch(() => undefined);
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
};

export function registerBrowserPurchaseDelivery(queue: () => BrowserQueue): void {
  getPurchaseQueue = queue;
  registerBrowserActionDelivery('purchase', queue);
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
}

export async function recordUnknownBrowserPurchaseRequest(requestId: string): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return;
  const req = await db.get<{ job_id: string }>('SELECT job_id FROM gws_ea_browser_requests WHERE id = ?', requestId);
  if (!req) return;
  const active = await new PaymentIntentStore(db).activeForJob(req.job_id);
  if (active?.state === 'committing') {
    await new PaymentIntentStore(db).markUnconfirmed(active.id);
    if (await db.hasTable('gws_ea_browser_errands')) {
      await new ErrandControlCoordinator(db)
        .markEffectUnknown(req.job_id, 'payment_request_interrupted_during_commit', { intentId: active.id })
        .catch(() => undefined);
    }
  }
}
