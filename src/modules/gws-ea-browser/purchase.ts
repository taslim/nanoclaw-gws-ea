import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import {
  checkoutChanging,
  purchaseCommitNotice,
  purchaseMessage,
  purchaseInvariantMessage,
  purchaseCardTitle,
  purchaseCardWithdrawal,
  purchaseApprovalExpired,
} from './purchase-wording.js';
import { createHash } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright-core';
import { cardQuestionTooLong } from '../../channels/ask-question.js';
import { forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import type { DbDriver } from '../../db/driver.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { requestWake } from '../../request-wake.js';
import { registerApprovalHandler, requestApproval, type RequestPicture } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import {
  freePressScope,
  PurchaseAuthorityError,
  PurchaseAuthorityStore,
  notifyPurchaseOutcome,
  notifyPurchaseWaiters,
  type SpendingAuthority,
} from './authority.js';
import {
  detachPurchaseCards,
  ERRAND_ORIGIN_LINE,
  finishPurchaseCardWithdrawals,
  MAX_CHANGED_CARDS,
  notifyPurchaseCard,
  PURCHASE_CARD_LIFE_MS,
  renderPurchaseCard,
  type PurchaseCard,
} from './cards.js';
import { BrowserActivationError } from './activation.js';
import { cancelBrowserJobInTransaction, finishBrowserJobCancellation } from './cancel.js';
import { checkoutPicture, connectorCheckoutPicture } from './checkout-picture.js';
import {
  activateControl,
  BrowserSiteBusyError,
  classifyActivation,
  ensureBrowserNavigationGuard,
  framesUnreadyStop,
  withBrowserJobNavigation,
} from './commit-classifier.js';
import {
  type ConfirmationEvidence,
  readConfirmationBaseline,
  readConfirmations,
  readPageLines,
  showsCharge,
} from './confirmation.js';
import {
  connectorConsent,
  declaredPurchaseFacts,
  parseDeclaredCharge,
  readConnectorCheckout,
  type ConnectorCheckout,
} from './connector-checkout.js';
import {
  BrowserConsentStop,
  consentStopsForAgent,
  recordConsentGrant,
  runConsentPass,
  type ConsentAgreement,
} from './consent.js';
import { SiteLeaseStore } from './leases.js';
import { nativeClick } from './native-click.js';
import { BrowserStore, type BrowserRequest } from './db.js';
import { registrableSite } from './navigation-guard.js';
import {
  genericCheckoutBooks,
  hasPurchaseTotal,
  materialPurchaseChange,
  type PurchaseBounds,
  type PurchaseFacts,
} from './fingerprint.js';
import { pressFreeCheckout, type FreePressAnswer } from './free-press.js';
import {
  genericCheckoutSignature,
  isGenericConfirmationOrigin,
  pressRefusal,
  pressRefusalWording,
  readGenericPostPressEvidence,
} from './generic-signature.js';
import { stopForUnapprovedCommit, type IncidentKind, type UnapprovedCommit } from './incidents.js';
import { readIsoTime, zonedInstant } from './iso-time.js';
import type { MerchantCheckoutRead, MerchantPurchaseEvidence, MerchantSignature } from './merchant-contract.js';
import {
  freeCheckoutOf,
  merchantSignatureFor,
  readMerchantPurchase,
  readMerchantPurchaseEvidence,
  type FreeCheckout,
} from './merchant-read.js';
import { captureBrowserDiagnosticRefusal } from './diagnostics.js';
import { BrowserRefError, disposeBrowserRefs, observePage, pinBrowserRefs, readBrowserRef } from './observe.js';
import { browserAvailability } from './availability.js';
import type { BrowserOperationContext } from './actions.js';

const CONFIRMATION_LOAD_MS = 5_000;

function sameConfirmation(left: ConfirmationEvidence, right: ConfirmationEvidence): boolean {
  return (
    left.reference === right.reference &&
    left.charged?.amountMinor === right.charged?.amountMinor &&
    left.charged?.currency === right.charged?.currency
  );
}

async function placedByJob(context: BrowserOperationContext, evidence: ConfirmationEvidence): Promise<boolean> {
  const { charged } = evidence;
  if (!charged) return false;
  const approved = await context.store.db.all<{ facts_json: string }>(
    `SELECT authority.facts_json FROM gws_ea_browser_purchase_attempts attempt
     JOIN gws_ea_browser_authorities authority ON authority.id = attempt.authority_id
     WHERE attempt.job_id = ? AND attempt.resolution = 'committed' AND attempt.merchant_record_id = ?`,
    context.job.id,
    evidence.reference,
  );
  return approved.some(({ facts_json }) => {
    const facts = JSON.parse(facts_json) as Pick<PurchaseFacts, 'currency' | 'totalMinor'>;
    return facts.currency === charged.currency && charged.amountMinor <= facts.totalMinor;
  });
}

async function unapprovedCommit(
  context: BrowserOperationContext,
  page: Page,
  site: string | undefined,
  before: readonly ConfirmationEvidence[],
): Promise<UnapprovedCommit | undefined> {
  if (page.isClosed()) return undefined;
  await page
    .waitForLoadState('domcontentloaded', { timeout: Math.min(CONFIRMATION_LOAD_MS, context.remaining()) })
    .catch(() => undefined);
  for (const evidence of await readConfirmations(page)) {
    if (!showsCharge(evidence) || before.some((shown) => sameConfirmation(shown, evidence))) continue;
    if (await placedByJob(context, evidence)) continue;
    return { site: site ?? registrableSite(evidence.source) ?? new URL(evidence.source).hostname, evidence };
  }
  return undefined;
}

import { writeBrowserNotice } from './notices.js';
import { PaymentIntentStore, type PaymentIntentRow } from './payment-intent-store.js';
import {
  executeProviderPaymentCommit,
  revokeIntentInProvider,
  startPaymentIntent,
  type StartPaymentIntentHooks,
} from './payment-orchestrator.js';
import { notifyPendingUnconfirmed } from './purchase-outcome.js';
import { type BrowserQueue, registerBrowserActionDelivery } from './queue.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import { evidenceMatchesAttempt, reconcilePurchaseAttempt } from './reconciliation.js';
import { deriveReservationGuaranteeAuthority } from './reservation-guarantee.js';
import { principalClock, loadPrincipalClock, type PrincipalClock } from './watch-policy.js';
import { assistantWebAddress } from './web-address.js';

export const PURCHASE_APPROVAL = 'browser_purchase';
export { MAX_CHANGED_CARDS, PURCHASE_CARD_LIFE_MS };
/** How many presses one approval covers on a checkout whose steps each ask to commit. */
const MAX_APPROVED_PRESSES = 3;
let getPurchaseQueue: (() => BrowserQueue) | undefined;
let commitsReady = false;

export const browserPurchaseGuard = defineGuardedAction({
  action: 'gws_ea_browser.purchase',
  grantActionName: PURCHASE_APPROVAL,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload }) {
    if (actor.kind !== 'agent' || !actor.sessionId) return DENY(purchaseMessage('live'));
    const session = await getSession(actor.sessionId);
    const db = getDb();
    const job =
      typeof payload.jobId === 'string'
        ? await db.get<{ browser_session_id: string; cancelled: number; cancel_requested: number }>(
            'SELECT browser_session_id,cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
            payload.jobId,
          )
        : undefined;
    if (
      !session ||
      !(await new BrowserStore(db).jobForSession(session, false)) ||
      session.agent_group_id !== actor.agentGroupId ||
      job?.browser_session_id !== session.id ||
      job.cancelled ||
      job.cancel_requested ||
      session.status !== 'active'
    )
      return DENY(purchaseMessage('noLiveJob'));
    if (!(await browserAvailability()).available) return DENY(purchaseMessage('disabled'));
    const principal = await principalApproverUserId();
    return principal ? HOLD(purchaseMessage('principal'), principal) : DENY(noVerifiedPrincipalMessage());
  },
});
function cardPayload(card: PurchaseCard): Record<string, unknown> {
  return { cardId: card.id, jobId: card.job_id };
}
function stableId(prefix: string, value: string): string {
  return `${prefix}-${createHash('sha256').update(value).digest('hex')}`;
}

/** What the consent engine leaves a checkout's press carrying: its agreements and the extras the site keeps. */
interface CheckoutConsent {
  readonly agreements: readonly ConsentAgreement[];
  readonly addOns: readonly string[];
  readonly changed: boolean;
}

async function checkoutConsent(
  context: BrowserExecutionContext,
  page: Page,
  element: ElementHandle,
): Promise<({ readonly status: 'ready' } & CheckoutConsent) | { readonly status: 'unsettled' }> {
  const consent = await runConsentPass(page, element, {
    purchase: true,
    scope: { jobId: context.job.id, db: context.store.db },
    assertActive: context.assertActive,
  });
  if (consent.status === 'unsettled') return { status: 'unsettled' };
  if (consent.status !== 'ready') throw new Error(purchaseMessage('consentFacts'));
  return consent;
}

/** The merchant's facts with the checkout's consent facts, which the card shows and the commit compares. */
function withConsent(facts: PurchaseFacts, consent: CheckoutConsent): PurchaseFacts {
  return {
    ...facts,
    ...(consent.agreements.length ? { agreements: [...consent.agreements] } : {}),
    ...(consent.addOns.length ? { addOns: [...consent.addOns] } : {}),
  };
}

async function readWithConsent(
  context: BrowserExecutionContext,
  page: Page,
  element: ElementHandle,
  initial: PurchaseFacts,
): Promise<{ status: 'ready'; facts: PurchaseFacts } | Exclude<MerchantCheckoutRead, { status: 'ready' }>> {
  const consent = await checkoutConsent(context, page, element);
  if (consent.status !== 'ready') return { status: 'checkout_lapsed' };
  if (!initial.generic && !consent.changed) return { status: 'ready', facts: withConsent(initial, consent) };
  const after = await readMerchantPurchase(page, element);
  if ('element' in after && after.element !== element) await after.element.dispose();
  if (after.status !== 'ready') return after;
  return { status: 'ready', facts: withConsent(after.facts, consent) };
}

/** A real calendar date, or a date and time with an explicit UTC offset normalized to UTC. */
function iso(value: unknown): string {
  const parsed = readIsoTime(value, 'optional');
  if (!parsed) throw invalidArgs(purchaseMessage('iso'));
  return parsed;
}
/** Merchants quote delivery as calendar dates, so a window bound is the date it names in its own offset. */
function calendarDate(value: unknown): string {
  iso(value);
  return (value as string).slice(0, 10);
}
export function validatePurchaseRequest(content: Record<string, unknown>): Record<string, unknown> {
  if (
    Object.keys(content).some(
      (key) =>
        ![
          'action',
          'requestId',
          'operation',
          'target',
          'attempt_id',
          'delivery_window',
          'needed_by',
          'budget_ms',
          'charge',
        ].includes(key),
    )
  )
    throw invalidArgs(purchaseMessage('unknownField'));
  const operation = content.operation ?? 'commit';
  if (operation !== 'commit' && operation !== 'reconcile') throw invalidArgs(purchaseMessage('operation'));
  const ref = readBrowserRef(content.target, purchaseMessage('target'));
  if (operation === 'reconcile') {
    if (
      typeof content.attempt_id !== 'string' ||
      !content.attempt_id ||
      content.delivery_window !== undefined ||
      content.needed_by !== undefined ||
      content.charge !== undefined
    )
      throw invalidArgs(purchaseMessage('reconcile'));
    return { operation, target: ref, attempt_id: content.attempt_id };
  }
  if (content.attempt_id !== undefined) throw invalidArgs(purchaseMessage('attempt'));
  let deliveryWindow: PurchaseBounds['deliveryWindow'];
  if (content.delivery_window !== undefined) {
    if (
      !isRecord(content.delivery_window) ||
      Object.keys(content.delivery_window).some((key) => !['start', 'end'].includes(key))
    )
      throw invalidArgs(purchaseMessage('window'));
    deliveryWindow = {
      start: calendarDate(content.delivery_window.start),
      end: calendarDate(content.delivery_window.end),
    };
    if (deliveryWindow.start > deliveryWindow.end) throw invalidArgs(purchaseMessage('windowOrder'));
  }
  const neededBy = content.needed_by === undefined ? undefined : iso(content.needed_by);
  if (content.charge !== undefined) parseDeclaredCharge(content.charge);
  return {
    operation,
    target: ref,
    ...(deliveryWindow ? { delivery_window: deliveryWindow } : {}),
    ...(neededBy ? { needed_by: neededBy } : {}),
    ...(content.charge !== undefined ? { charge: content.charge } : {}),
  };
}
/** A date-only needed-by is the end of that day on the principal's clock. */
export function purchaseBounds(payload: Record<string, unknown>, clock: PrincipalClock): PurchaseBounds {
  const bounds: PurchaseBounds = {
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

/** How many cards a job's checkout on `site` was sent again for, each naming what changed. */
async function changedCards(db: DbDriver, jobId: string, site: string): Promise<number> {
  const cards = await db.all<{ facts_json: string }>(
    'SELECT facts_json FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND change_text IS NOT NULL',
    jobId,
  );
  return cards.filter((card) => (JSON.parse(card.facts_json) as PurchaseFacts).site === site).length;
}

/**
 * A purchase that waits on an earlier one on its merchant: browsing the site goes on, and the host wakes the job
 * once the earlier one's outcome is recorded. An earlier one settled between the refusal and this wait leaves the
 * checkout to be read afresh.
 */
async function waitOnEarlierPurchase(
  context: BrowserExecutionContext,
  site: string,
  exceptions: readonly string[] = [],
): Promise<Record<string, unknown>> {
  return (await new PurchaseAuthorityStore(context.store.db).waitOnEarlier(context.job.id, site, exceptions))
    ? { status: 'waiting_on_earlier', site, repeat_safe: true }
    : { status: 'checkout_lapsed', repeat_safe: true };
}

/** Stops a job whose checkout kept changing: its cards are withdrawn and its page closed. The agent reports. */
async function stopChangingCheckout(context: BrowserExecutionContext): Promise<void> {
  let stop: Awaited<ReturnType<typeof cancelBrowserJobInTransaction>> | undefined;
  try {
    stop = await context.store.db.transaction(async () => {
      stop = await cancelBrowserJobInTransaction(context.job.thread_id, context.store);
      return stop;
    });
  } catch (error) {
    stop?.settlementLock?.releaseAll();
    throw error;
  }
  await finishBrowserJobCancellation(stop, undefined, context.request.id);
}

/** What a purchase card carries beyond its facts. */
interface PurchaseCardOptions {
  /** The line the card opens with: what changed, or that an earlier approval expired. */
  readonly change?: string;
  /** Whether `change` counts toward the checkout's cap: an expired approval's fresh card does not. */
  readonly material?: boolean;
  /** The connector payment the card approves, whose credential is capped at the card's total. */
  readonly paymentIntentId?: string;
  /** A picture taken already; without one the card takes its own of the checkout `facts` name. */
  readonly picture?: RequestPicture | null;
}

async function requestPurchaseCard(
  context: BrowserExecutionContext,
  facts: PurchaseFacts,
  bounds: PurchaseBounds,
  { change, material = change !== undefined, paymentIntentId, picture: given }: PurchaseCardOptions = {},
): Promise<Record<string, unknown>> {
  const db = context.store.db;
  const abortLinkedIntent = async (reason: string): Promise<void> => {
    if (!paymentIntentId) return;
    await new PaymentIntentStore(db).abortToRevokingOrAborted(paymentIntentId, ['awaiting_approval'], reason);
  };
  const authorities = new PurchaseAuthorityStore(db);
  const exceptions = await authorities.unresolved(facts.site);
  const id = stableId('card', context.request.id);
  const prior = await db.get<PurchaseCard>(
    'SELECT * FROM gws_ea_browser_purchase_cards WHERE request_id = ?',
    context.request.id,
  );
  if (prior)
    return {
      status:
        prior.status === 'open'
          ? 'awaiting_principal'
          : prior.status === 'superseded' || prior.status === 'approved'
            ? 'withdrawn'
            : prior.status,
      card_id: prior.id,
      repeat_safe: false,
    };
  if (change && material && (await changedCards(db, context.job.id, facts.site)) >= MAX_CHANGED_CARDS) {
    await abortLinkedIntent('change_cap_reached');
    return checkoutChanging(change);
  }
  const payload = { cardId: id, jobId: context.job.id, ...(paymentIntentId ? { paymentIntentId } : {}) };
  const decision = await guard(browserPurchaseGuard, {
    actor: { kind: 'agent', agentGroupId: context.session.agent_group_id, sessionId: context.session.id },
    payload,
  });
  if (decision.effect === 'deny') {
    await abortLinkedIntent('denied');
    throw forbidden(decision.reason);
  }
  if (decision.effect !== 'hold') {
    await abortLinkedIntent('not_held');
    throw forbidden(purchaseMessage('notHeld'));
  }
  // The card's picture, taken before anything durable changes; complete cards can still post without one,
  // while screenshot-reviewed generic cards require a safe capture and fail closed to facts_incomplete without it.
  // When a replacement card fails capture, retire the stale prior authority/pending commit and release its lease.
  const picture = given === undefined ? await checkoutPicture(context, facts) : given;
  if (facts.generic?.review && !picture) {
    await abortLinkedIntent('review_capture_failed');
    if (change !== undefined) {
      const retired = await db.transaction(async () => ({
        cards: await detachPurchaseCards(context.job.id, 'superseded'),
        waitingJobs: await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      }));
      await context.wakeWaiters(retired.waitingJobs, `review-capture-failed-${id}`);
      await finishPurchaseCardWithdrawals(retired.cards, purchaseCardWithdrawal());
    }
    return { status: 'facts_incomplete', missing: [...facts.generic.review.missing], repeat_safe: true };
  }
  const expires = new Date(Date.now() + PURCHASE_CARD_LIFE_MS).toISOString();
  let detached: {
    cards: Awaited<ReturnType<typeof detachPurchaseCards>>;
    recorded: Awaited<ReturnType<PurchaseAuthorityStore['recordedNotPlaced']>>;
    waitingJobs: string[];
  };
  let approvalId: string | null;
  let tooLong: string | undefined;
  try {
    detached = await db.transaction(async () => {
      const job = await db.get<{ cancelled: number; cancel_requested: number }>(
        'SELECT cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
        context.job.id,
      );
      if (!job || job.cancelled || job.cancel_requested) throw forbidden(purchaseMessage('cancelled'));
      const old = await detachPurchaseCards(context.job.id, 'superseded');
      const recorded = await authorities.recordedNotPlaced(facts.site);
      await db.run(
        `INSERT INTO gws_ea_browser_purchase_cards(id,job_id,request_id,status,facts_json,bounds_json,exception_ids_json,expires_at,created_at,change_text)
        VALUES(?,?,?,'open',?,?,?,?,?,?)`,
        id,
        context.job.id,
        context.request.id,
        JSON.stringify(facts),
        JSON.stringify(bounds),
        JSON.stringify(exceptions),
        expires,
        new Date().toISOString(),
        material ? (change ?? null) : null,
      );
      await db.run(
        "UPDATE gws_ea_browser_site_leases SET state = 'purchase',updated_at = ? WHERE site = ? AND job_id = ?",
        new Date().toISOString(),
        facts.site,
        context.job.id,
      );
      return {
        cards: old,
        recorded,
        waitingJobs: await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id),
      };
    });
    await context.wakeWaiters(detached.waitingJobs, `superseded-${id}`);
    await finishPurchaseCardWithdrawals(detached.cards, purchaseCardWithdrawal());
    const earlier = { unresolved: exceptions.length, recordedNotPlaced: detached.recorded };
    const title = purchaseCardTitle();
    const question = renderPurchaseCard(facts, bounds, earlier, await loadPrincipalClock(), change, {
      alias: await assistantWebAddress(),
      pictured: picture !== null,
    });
    tooLong = cardQuestionTooLong(title, `${question}\n\n${ERRAND_ORIGIN_LINE}`);
    approvalId = tooLong
      ? null
      : await requestApproval({
          session: context.session,
          agentName: 'browser',
          action: PURCHASE_APPROVAL,
          payload,
          title,
          question,
          approverUserId: decision.approverUserId,
          expiresAt: expires,
          originLine: ERRAND_ORIGIN_LINE,
          details: {
            facts: {
              site: facts.site,
              ...(hasPurchaseTotal(facts) ? { total_minor: String(facts.totalMinor), currency: facts.currency } : {}),
            },
          },
          pictures: [picture],
          requirePictures: Boolean(facts.generic?.review),
        });
  } catch (error) {
    await abortLinkedIntent('card_request_failed');
    await db
      .run("UPDATE gws_ea_browser_purchase_cards SET status = 'withdrawn' WHERE id = ? AND status = 'open'", id)
      .catch(() => undefined);
    await context
      .wakeWaiters(await new SiteLeaseStore(db).releaseUnheldPurchases(context.job.id), `card-request-failed-${id}`)
      .catch(() => undefined);
    throw error;
  }
  // A synchronous card click may already have created the authority; never reopen its logical card.
  if (approvalId) {
    // The principal has now seen this site's recorded not-placed answers: no later card repeats them.
    await authorities.markRecordedShown(detached.recorded, id);
    const posted = await getPendingApproval(approvalId);
    if (posted)
      await db.run(
        'UPDATE gws_ea_browser_purchase_cards SET approval_json = ? WHERE id = ?',
        JSON.stringify(posted),
        id,
      );
    await db.run(
      'UPDATE gws_ea_browser_purchase_cards SET approval_id = ? WHERE id = ? AND approval_id IS NULL',
      approvalId,
      id,
    );
  } else {
    await abortLinkedIntent(tooLong ? 'card_too_long' : 'card_delivery_failed');
    await db.run("UPDATE gws_ea_browser_purchase_cards SET status = 'withdrawn' WHERE id = ? AND status = 'open'", id);
    await context.wakeWaiters(
      await new SiteLeaseStore(db).release(context.job.id, facts.site),
      `${tooLong ? 'card-too-long' : 'card-delivery-failed'}-${id}`,
    );
  }
  return {
    status: approvalId ? 'awaiting_principal' : 'withdrawn',
    ...(tooLong ? { reason: 'card_too_long' } : {}),
    card_id: id,
    repeat_safe: false,
  };
}

registerApprovalHandler(
  PURCHASE_APPROVAL,
  async ({ session, payload, approval, userId }) => {
    if (!(await isVerifiedPrincipalUser(userId)) || userId !== approval.approver_user_id) return;
    const card =
      typeof payload.cardId === 'string'
        ? await getDb().get<PurchaseCard>('SELECT * FROM gws_ea_browser_purchase_cards WHERE id = ?', payload.cardId)
        : undefined;
    if (
      !card ||
      card.job_id !== payload.jobId ||
      (card.approval_id !== null && card.approval_id !== approval.approval_id)
    )
      return;
    const paymentIntentId = typeof payload.paymentIntentId === 'string' ? payload.paymentIntentId : undefined;
    const decision = await guard(browserPurchaseGuard, {
      actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
      payload: { ...cardPayload(card), ...(paymentIntentId ? { paymentIntentId } : {}) },
      grant: approval,
    });
    if (decision.effect !== 'allow') return;
    let authorityId: string | undefined;
    await getDb().transaction(async () => {
      const current = await getDb().get<PurchaseCard>(
        'SELECT * FROM gws_ea_browser_purchase_cards WHERE id = ?',
        card.id,
      );
      const job = await getDb().get<{ cancelled: number; cancel_requested: number }>(
        'SELECT cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
        card.job_id,
      );
      if (
        !(await isVerifiedPrincipalUser(userId)) ||
        !current ||
        !job ||
        job.cancelled ||
        job.cancel_requested ||
        current.expires_at <= new Date().toISOString()
      )
        return;
      const authority = new PurchaseAuthorityStore();
      const id = stableId('authority', card.id);
      if (current.status !== 'open' && !(current.status === 'approved' && (await authority.get(id)))) return;
      if (paymentIntentId) {
        const promoted = await new PaymentIntentStore().promoteApproved(paymentIntentId, { authorityId: id });
        if (!promoted) return;
      }
      const facts = JSON.parse(card.facts_json) as PurchaseFacts;
      const durableAuthority = await authority.create({
        id,
        jobId: card.job_id,
        approvalId: approval.approval_id,
        cardId: card.id,
        ...(paymentIntentId ? { paymentIntentId } : {}),
        kind: 'checkout',
        facts,
        bounds: JSON.parse(card.bounds_json) as PurchaseBounds,
        exceptionIds: JSON.parse(card.exception_ids_json) as string[],
        attemptId: stableId('attempt', card.id),
        expiresAt: card.expires_at,
      });
      // The card's agreements stand approved where they were read, as a consent card's would: no second card asks again.
      for (const agreement of facts.agreements ?? [])
        await recordConsentGrant(getDb(), {
          site: agreement.site,
          origin: agreement.origin,
          wording: agreement.wording,
          approvalId: approval.approval_id,
          principalUserId: userId,
        });
      await getDb().run(
        "UPDATE gws_ea_browser_purchase_cards SET status = 'approved',approval_id = ?,approval_json = ? WHERE id = ?",
        approval.approval_id,
        JSON.stringify(approval),
        card.id,
      );
      if (durableAuthority.state !== 'live') return;
      await getDb().run(
        'INSERT INTO gws_ea_browser_pending_commits(authority_id) VALUES(?) ON CONFLICT(authority_id) DO NOTHING',
        id,
      );
      authorityId = id;
    });
    // Acceptance is quick and never awaits a browser operation. Early host replay persists only.
    if (authorityId && commitsReady && getPurchaseQueue) await enqueuePurchaseCommit(getPurchaseQueue(), authorityId);
  },
  // A decline settles its outcome durably before the approval can be removed.
  { restartSafe: true, rejectionNote: () => null, finalizeRejection: settlePurchaseCardOutcome },
);

async function settlePurchaseCardOutcome({ approval, outcome, reason }: ApprovalResolvedEvent): Promise<void> {
  if (approval.action !== PURCHASE_APPROVAL || outcome === 'approve') return;
  const payload = JSON.parse(approval.payload) as { cardId?: string; paymentIntentId?: string };
  if (!payload.cardId) return;
  const status = outcome === 'reject' ? 'rejected' : outcome;
  if (payload.paymentIntentId && (await getDb().hasTable('gws_ea_browser_payment_intents'))) {
    await new PaymentIntentStore().abortToRevokingOrAborted(payload.paymentIntentId, ['awaiting_approval'], status);
  }
  await getDb().run(
    "UPDATE gws_ea_browser_purchase_cards SET status = ? WHERE id = ? AND status = 'open'",
    status,
    payload.cardId,
  );
  await notifyPurchaseCard(payload.cardId, status, reason);
  const card = await getDb().get<PurchaseCard>(
    'SELECT * FROM gws_ea_browser_purchase_cards WHERE id = ?',
    payload.cardId,
  );
  if (card && getPurchaseQueue) {
    const queue = getPurchaseQueue();
    await queue.wakeWaiters(await queue.leases.releaseUnheldPurchases(card.job_id), `card-${card.id}-${status}`);
  }
}

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'reject') await settlePurchaseCardOutcome(event);
});

/**
 * What proves a press placed its purchase, and the merchant's record of it: a reviewed signature's record, or
 * — immediately after the host's own press — a newly appeared generic confirmation whose reference was not
 * already visible on the page before pressing.
 */
async function verifyPlaced(
  page: Page,
  authority: SpendingAuthority,
  store: PurchaseAuthorityStore,
  facts: PurchaseFacts,
  beforeConfirmations: ReadonlySet<string> | undefined,
  confirmations?: readonly ConfirmationEvidence[],
): Promise<
  { outcome: Record<string, unknown>; evidence: MerchantPurchaseEvidence; recordAccount: string | null } | undefined
> {
  const attempt = await store.attempt(authority.attempt_id);
  if (!attempt) return undefined;
  if (facts.generic) {
    const matched = beforeConfirmations
      ? await readGenericPostPressEvidence(page, facts, beforeConfirmations, confirmations)
      : undefined;
    if (!matched) return undefined;
    if (matched.recordAccount !== null && !evidenceMatchesAttempt(matched.evidence, attempt)) return undefined;
    return {
      evidence: matched.evidence,
      recordAccount: matched.recordAccount,
      outcome: {
        status: genericCheckoutBooks(facts) ? 'booked' : 'placed',
        order_number: matched.evidence.recordId,
        evidence: matched.evidence,
        repeat_safe: false,
      },
    };
  }
  const evidence = await readMerchantPurchaseEvidence(page, facts);
  if (evidence?.resolution !== 'committed' || !evidenceMatchesAttempt(evidence, attempt)) return undefined;
  return {
    evidence,
    recordAccount: evidence.account,
    outcome: {
      status: evidence.reservation ? 'booked' : 'placed',
      order_number: evidence.recordId,
      evidence,
      repeat_safe: false,
    },
  };
}

/** A checkout's next step after an approved press that placed nothing. */
type CheckoutStep =
  /** Another step to press under the same approval. */
  | { kind: 'next'; element: ElementHandle; facts: PurchaseFacts }
  /** Another step whose facts changed: a new card. */
  | { kind: 'changed'; facts: PurchaseFacts; change: string }
  /** The same step came back with a decline: not placed. */
  | { kind: 'declined'; wording: string }
  /** The same step came back, or anything else: no page proof either way. */
  | { kind: 'unconfirmed' };

/**
 * Reads a generic checkout after an approved press that placed nothing. It presses on only when the page moved to a
 * different step (the pressed control gone, or the commit label changed), shows no error or decline wording, and
 * nothing material changed.
 */
async function nextCheckoutStep(
  context: BrowserExecutionContext,
  page: Page,
  pressed: string,
  approved: PurchaseFacts,
  bounds: PurchaseBounds,
): Promise<CheckoutStep> {
  const lines = await readPageLines(page);
  const refusal = pressRefusal(lines);
  const next = await readMerchantPurchase(page);
  if (next.status === 'free') await next.element.dispose();
  const same = next.status !== 'ready' || next.facts.control.label === pressed;
  if (next.status !== 'ready' || same || refusal) {
    if (next.status === 'ready') await next.element.dispose();
    const decline = same && refusal === 'declined' ? pressRefusalWording(lines) : undefined;
    return decline ? { kind: 'declined', wording: decline } : { kind: 'unconfirmed' };
  }
  const consented = await readWithConsent(context, page, next.element, next.facts);
  if (consented.status !== 'ready') {
    await next.element.dispose();
    return { kind: 'unconfirmed' };
  }
  const facts = consented.facts;
  const change = materialPurchaseChange(approved, facts, bounds);
  if (change) {
    await next.element.dispose();
    return { kind: 'changed', facts, change };
  }
  return { kind: 'next', element: next.element, facts };
}

/** What a commit's non-ready read answers: the checkout to rebuild, or what keeps it from a card. */
function unreadyCommit(read: Exclude<MerchantCheckoutRead, { status: 'ready' }>): Record<string, unknown> {
  switch (read.status) {
    case 'free':
    case 'checkout_lapsed':
      return { status: 'checkout_lapsed', repeat_safe: true };
    case 'facts_incomplete':
      return { status: read.status, missing: [...read.missing], repeat_safe: false };
    case 'card_needed':
    case 'terms_unavailable':
      return { status: read.status, repeat_safe: false };
    default: {
      const unknown: never = read;
      throw new Error(purchaseInvariantMessage(unknown));
    }
  }
}

/** One press of `target`, listening for the merchant's result from before it presses. */
function pressListening(
  context: BrowserExecutionContext,
  page: Page,
  signature: MerchantSignature,
  target: ElementHandle,
): () => Promise<void> {
  return async () => {
    const arrived = signature.waitForResult(page, Math.min(10_000, context.remaining())).catch(() => undefined);
    // No wait after the click: its timeout then proves the click never ran, so a press that may have landed is kept.
    await nativeClick(target, {
      page,
      timeout: Math.min(10_000, context.remaining()),
      noWaitAfter: true,
      signal: context.signal,
    });
    await arrived;
  };
}

function paymentIntentHooks(): StartPaymentIntentHooks {
  return {
    requestHostCardApproval: (ctx, facts, bounds, paymentIntentId, { changeText, picture }) =>
      requestPurchaseCard(ctx, facts, bounds, { change: changeText, paymentIntentId, picture: picture ?? null }),
    executeAuthorizedPurchase: (ctx, authorityId) => executeAuthorizedPurchase(ctx, authorityId),
    enqueueCommit: enqueuePurchaseCommit,
  };
}

/** The optional claim joins the same DB-only commit transaction. */
export async function executeAuthorizedPurchase(
  context: BrowserExecutionContext,
  authorityId: string,
  claim?: (db: DbDriver, authority: SpendingAuthority, facts: PurchaseFacts) => Promise<void>,
): Promise<Record<string, unknown>> {
  const store = new PurchaseAuthorityStore(context.store.db);
  const authority = await store.get(authorityId);
  if (!authority || authority.job_id !== context.job.id || authority.state !== 'live')
    return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
  const page = await context.page();
  if (authority.payment_intent_id) {
    const intent = await new PaymentIntentStore(context.store.db).get(authority.payment_intent_id);
    if (intent?.state === 'requires_action')
      return { status: 'requires_action', site: intent.site, repeat_safe: false };
    if (intent?.state !== 'approved_ready')
      return { status: 'withdrawn', reason: 'authority_unavailable', repeat_safe: false };
    const providerAnswer = await withBrowserJobNavigation(context, page, () =>
      executeProviderPaymentCommit(context, page, authority, intent, {
        verifyPlaced,
        readConfirmationBaseline: (p, f) =>
          f.generic
            ? readConfirmationBaseline(p, (url) => isGenericConfirmationOrigin(url, f.site, f.generic?.platform))
            : Promise.resolve(undefined),
        startReplacement: (ctx, nextFacts, nextBounds, nextSurface, options) =>
          startPaymentIntent(ctx, nextFacts, nextBounds, nextSurface, paymentIntentHooks(), options),
      }),
    );
    if (providerAnswer.status === 'checkout_changing') await stopChangingCheckout(context);
    return providerAnswer;
  }
  const approved = JSON.parse(authority.facts_json) as PurchaseFacts;
  const bounds = JSON.parse(authority.bounds_json) as PurchaseBounds;
  const answer = await withBrowserJobNavigation(context, page, async () => {
    await context.assertActive();
    const read = await readMerchantPurchase(page, undefined, approved);
    if (read.status !== 'ready') {
      if (read.status === 'free') await read.element.dispose();
      await store.db.run('DELETE FROM gws_ea_browser_pending_commits WHERE authority_id = ?', authority.id);
      return unreadyCommit(read);
    }
    let marked = false;
    let watchRefusal: import('./watch-state.js').WatchPurchaseRefusal | undefined;
    let facts = read.facts;
    let element = read.element;
    /** The approved press, re-checked by `commitStarted` immediately before it. */
    const press = async (
      signature: MerchantSignature,
      target: ElementHandle,
      commitStarted: () => Promise<void>,
    ): Promise<void> => {
      await activateControl(
        page,
        target,
        pressListening(context, page, signature, target),
        { commitStarted, ...(facts.generic ? { checkout: { origin: facts.origin } } : {}) },
        {
          kind: 'click',
          scope: { jobId: context.job.id, db: context.store.db },
          assertActive: context.assertActive,
          remaining: context.remaining,
        },
      );
    };
    const settle = async (outcome: Record<string, unknown>): Promise<Record<string, unknown>> => {
      await notifyPurchaseOutcome(authority.id, store);
      await context.wakeWaiters(
        await new SiteLeaseStore(context.store.db).release(context.job.id, read.facts.site),
        `purchase-${authority.id}`,
      );
      if ((await context.store.getJob(context.job.id))?.cancelled) await context.runtime.closeJob(context.job.id);
      return outcome;
    };
    try {
      const consented = await readWithConsent(context, page, read.element, read.facts);
      if (consented.status !== 'ready') {
        await store.db.run('DELETE FROM gws_ea_browser_pending_commits WHERE authority_id = ?', authority.id);
        return unreadyCommit(consented);
      }
      facts = consented.facts;
      const change = materialPurchaseChange(approved, facts, bounds);
      const expired = authority.expires_at <= new Date().toISOString();
      if (authority.kind === 'watch' && (change || expired))
        return { status: 'outside_bounds', watchId: authority.watch_id, repeat_safe: false };
      if (change) return requestPurchaseCard(context, facts, bounds, { change });
      if (expired)
        return requestPurchaseCard(context, facts, bounds, { change: purchaseApprovalExpired(), material: false });
      let beforeConfirmations: Set<string> | undefined;
      // Re-read once more inside the classifier's authority callback, immediately before its only native press.
      await press(read.signature, element, async () => {
        await context.assertActive();
        const latest = await readMerchantPurchase(page, element);
        if (latest.status !== 'ready') throw new PurchaseAuthorityError('changed', purchaseMessage('unreadable'));
        let commitClaim = claim;
        if (authority.kind === 'watch') {
          const { prepareWatchCommit } = await import('./watch-purchase.js');
          const checked = await prepareWatchCommit(context, authority, latest.facts);
          if (typeof checked !== 'function') {
            watchRefusal = checked;
            throw new PurchaseAuthorityError('changed', checked.status);
          }
          commitClaim = checked;
        }
        await context.assertActive();
        // Snapshot pre-press confirmation references before the final checkout read so `begin()` verifies the live terms.
        beforeConfirmations = facts.generic
          ? await readConfirmationBaseline(page, (url) =>
              isGenericConfirmationOrigin(url, facts.site, facts.generic?.platform),
            )
          : undefined;
        // The consent check immediately before the press, inside the facts `begin()` checks.
        const consent = await checkoutConsent(context, page, element);
        if (consent.status !== 'ready') {
          await store.db.run('DELETE FROM gws_ea_browser_pending_commits WHERE authority_id = ?', authority.id);
          throw new BrowserActivationError('not_actionable');
        }
        const immediate = await readMerchantPurchase(page, element);
        if (immediate.status !== 'ready') throw new PurchaseAuthorityError('changed');
        await store.begin(context, authority.id, withConsent(immediate.facts, consent), commitClaim);
        marked = true;
      });
      // An approval covers the checkout, not one control: a middle step is pressed on, up to three presses.
      for (let presses = 1; ; presses++) {
        const placed = await verifyPlaced(page, authority, store, facts, beforeConfirmations);
        if (placed) {
          const resolved = await store.resolve(authority.attempt_id, {
            placed: true,
            source: 'page',
            evidence: { ...placed.evidence },
            record: { id: placed.evidence.recordId, account: placed.recordAccount },
            outcome: placed.outcome,
          });
          if (resolved.status === 'resolved') return settle(placed.outcome);
          // An order number that already proves another attempt proves nothing of this one.
          break;
        }
        if (!facts.generic || presses >= MAX_APPROVED_PRESSES) break;
        const step = await nextCheckoutStep(context, page, facts.control.label, approved, bounds);
        if (step.kind === 'unconfirmed') break;
        if (step.kind === 'declined') {
          const outcome = {
            status: 'not_placed',
            reason: 'declined',
            attempt_id: authority.attempt_id,
            repeat_safe: false,
          };
          await store.resolve(authority.attempt_id, {
            placed: false,
            source: 'step',
            evidence: { source: page.url(), declined: step.wording },
            outcome,
          });
          return settle(outcome);
        }
        if (step.kind === 'changed') {
          // The press moved the checkout on to a step asking again with changed facts: nothing was placed.
          const stop = (await changedCards(context.store.db, context.job.id, step.facts.site)) >= MAX_CHANGED_CARDS;
          await store.resolve(authority.attempt_id, {
            placed: false,
            source: 'step',
            evidence: { source: page.url(), step: step.facts.control.label },
            outcome: stop
              ? { ...checkoutChanging(step.change), attempt_id: authority.attempt_id }
              : { status: 'changed', reason: step.change, attempt_id: authority.attempt_id, repeat_safe: false },
          });
          return stop
            ? checkoutChanging(step.change)
            : requestPurchaseCard(context, step.facts, bounds, { change: step.change });
        }
        await element.dispose();
        element = step.element;
        facts = step.facts;
        const next = step.element;
        await press(genericCheckoutSignature, next, async () => {
          await context.assertActive();
          const snapshot = await readConfirmationBaseline(page, (url) =>
            isGenericConfirmationOrigin(url, facts.site, facts.generic?.platform),
          );
          if (!snapshot) beforeConfirmations = undefined;
          else if (beforeConfirmations) for (const existing of snapshot) beforeConfirmations.add(existing);
          // The same checks as the first press: consent, then the facts the press carries, under the same approval.
          const consent = await checkoutConsent(context, page, next);
          if (consent.status !== 'ready') throw new BrowserActivationError('not_actionable');
          const immediate = await readMerchantPurchase(page, next);
          if (immediate.status !== 'ready') throw new PurchaseAuthorityError('changed');
          await store.continueCommit(context, authority.id, withConsent(immediate.facts, consent));
        });
      }
      // No page proof either way: its outcome is recorded later, from the merchant's email or the principal.
      return settle(await store.unconfirm(authority.attempt_id));
    } catch (error) {
      if (marked) return settle(await store.unconfirm(authority.attempt_id));
      // The approved control no longer reads as the commit it was: the checkout is rebuilt from a fresh read.
      if (error instanceof BrowserActivationError) return { status: 'checkout_lapsed', repeat_safe: true };
      if (error instanceof PurchaseAuthorityError) {
        if (authority.kind === 'watch' && watchRefusal) return { ...watchRefusal, repeat_safe: false };
        if (error.reason === 'purchase_blocked') {
          const waiting = await waitOnEarlierPurchase(
            context,
            approved.site,
            JSON.parse(authority.exception_ids_json) as string[],
          );
          return authority.kind === 'watch' ? { ...waiting, watchId: authority.watch_id, repeat_safe: false } : waiting;
        }
        if (authority.kind === 'watch')
          return { status: 'outside_bounds', reason: error.message, watchId: authority.watch_id, repeat_safe: false };
        if (error.reason === 'changed') return requestPurchaseCard(context, facts, bounds, { change: error.message });
        if (error.reason === 'expired')
          return requestPurchaseCard(context, facts, bounds, { change: error.message, material: false });
        return { status: 'withdrawn', reason: error.reason, repeat_safe: false };
      }
      throw error;
    } finally {
      await element.dispose();
    }
  });
  if (answer.status === 'checkout_changing') await stopChangingCheckout(context);
  return answer;
}

/**
 * A free checkout's press through the purchase door: the same press an agent's click gets, with the post-press check
 * that a confirmation showing a charge is spending nobody approved. The answer carries a fresh observation, where a
 * dialog the press opened shows.
 */
async function pressFree(
  context: BrowserExecutionContext,
  page: Page,
  element: ElementHandle,
  checkout: FreeCheckout,
  signature: MerchantSignature,
): Promise<{ answer: Record<string, unknown>; unapproved?: UnapprovedCommit }> {
  const before = await readConfirmations(page);
  let press: FreePressAnswer;
  try {
    press = await pressFreeCheckout(
      page,
      await ensureBrowserNavigationGuard(page),
      element,
      pressListening(context, page, signature, element),
      checkout,
      {
        kind: 'click',
        scope: { jobId: context.job.id, db: context.store.db },
        assertActive: context.assertActive,
        remaining: context.remaining,
        freePress: freePressScope(context),
      },
    );
  } catch (error) {
    if (error instanceof BrowserConsentStop)
      return {
        answer: {
          status: 'stopped',
          reason: 'consent_required',
          consent: consentStopsForAgent(error.stops),
          repeat_safe: true,
        },
      };
    // The consent pass left an extra the press would buy, or the checkout changed: it is a purchase to read again.
    if (error instanceof BrowserActivationError) return { answer: { status: 'checkout_lapsed', repeat_safe: true } };
    throw error;
  }
  if (press.status === 'already_pressed') return { answer: { ...press, repeat_safe: true } };
  const unapproved = await unapprovedCommit(context, page, checkout.site, before);
  if (unapproved) return { answer: { status: 'stopped', reason: 'unapproved_commit', repeat_safe: false }, unapproved };
  const observation = page.isClosed()
    ? undefined
    : await observePage(page, context.assertActive, { remaining: context.remaining, signal: context.signal }).catch(
        () => undefined,
      );
  return { answer: { ...press, ...(observation ? { observation } : {}), repeat_safe: false } };
}

/**
 * Leases the merchant `site` for the job's purchase, through any payment platform's page or frame it pays on; the
 * blocked answer when another errand holds it.
 */
async function leaseMerchant(
  context: BrowserExecutionContext,
  site: string,
): Promise<Record<string, unknown> | undefined> {
  const lease = await new SiteLeaseStore(context.store.db).acquire(context.job.id, `https://${site}/`);
  await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:merchant-lease`);
  return lease.acquired ? undefined : { status: 'site_purchase_blocked', reason: 'site_busy', repeat_safe: true };
}

/**
 * A checkout a payment connector pays: the charge the agent declared, on the merchant and card form the host
 * bound, goes to the connector for the principal's approval. A connector payment already approved on this job
 * commits instead.
 */
async function payWithConnector(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
  page: Page,
  element: ElementHandle,
  checkout: ConnectorCheckout,
): Promise<Record<string, unknown>> {
  const live = await new PurchaseAuthorityStore(context.store.db).liveForJob(context.job.id);
  if (live?.payment_intent_id) return executeAuthorizedPurchase(context, live.id);
  if (payload.charge === undefined) return { status: 'facts_incomplete', missing: ['charge'], repeat_safe: true };
  const charge = parseDeclaredCharge(payload.charge);
  const blocked = await leaseMerchant(context, checkout.site);
  if (blocked) return blocked;
  const consent = await connectorConsent(context, page, element);
  if (consent.status === 'consent_required')
    return {
      status: 'stopped',
      reason: 'consent_required',
      consent: consentStopsForAgent(consent.stops),
      repeat_safe: true,
    };
  if (consent.status !== 'ready') return { status: 'checkout_lapsed', repeat_safe: true };
  if (live?.kind === 'checkout')
    await finishPurchaseCardWithdrawals(
      await detachPurchaseCards(context.job.id, 'superseded'),
      purchaseCardWithdrawal(),
    );
  const picture = await connectorCheckoutPicture(context, element);
  return startPaymentIntent(
    context,
    declaredPurchaseFacts(checkout, charge, consent),
    purchaseBounds(payload, await loadPrincipalClock()),
    checkout.surface,
    paymentIntentHooks(),
    { picture },
  );
}

/**
 * The purchase door: the host reads the checkout the target commits and decides, in order, a free checkout it presses
 * as an ordinary press, a checkout that needs a card, one whose facts are incomplete, one that waits on an earlier
 * purchase on its merchant, or a card for the principal.
 */
export async function executeBrowserPurchase(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const page = await context.page();
  // Spending nobody approved stops the job once its operation has ended, as an ordinary press's does.
  const found: { unapproved?: UnapprovedCommit } = {};
  try {
    const answer = await withBrowserJobNavigation(context, page, async () => {
      const refs = await pinBrowserRefs(page, [readBrowserRef(payload.target, purchaseMessage('target'))]);
      try {
        if (payload.operation === 'reconcile')
          return reconcilePurchaseAttempt(
            String(payload.attempt_id),
            page,
            new PurchaseAuthorityStore(context.store.db),
            getPurchaseQueue?.(),
          );
        const ref = refs.values().next().value as { element: ElementHandle } | undefined;
        // On an unreviewed site only a commit-class control is a purchase: the agent presses anything else itself.
        if (merchantSignatureFor(page) === genericCheckoutSignature) {
          if (!ref) return { status: 'not_a_purchase', reason: 'changed', repeat_safe: true };
          const classification = await classifyActivation(page, ref.element);
          if (classification !== 'purchase_control')
            return {
              status: 'not_a_purchase',
              reason: classification === 'ordinary' ? 'preparing' : classification,
              repeat_safe: true,
            };
          const connector = await readConnectorCheckout(page, ref.element);
          switch (connector.status) {
            case 'bound':
              return await payWithConnector(context, payload, page, ref.element, connector.checkout);
            case 'unlocatable':
              return { status: 'facts_incomplete', missing: ["the checkout's place-order button"], repeat_safe: true };
            case 'none':
              break;
            default: {
              const unknown: never = connector;
              throw new Error(purchaseInvariantMessage(unknown));
            }
          }
        }
        const read = await readMerchantPurchase(page, ref?.element);
        switch (read.status) {
          case 'ready':
            break;
          case 'free': {
            const checkout = await freeCheckoutOf(page, read, read.element);
            if (!checkout) return { status: 'checkout_lapsed', repeat_safe: true };
            const free = await pressFree(context, page, read.element, checkout, genericCheckoutSignature);
            found.unapproved = free.unapproved;
            return free.answer;
          }
          case 'card_needed':
            return { status: 'card_needed', ...read.needed, repeat_safe: true };
          case 'facts_incomplete':
            return { status: 'facts_incomplete', missing: [...read.missing], repeat_safe: true };
          case 'checkout_lapsed':
            return { status: 'not_a_purchase', reason: 'changed', repeat_safe: true };
          case 'terms_unavailable':
            return { status: read.status, repeat_safe: true };
          default: {
            const unknown: never = read;
            throw new Error(purchaseInvariantMessage(unknown));
          }
        }
        if (read.facts.generic) {
          const blocked = await leaseMerchant(context, read.facts.site);
          if (blocked) return blocked;
        }
        const consented = await readWithConsent(context, page, read.element, read.facts);
        if (consented.status !== 'ready') {
          switch (consented.status) {
            case 'card_needed':
              return { status: 'card_needed', ...consented.needed, repeat_safe: true };
            case 'facts_incomplete':
              return { status: 'facts_incomplete', missing: [...consented.missing], repeat_safe: true };
            case 'terms_unavailable':
              return { status: 'terms_unavailable', repeat_safe: true };
            case 'free':
            case 'checkout_lapsed':
              return { status: 'checkout_lapsed', repeat_safe: true };
            default: {
              const unknown: never = consented;
              throw new Error(purchaseInvariantMessage(unknown));
            }
          }
        }
        const facts = consented.facts;
        const store = new PurchaseAuthorityStore(context.store.db);
        const { prepareWatchPurchase } = await import('./watch-purchase.js');
        const watch = await prepareWatchPurchase(context, facts);
        if (watch)
          return watch.status === 'ready'
            ? executeAuthorizedPurchase(context, watch.authorityId)
            : { ...watch, repeat_safe: false };
        const live = await store.liveForJob(context.job.id);
        if (live) return executeAuthorizedPurchase(context, live.id);
        // A reviewed reservation free by the test any site's booking takes is pressed as any free checkout is.
        const reviewedFree = await freeCheckoutOf(page, read, read.element);
        if (reviewedFree) {
          const free = await pressFree(context, page, read.element, reviewedFree, read.signature);
          found.unapproved = free.unapproved;
          return free.answer;
        }
        // Another purchase on the merchant waits until the earlier one's outcome is recorded.
        if (await store.waitOnEarlier(context.job.id, facts.site))
          return { status: 'waiting_on_earlier', site: facts.site, repeat_safe: true };
        const bounds = purchaseBounds(payload, await loadPrincipalClock());
        const child = await deriveReservationGuaranteeAuthority(
          context.job.id,
          context.request.id,
          facts,
          bounds,
          store,
        );
        if (child) return executeAuthorizedPurchase(context, child.id);
        return requestPurchaseCard(context, facts, bounds);
      } finally {
        await disposeBrowserRefs(refs);
      }
    });
    if (found.unapproved) return { ...answer, incident: await stopForUnapprovedCommit(context, found.unapproved) };
    return answer;
  } catch (error) {
    if (error instanceof BrowserSiteBusyError)
      return { status: 'site_purchase_blocked', reason: 'site_busy', repeat_safe: true };
    if (error instanceof BrowserRefError) {
      captureBrowserDiagnosticRefusal(page)('target', undefined, error.reason, error.cause);
      return {
        status: 'stopped',
        reason: error.reason,
        ...(error.cause ? { cause: error.cause } : {}),
        repeat_safe: true,
      };
    }
    const refused = framesUnreadyStop(error);
    if (refused) return refused;
    throw error;
  }
}

export const purchaseAction: BrowserQueuedAction = {
  validate: validatePurchaseRequest,
  execute: executeBrowserPurchase,
};

/** Internal approval work has no polling MCP caller; every pre-commit answer resumes its job. */
async function deliverPurchaseCommitAnswer(request: BrowserRequest, frame: ResponseFrame): Promise<void> {
  if (request.commit_started_at) return; // Marked outcomes already use the durable authority notification.
  // A provider step-up is still the same pending payment. Only the principal needs its verification card.
  if (frame.ok && isRecord(frame.data) && frame.data.status === 'requires_action') return;
  const payload = JSON.parse(request.payload_json) as Record<string, unknown>;
  const authority =
    typeof payload.authority_id === 'string' ? await new PurchaseAuthorityStore().get(payload.authority_id) : undefined;
  if (!authority || authority.job_id !== request.job_id || authority.outcome_json) return;
  const job = await new BrowserStore().getJob(request.job_id);
  const session = job ? await getSession(job.browser_session_id) : undefined;
  if (!job || !session || session.id !== request.session_id) return;
  const data =
    frame.ok && isRecord(frame.data)
      ? frame.data
      : {
          status: 'stopped',
          reason: frame.ok ? 'browser_unavailable' : frame.error.code,
        };
  const cancellation = await getDb().get<{ cancel_requested: number }>(
    'SELECT cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
    job.id,
  );
  const stopped = job.cancelled === 1 || cancellation?.cancel_requested === 1;
  const incident =
    stopped && !(data.status === 'checkout_changing' && typeof data.message === 'string')
      ? await getDb().get<{ kind: IncidentKind; site: string }>(
          'SELECT kind,site FROM gws_ea_browser_incidents WHERE job_id = ? ORDER BY created_at LIMIT 1',
          job.id,
        )
      : undefined;
  const notice = await purchaseCommitNotice(stopped, authority, data, {
    incident,
    now: new Date().toISOString(),
    principalClock: (at) => principalClock(Date.parse(at)),
  });
  try {
    await writeBrowserNotice(
      session,
      `browser-commit-${request.id}`,
      JSON.stringify({
        ...data,
        type: 'browser_purchase_outcome',
        job: job.id,
        authority_id: authority.id,
        authority_unspent: authority.state === 'live' && !authority.commit_started_at,
        ...notice,
      }),
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  void requestWake(session, 'browser-purchase-outcome').catch(() => undefined);
}
export const purchaseCommitAction: BrowserQueuedAction = {
  validate(content) {
    if (typeof content.authority_id !== 'string') throw invalidArgs(purchaseMessage('authority'));
    return { authority_id: content.authority_id };
  },
  async execute(context, payload) {
    try {
      return await executeAuthorizedPurchase(context, String(payload.authority_id));
    } catch (error) {
      const refused = framesUnreadyStop(error);
      if (refused) return refused;
      throw error;
    }
  },
  deliverAnswer: deliverPurchaseCommitAnswer,
};
export function registerBrowserPurchaseDelivery(queue: () => BrowserQueue): void {
  getPurchaseQueue = queue;
  registerBrowserActionDelivery('purchase', queue);
}
export async function enqueuePurchaseCommit(queue: BrowserQueue, id: string): Promise<void> {
  const pending = await queue.store.db.get<{ generation: number; queued_request_id: string | null }>(
    'SELECT generation,queued_request_id FROM gws_ea_browser_pending_commits WHERE authority_id = ?',
    id,
  );
  const authority = await new PurchaseAuthorityStore(queue.store.db).get(id);
  if (!pending || !authority || authority.state !== 'live') return;
  if (authority.payment_intent_id) {
    const intent = await new PaymentIntentStore(queue.store.db).get(authority.payment_intent_id);
    if (intent?.state !== 'approved_ready' || (intent.expires_at && intent.expires_at <= new Date().toISOString()))
      return;
  }
  if (pending.queued_request_id) return;
  const requestId = stableId('purchase-commit', `${id}:${pending.generation}`);
  await queue.enqueueInternal(authority.job_id, 'browser_purchase_commit', { authority_id: id }, requestId);
  await queue.store.db.run(
    'UPDATE gws_ea_browser_pending_commits SET queued_request_id = ? WHERE authority_id = ? AND generation = ?',
    requestId,
    id,
    pending.generation,
  );
}
/** Must run before the startup sweep answers the old request rows interrupted. */
export async function recoverBrowserPurchases(queue: BrowserQueue): Promise<void> {
  commitsReady = false;
  if (!(await queue.store.db.hasTable('gws_ea_browser_authorities'))) return;
  const store = new PurchaseAuthorityStore(queue.store.db);
  // A press the stop cut off has no page proof either way: it is unconfirmed.
  for (const id of await store.unsettled()) await store.unconfirm(id);
  // Site blocks follow the attempts' own resolutions, so a resolved attempt never blocks its site again.
  await store.db.transaction(async () => {
    const unresolved = 'SELECT site FROM gws_ea_browser_purchase_attempts WHERE resolution IS NULL';
    await store.db.run(`DELETE FROM gws_ea_browser_purchase_blocks WHERE site NOT IN (${unresolved})`);
    for (const { site } of await store.db.all<{ site: string }>(unresolved))
      await store.db.run(
        'INSERT INTO gws_ea_browser_purchase_blocks(site,created_at) VALUES(?,?) ON CONFLICT(site) DO NOTHING',
        site,
        new Date().toISOString(),
      );
    // A job that waited on a site nothing blocks any more is woken.
    await store.db.run(
      `UPDATE gws_ea_browser_purchase_waiters SET released_at = ? WHERE released_at IS NULL AND site NOT IN (${unresolved})`,
      new Date().toISOString(),
    );
  });
  // Unknown attempts are protected by site blocks, never stale cart leases.
  for (const job of await store.db.all<{ job_id: string }>(
    "SELECT DISTINCT job_id FROM gws_ea_browser_site_leases WHERE state = 'purchase'",
  ))
    await queue.wakeWaiters(await queue.leases.releaseUnheldPurchases(job.job_id), `purchase-recovery-${job.job_id}`);
  // Old accepted requests will be answered interrupted. Recovery always creates a fresh request id afterward.
  await store.db.run('UPDATE gws_ea_browser_pending_commits SET generation = generation + 1,queued_request_id = NULL');
  for (const authority of await store.db.all<SpendingAuthority>(
    'SELECT * FROM gws_ea_browser_authorities WHERE outcome_json IS NOT NULL AND notified_at IS NULL',
  ))
    await notifyPurchaseOutcome(authority.id, store);
  await notifyPendingUnconfirmed(store.db);
  await notifyPurchaseWaiters(store.db);
}
/** Persist resumed commits before queue.start(); queue readiness alone admits their workers. */
export async function resumeBrowserPurchaseCommits(queue: BrowserQueue): Promise<void> {
  commitsReady = true;
  if (!getPurchaseQueue) getPurchaseQueue = () => queue;
  for (const row of await queue.store.db.all<{ authority_id: string }>(
    'SELECT authority_id FROM gws_ea_browser_pending_commits',
  ))
    await enqueuePurchaseCommit(queue, row.authority_id);
}

/** The host sweep calls this with its running queue; only DB work runs under each transaction. */
export async function sweepBrowserPurchaseState(queue: BrowserQueue): Promise<void> {
  if (!(await queue.store.db.hasTable('gws_ea_browser_authorities'))) return;
  const store = new PurchaseAuthorityStore(queue.store.db);
  const at = new Date().toISOString();
  for (const authority of await store.db.all<SpendingAuthority>(
    "SELECT * FROM gws_ea_browser_authorities WHERE state = 'live' AND expires_at <= ?",
    at,
  )) {
    let movedIntent: PaymentIntentRow | undefined;
    const changed = await store.db.transaction(async () => {
      const revoked = await store.db.run(
        "UPDATE gws_ea_browser_authorities SET state = 'revoked',outcome_json = ?,notified_at = NULL WHERE id = ? AND state = 'live' AND expires_at <= ?",
        JSON.stringify({ status: 'expired', repeat_safe: false }),
        authority.id,
        at,
      );
      if (!revoked.changes) return false;
      await store.db.run('DELETE FROM gws_ea_browser_pending_commits WHERE authority_id = ?', authority.id);
      if (authority.card_id)
        await store.db.run(
          "UPDATE gws_ea_browser_purchase_cards SET status = 'expired' WHERE id = ? AND status = 'approved'",
          authority.card_id,
        );
      if (authority.payment_intent_id && (await store.db.hasTable('gws_ea_browser_payment_intents'))) {
        movedIntent = await new PaymentIntentStore(store.db).abortToRevokingOrAborted(
          authority.payment_intent_id,
          ['approved_ready'],
          'expired',
        );
      }
      return true;
    });
    if (changed) {
      if (movedIntent?.state === 'revoking') {
        await revokeIntentInProvider(store.db, movedIntent, { queue });
      }
      await notifyPurchaseOutcome(authority.id, store);
      const facts = JSON.parse(authority.facts_json) as PurchaseFacts;
      await queue.wakeWaiters(await queue.leases.release(authority.job_id, facts.site), `expiry-${authority.id}`);
    }
  }
  for (const authority of await store.db.all<SpendingAuthority>(
    'SELECT * FROM gws_ea_browser_authorities WHERE outcome_json IS NOT NULL AND notified_at IS NULL',
  ))
    await notifyPurchaseOutcome(authority.id, store);
  await notifyPendingUnconfirmed(store.db);
  await notifyPurchaseWaiters(store.db);
}
/** The queue calls this before publishing an unconfirmed answer to a request whose commit had started. */
export async function recordUnknownBrowserPurchaseRequest(requestId: string): Promise<void> {
  if (!(await getDb().hasTable('gws_ea_browser_authorities'))) return;
  const store = new PurchaseAuthorityStore();
  for (const authority of await store.db.all<SpendingAuthority>(
    "SELECT * FROM gws_ea_browser_authorities WHERE commit_request_id = ? AND state = 'committing'",
    requestId,
  )) {
    await store.unconfirm(authority.attempt_id);
    if (authority.payment_intent_id && (await store.db.hasTable('gws_ea_browser_payment_intents'))) {
      await new PaymentIntentStore(store.db).markUnconfirmed(authority.payment_intent_id);
    }
    await notifyPurchaseOutcome(authority.id, store);
  }
}
