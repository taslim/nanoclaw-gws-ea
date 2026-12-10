/** Browser job reads as well as cancellation. */
import { formatLocalTimeWithZone } from '../../timezone.js';
import { detachBrowserWatchCards } from './watch-state.js';
import { answeredGuard, answeringAction, invalidArgs } from '../../cli/delivery-action.js';
import { getSession, updateSession } from '../../db/sessions.js';
import { getDb } from '../../db/connection.js';
import { registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { attemptSummary } from './notices.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import type { DbDriver } from '../../db/driver.js';
import { browserAvailability } from './availability.js';
import { errandSource, hasBrowserAccess } from './access.js';
import { BrowserStore, type BrowserJob } from './db.js';
import { credentialAttempts } from './credential-attempts.js';
import {
  beginTakeoverSettlementLock,
  heldCredentialSites,
  SiteLeaseStore,
  type TakeoverSettlementLock,
} from './leases.js';
import { PurchaseAuthorityStore } from './authority.js';
import { detachPurchaseCards, finishPurchaseCardWithdrawals } from './cards.js';
import { formatMoney, hasPurchaseDueNow, hasPurchaseTotal, type PurchaseFacts } from './fingerprint.js';
import {
  ACTIVE_PAYMENT_INTENT_STATES_SQL,
  IN_FLIGHT_PAYMENT_INTENT_STATES_SQL,
  PaymentIntentStore,
  type PaymentIntentRow,
} from './payment-intent-store.js';
import { detachIntentStatusCard, revokeIntentInProvider } from './payment-orchestrator.js';
import { loadPrincipalClock } from './watch-policy.js';
import {
  cancelJobTakeoversInTransaction,
  clearPendingTakeoverWaiters,
  getActiveTakeoverForJob,
  hasActiveTakeover,
  parseLeasedSites,
  releaseAllJobLeasesForStop,
  type SettleTakeoverResult,
} from './takeover-store.js';
import {
  creatingTakeoverCards,
  deferFailedTakeoverLeaseRelease,
  deliverTakeoverOutcome,
  finalizeTakeoverSideEffects,
  isTakeoverLockRetained,
  takeoverWaiterEventId,
} from './takeover-approval.js';

import type { BrowserQueue } from './queue.js';

export type BrowserJobState = 'idle' | 'working' | 'awaiting_principal' | 'watching' | 'cancelled';
/** An open purchase card; `expires` is on the principal's clock. */
export interface BrowserJobCard {
  readonly site: string;
  readonly total?: string;
  readonly due_now?: string;
  readonly expires: string;
}
/** An active principal security-check handoff; `expires` is on the principal's clock. */
export interface BrowserJobTakeover {
  readonly site: string;
  readonly expires: string;
}
/** An active external payment approval or step-up wait; `expires` is on the principal's clock. */
export interface BrowserJobPayment {
  readonly site: string;
  readonly provider: string;
  readonly state: 'awaiting_approval' | 'requires_action';
  readonly total?: string;
  readonly due_now?: string;
  readonly expires?: string;
}
/**
 * A purchase of the job's with no page proof. `attempt_id` is the one `record_purchase_outcome` takes, never one a
 * browser report gives; `pressed` is on the principal's clock.
 */
export interface BrowserJobUnconfirmed {
  readonly attempt_id: string;
  readonly what: string;
  readonly total?: string;
  readonly pressed: string;
}
export interface BrowserJobView {
  readonly job: BrowserJob;
  readonly state: BrowserJobState;
  readonly held_sites: readonly string[];
  readonly open_card?: BrowserJobCard;
  readonly open_payment?: BrowserJobPayment;
  readonly open_takeover?: BrowserJobTakeover;
  readonly unconfirmed?: readonly BrowserJobUnconfirmed[];
  /** The delivered report's raw text; the rendering boundary frames it as untrusted. */
  readonly last_report?: { readonly at: string; readonly text: string };
}

/** The job's open card, waiting external payment, and unconfirmed purchases, with times on the principal's clock. */
async function purchaseState(
  store: BrowserStore,
  jobId: string,
  nowIso: string = new Date().toISOString(),
): Promise<{ open_card?: BrowserJobCard; open_payment?: BrowserJobPayment; unconfirmed?: BrowserJobUnconfirmed[] }> {
  const hasCards = await store.db.hasTable('gws_ea_browser_purchase_cards');
  const hasPayments = await store.db.hasTable('gws_ea_browser_payment_intents');
  if (!hasCards && !hasPayments) return {};
  const card = hasCards
    ? await store.db.get<{ facts_json: string; expires_at: string }>(
        "SELECT facts_json,expires_at FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1",
        jobId,
      )
    : undefined;
  const payment = hasPayments
    ? await store.db.get<{
        site: string;
        provider_id: string;
        state: 'awaiting_approval' | 'requires_action';
        facts_json: string;
        expires_at: string | null;
      }>(
        "SELECT site,provider_id,state,facts_json,expires_at FROM gws_ea_browser_payment_intents WHERE job_id = ? AND approval_mode = 'external' AND state IN ('awaiting_approval','requires_action') AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 1",
        jobId,
        nowIso,
      )
    : undefined;
  const attempts = hasCards ? await new PurchaseAuthorityStore(store.db).unconfirmedOf(jobId) : [];
  if (!card && !payment && !attempts.length) return {};
  const clock = await loadPrincipalClock();
  const facts = card ? (JSON.parse(card.facts_json) as PurchaseFacts) : undefined;
  let paymentFacts: PurchaseFacts | undefined;
  if (payment) {
    try {
      paymentFacts = JSON.parse(payment.facts_json) as PurchaseFacts;
    } catch {
      paymentFacts = undefined;
    }
  }
  return {
    ...(card && facts
      ? {
          open_card: {
            site: facts.site,
            ...(hasPurchaseTotal(facts) ? { total: formatMoney(facts.totalMinor, facts.currency) } : {}),
            ...(hasPurchaseDueNow(facts) ? { due_now: formatMoney(facts.dueNowMinor, facts.currency) } : {}),
            expires: formatLocalTimeWithZone(card.expires_at, clock(card.expires_at)),
          },
        }
      : {}),
    ...(payment
      ? {
          open_payment: {
            site: payment.site,
            provider: payment.provider_id,
            state: payment.state,
            ...(paymentFacts && hasPurchaseTotal(paymentFacts)
              ? { total: formatMoney(paymentFacts.totalMinor, paymentFacts.currency) }
              : {}),
            ...(paymentFacts && hasPurchaseDueNow(paymentFacts)
              ? { due_now: formatMoney(paymentFacts.dueNowMinor, paymentFacts.currency) }
              : {}),
            ...(payment.expires_at
              ? { expires: formatLocalTimeWithZone(payment.expires_at, clock(payment.expires_at)) }
              : {}),
          },
        }
      : {}),
    ...(attempts.length
      ? {
          unconfirmed: attempts.map((attempt) => {
            const { what, total } = attemptSummary(attempt);
            return {
              attempt_id: attempt.id,
              what,
              ...(total ? { total } : {}),
              pressed: formatLocalTimeWithZone(attempt.attempted_at, clock(attempt.attempted_at)),
            };
          }),
        }
      : {}),
  };
}

/**
 * An existing native errand thread only; job rows are lazy, session ownership
 * is not. With `owner`, only an errand that group opened, created only while
 * it has browser access; without, the host's own reach to any errand, as
 * cancellation needs once a group's access ended.
 */
export async function resolveBrowserJob(
  thread: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJob | undefined> {
  const source = errandSource(thread);
  const browser = await getBrowserAgentGroupId();
  if (source === undefined || browser === null || (owner !== undefined && source !== owner)) return undefined;
  const existing = await store.getJob(thread);
  if (existing) return existing.source_agent_group_id === source ? existing : undefined;
  const session = await store.db.get<Session>(
    'SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id IS NULL AND thread_id = ?',
    browser,
    thread,
  );
  if (!session) return undefined;
  return owner === undefined ? store.errandJob(session) : store.jobForSession(session);
}

export async function readBrowserJob(thread: string, store = new BrowserStore()): Promise<BrowserJobView | undefined> {
  const job = await resolveBrowserJob(thread, store);
  if (!job) return undefined;
  const browser = await getBrowserAgentGroupId();
  if (browser === null) return undefined;
  const leases = await store.db.all<{ site: string }>(
    'SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ? ORDER BY site',
    job.id,
  );
  const purchases = await store.db.hasTable('gws_ea_browser_purchase_cards');
  const card = purchases
    ? await store.db.get(
        "SELECT 1 FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' LIMIT 1",
        job.id,
      )
    : undefined;
  const authority = purchases
    ? await store.db.get(
        "SELECT 1 FROM gws_ea_browser_authorities WHERE job_id = ? AND state IN ('live','committing') LIMIT 1",
        job.id,
      )
    : undefined;
  const running = await store.db.get(
    'SELECT 1 FROM gws_ea_browser_requests WHERE job_id = ? AND started_at IS NOT NULL AND answered_at IS NULL LIMIT 1',
    job.id,
  );
  const hasWatches = await store.db.hasTable('gws_ea_browser_watches');
  const watchCard = hasWatches
    ? await store.db.get(
        "SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status = 'awaiting_principal' LIMIT 1",
        job.id,
      )
    : undefined;
  const watch = hasWatches
    ? await store.db.get(
        "SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('armed','checking','preparing','booking') LIMIT 1",
        job.id,
      )
    : undefined;
  const activeTakeover = await getActiveTakeoverForJob(store.db, job.id);
  const nowIso = new Date().toISOString();
  const hasPaymentIntents = await store.db.hasTable('gws_ea_browser_payment_intents');
  const paymentWaiting = hasPaymentIntents
    ? await store.db.get(
        `SELECT 1 FROM gws_ea_browser_payment_intents
         WHERE job_id = ?
           AND state IN ('awaiting_approval','requires_action')
           AND (approval_mode = 'host_card' OR expires_at IS NULL OR expires_at > ?)
         LIMIT 1`,
        job.id,
        nowIso,
      )
    : undefined;
  const paymentActive = hasPaymentIntents
    ? await store.db.get(
        "SELECT 1 FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN ('creating','approved_ready','issuing','committing') LIMIT 1",
        job.id,
      )
    : undefined;
  let openTakeover: BrowserJobTakeover | undefined;
  if (activeTakeover?.expires_at) {
    const clock = await loadPrincipalClock();
    openTakeover = {
      site: activeTakeover.site,
      expires: formatLocalTimeWithZone(activeTakeover.expires_at, clock(activeTakeover.expires_at)),
    };
  }
  const report = await withExistingMailboxSession(browser, job.browser_session_id, (mailbox) =>
    mailbox.getLatestDeliveredAgentReport(job.source_agent_group_id),
  );
  let text: string | undefined;
  if (report) {
    try {
      const value: unknown = JSON.parse(report.content);
      if (typeof value === 'object' && value !== null && 'text' in value && typeof value.text === 'string')
        text = value.text;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return {
    job,
    state: job.cancelled
      ? 'cancelled'
      : card || watchCard || activeTakeover || paymentWaiting
        ? 'awaiting_principal'
        : running || leases.length > 0 || paymentActive
          ? 'working'
          : watch
            ? 'watching'
            : authority
              ? 'working'
              : 'idle',
    held_sites: leases.map((lease) => lease.site),
    ...(await purchaseState(store, job.id, nowIso)),
    ...(openTakeover ? { open_takeover: openTakeover } : {}),
    ...(text === undefined || !report ? {} : { last_report: { at: report.timestamp, text } }),
  };
}

export interface BrowserJobCancellation {
  readonly status: 'cancelled' | 'already_cancelled' | 'in_progress';
  readonly thread: string;
  readonly job: BrowserJob;
  readonly waitingJobs: readonly string[];
  readonly withdrawnCards?: readonly PendingApproval[];
  readonly revokingPaymentIntents?: readonly PaymentIntentRow[];
  readonly settledTakeover?: Extract<SettleTakeoverResult, { readonly transitioned: true }>;
  readonly settlementLock?: TakeoverSettlementLock;
  readonly deferredLeaseRelease?: 'all' | 'takeover';
}

/** A purchase commit, payment flight, or watch booking in progress, which finishes and reports before cancellation completes. */
async function committing(db: DbDriver, jobId: string): Promise<boolean> {
  const purchase =
    (await db.hasTable('gws_ea_browser_authorities')) &&
    (await db.get("SELECT 1 FROM gws_ea_browser_authorities WHERE job_id = ? AND state = 'committing' LIMIT 1", jobId));
  const payment =
    (await db.hasTable('gws_ea_browser_payment_intents')) &&
    (await db.get(
      `SELECT 1 FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN (${IN_FLIGHT_PAYMENT_INTENT_STATES_SQL}) LIMIT 1`,
      jobId,
    ));
  const booking =
    (await db.hasTable('gws_ea_browser_watches')) &&
    (await db.get("SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status = 'booking' LIMIT 1", jobId));
  return Boolean(purchase) || Boolean(payment) || Boolean(booking);
}

/**
 * Work a cancellation waits for: a commit or booking in progress, or a
 * credential attempt the website may have taken that is not yet settled.
 * Each finishes or is reconciled through this still-live job.
 */
async function unresolvedWork(db: DbDriver, jobId: string): Promise<boolean> {
  return (await committing(db, jobId)) || (await heldCredentialSites(jobId)).size > 0;
}

/**
 * DB-only half: callers may join authority/watch/card changes in this same
 * transaction. With `owner`, only an errand that group opened.
 */
export async function cancelBrowserJobInTransaction(
  thread: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJobCancellation> {
  const job = await resolveBrowserJob(thread, store, owner);
  if (!job) throw invalidArgs('No delegated browser job exists for that thread.');
  if (job.cancelled) return { status: 'already_cancelled', thread, job, waitingJobs: [] };
  const purchases = await store.db.hasTable('gws_ea_browser_authorities');
  const revokingPaymentIntents: PaymentIntentRow[] = [];
  const withdrawnCards = purchases ? await detachPurchaseCards(job.id, 'withdrawn') : [];
  if (await store.db.hasTable('gws_ea_browser_payment_intents')) {
    const cancelledIntents = await new PaymentIntentStore(store.db).cancelActiveIntentsForJobInTx(
      job.id,
      'job_cancelled',
    );
    for (const intent of cancelledIntents.intents) {
      if (intent.state === 'revoking') revokingPaymentIntents.push(intent);
      if ((intent.state === 'revoking' || intent.state === 'aborted') && intent.status_card_approval_id) {
        const detached = await detachIntentStatusCard(intent);
        if (detached) withdrawnCards.push(detached);
      }
    }
  }
  const inProgress = await committing(store.db, job.id);
  if (await store.db.hasTable('gws_ea_browser_watches'))
    withdrawnCards.push(...(await detachBrowserWatchCards(job.id, 'cancelled')));
  const takeovers = await cancelJobTakeoversInTransaction(store.db, job.id, {
    deferApprovalDetachFor: creatingTakeoverCards,
    releaseLeases: false,
  });
  const settledTakeover = takeovers.settled?.transitioned ? takeovers.settled : undefined;
  // No authority the job has not used survives it: nothing was disclosed for these.
  await credentialAttempts.abandonForJob(job.id);
  // Read after abandoning, so an attempt whose disclosure won the race keeps the job live.
  if (inProgress || (await heldCredentialSites(job.id)).size > 0) {
    await store.db.run(
      'UPDATE gws_ea_browser_jobs SET cancel_requested = 1,updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      job.id,
    );
    const settlementLock = settledTakeover
      ? beginTakeoverSettlementLock(job.id, parseLeasedSites(settledTakeover.stop.leased_sites_json))
      : undefined;
    return {
      status: 'in_progress',
      thread,
      job,
      waitingJobs: [],
      withdrawnCards,
      ...(revokingPaymentIntents.length ? { revokingPaymentIntents } : {}),
      ...(settledTakeover ? { settledTakeover, settlementLock, deferredLeaseRelease: 'takeover' as const } : {}),
    };
  }
  await store.db.run(
    'UPDATE gws_ea_browser_jobs SET cancelled = 1, updated_at = ? WHERE id = ?',
    new Date().toISOString(),
    job.id,
  );
  if (settledTakeover) {
    const settlementLock = beginTakeoverSettlementLock(
      job.id,
      parseLeasedSites(settledTakeover.stop.leased_sites_json),
    );
    return {
      status: 'cancelled',
      thread,
      job,
      waitingJobs: [],
      withdrawnCards,
      ...(revokingPaymentIntents.length ? { revokingPaymentIntents } : {}),
      settledTakeover,
      settlementLock,
      deferredLeaseRelease: 'all',
    };
  }
  const leaseWaitingJobs = await new SiteLeaseStore(store.db).release(job.id);
  return {
    status: 'cancelled',
    thread,
    job,
    waitingJobs: leaseWaitingJobs,
    withdrawnCards,
    ...(revokingPaymentIntents.length ? { revokingPaymentIntents } : {}),
  };
}

let cancellationQueue: BrowserQueue | undefined;
/** Composition supplies the running native queue, for cancellations started outside it. */
export function configureBrowserCancellation(queue: BrowserQueue): void {
  cancellationQueue = queue;
}

/**
 * Side effects run only after the cancellation transaction commits. `running` names a request that stopped its
 * own job: it answers for itself, so it is never interrupted.
 */
export async function finishBrowserJobCancellation(
  result: BrowserJobCancellation,
  queue = cancellationQueue,
  running?: string,
): Promise<void> {
  const cleanup = await Promise.allSettled([
    (async () => {
      if (!result.revokingPaymentIntents?.length) return;
      for (const intent of result.revokingPaymentIntents) {
        await revokeIntentInProvider(getDb(), intent, { queue, skipStatusCardUpdate: true });
      }
    })(),
    (async () => {
      if (!result.withdrawnCards) return;
      await finishPurchaseCardWithdrawals(result.withdrawnCards, 'Withdrawn: this browser errand was cancelled.');
      if (await getDb().hasTable('gws_ea_browser_watches'))
        for (const card of result.withdrawnCards)
          await getDb().run(
            'UPDATE gws_ea_browser_watches SET approval_finished_at = ? WHERE approval_id = ?',
            new Date().toISOString(),
            card.approval_id,
          );
    })(),
    (async () => {
      const stopId = result.settledTakeover?.stop.id;
      let takeoverError: unknown;
      type InterruptBarrier =
        | { readonly state: 'running'; readonly done: Promise<void> }
        | { readonly state: 'succeeded' }
        | { readonly state: 'failed' };
      let resolveInterruptAttempt!: () => void;
      const initialInterruptDone = new Promise<void>((resolve) => {
        resolveInterruptAttempt = resolve;
      });
      let interruptBarrier: InterruptBarrier = { state: 'running', done: initialInterruptDone };
      const currentBarrier = (): InterruptBarrier => interruptBarrier;
      const settleInterruptAttempt = (next: 'succeeded' | 'failed'): void => {
        if (interruptBarrier.state === 'running') {
          interruptBarrier = { state: next };
          resolveInterruptAttempt();
        }
      };
      const prepareBeforeRelease = async (): Promise<boolean> => {
        const barrier = currentBarrier();
        if (barrier.state === 'succeeded') return true;
        if (barrier.state === 'running') {
          await barrier.done;
          return currentBarrier().state === 'succeeded';
        }
        if (!queue) {
          interruptBarrier = { state: 'succeeded' };
          return true;
        }
        try {
          await queue.interruptJob(result.job.id, running);
          await queue.runtime.closeJob(result.job.id).catch(() => undefined);
          interruptBarrier = { state: 'succeeded' };
          return true;
        } catch (error) {
          await queue.runtime.closeJob(result.job.id).catch(() => undefined);
          throw error;
        }
      };
      try {
        if (result.settledTakeover) {
          /* eslint-disable no-catch-all/no-catch-all -- card/notification failures after safe teardown must not skip job cancellation cleanup */
          try {
            await finalizeTakeoverSideEffects(result.settledTakeover, {
              runtime: queue?.runtime,
              wakeWaiters:
                result.status === 'in_progress'
                  ? queue
                    ? (ids, eventId) => queue.wakeWaiters(ids, eventId)
                    : undefined
                  : false,
              unsafeRetryWakeWaiters: queue ? (ids, eventId) => queue.wakeWaiters(ids, eventId) : undefined,
              notifyBrowser: result.status === 'in_progress',
              unsafeRetryNotifyBrowser: true,
              releaseLeasesAfterTeardown: result.status === 'in_progress',
              releaseAllJobLeasesOnUnsafeRetry: result.status === 'cancelled',
              deferLockRelease: result.status === 'cancelled',
              settlementLock: result.settlementLock,
              prepareBeforeRelease: result.status === 'cancelled' ? prepareBeforeRelease : undefined,
            });
          } catch (error) {
            takeoverError = error;
          }
          /* eslint-enable no-catch-all/no-catch-all */
        }
        let lockRetained = stopId !== undefined && isTakeoverLockRetained(stopId, result.settlementLock);
        if (result.status !== 'cancelled') {
          settleInterruptAttempt('succeeded');
          if (takeoverError !== undefined) throw takeoverError;
          return;
        }
        let waitingJobs: readonly string[] = result.waitingJobs;
        /* eslint-disable no-catch-all/no-catch-all -- keep the release barrier closed on interruption failure and defer lease release for sweep retry */
        try {
          if (queue) await queue.interruptJob(result.job.id, running);
          settleInterruptAttempt('succeeded');
        } catch (interruptError) {
          settleInterruptAttempt('failed');
          takeoverError ??= interruptError;
        }
        /* eslint-enable no-catch-all/no-catch-all */
        if (queue) await queue.runtime.closeJob(result.job.id).catch(() => undefined);
        if (!lockRetained) {
          if (currentBarrier().state !== 'succeeded' && result.settledTakeover && result.settlementLock) {
            deferFailedTakeoverLeaseRelease({
              stop: result.settledTakeover.stop,
              outcome: result.settledTakeover.outcome,
              lock: result.settlementLock,
              releaseAllJobLeases: true,
              runtime: queue?.runtime,
              wakeWaiters: queue ? (ids, eventId) => queue.wakeWaiters(ids, eventId) : undefined,
              waitingJobs,
              notifyBrowser: true,
              prepareBeforeRelease,
            });
            lockRetained = true;
          } else {
            let leaseFailed = false;
            if (result.deferredLeaseRelease === 'all') {
              result.settlementLock?.releaseSites();
              /* eslint-disable no-catch-all/no-catch-all -- failed lease release retains the settlement lock for sweep retry */
              try {
                const released = await releaseAllJobLeasesForStop(getDb(), result.job.id, stopId);
                waitingJobs = [...new Set([...waitingJobs, ...released])];
              } catch (leaseError) {
                leaseFailed = true;
                takeoverError ??= leaseError;
                if (result.settledTakeover && result.settlementLock) {
                  deferFailedTakeoverLeaseRelease({
                    stop: result.settledTakeover.stop,
                    outcome: result.settledTakeover.outcome,
                    lock: result.settlementLock,
                    releaseAllJobLeases: true,
                    runtime: queue?.runtime,
                    wakeWaiters: queue ? (ids, eventId) => queue.wakeWaiters(ids, eventId) : undefined,
                    waitingJobs,
                    notifyBrowser: true,
                  });
                  lockRetained = true;
                }
              }
              /* eslint-enable no-catch-all/no-catch-all */
            }
            if (!leaseFailed) {
              result.settlementLock?.releaseAll();
              if (queue) {
                const wakeEventId = result.settledTakeover
                  ? takeoverWaiterEventId(result.settledTakeover.stop.id, result.settledTakeover.outcome)
                  : `cancel:${result.job.id}`;
                await queue.wakeWaiters(waitingJobs, wakeEventId);
                if (stopId) await clearPendingTakeoverWaiters(getDb(), stopId).catch(() => undefined);
              } else if (waitingJobs.length === 0 && stopId) {
                await clearPendingTakeoverWaiters(getDb(), stopId).catch(() => undefined);
              }
            }
          }
        }
        if (result.settledTakeover && !lockRetained) {
          /* eslint-disable no-catch-all/no-catch-all -- preserve first error while still delivering terminal takeover notice after cleanup */
          try {
            await deliverTakeoverOutcome(result.settledTakeover.stop, result.settledTakeover.outcome);
          } catch (error) {
            takeoverError ??= error;
          }
          /* eslint-enable no-catch-all/no-catch-all */
        }
        if (takeoverError !== undefined) throw takeoverError;
      } finally {
        settleInterruptAttempt('failed');
        if (stopId === undefined || !isTakeoverLockRetained(stopId, result.settlementLock)) {
          result.settlementLock?.releaseAll();
        }
      }
    })(),
  ]);
  const failed = cleanup.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}

export async function cancelBrowserJob(
  thread: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJobCancellation> {
  let result: BrowserJobCancellation | undefined;
  try {
    result = await store.db.transaction(async () => {
      result = await cancelBrowserJobInTransaction(thread, store, owner);
      return result;
    });
  } catch (error) {
    result?.settlementLock?.releaseAll();
    throw error;
  }
  await finishBrowserJobCancellation(result);
  return result;
}

/**
 * Completes a cancellation that answered in_progress once the work it waited
 * for has settled; until then the job stays live so it can settle it.
 */
export async function finishRequestedCancellation(jobId: string, queue: BrowserQueue): Promise<void> {
  const { db } = queue.store;
  const result = await db.transaction(async (): Promise<BrowserJobCancellation | undefined> => {
    const job = await db.get<BrowserJob & { cancel_requested: number }>(
      'SELECT * FROM gws_ea_browser_jobs WHERE id = ?',
      jobId,
    );
    if (!job || job.cancelled || !job.cancel_requested || (await unresolvedWork(db, jobId))) return undefined;
    await db.run(
      'UPDATE gws_ea_browser_jobs SET cancelled = 1, updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      jobId,
    );
    return {
      status: 'cancelled',
      thread: job.thread_id,
      job: { ...job, cancelled: 1 },
      waitingJobs: await new SiteLeaseStore(db).release(jobId),
    };
  });
  if (result) await finishBrowserJobCancellation(result, queue);
}

const JOB_IDLE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Terminal sessions close conditionally; durable jobs and purchase uncertainty remain. */
export async function sweepBrowserJobSessions(
  at = new Date().toISOString(),
  store = new BrowserStore(),
): Promise<void> {
  const cutoff = Date.parse(at) - JOB_IDLE_RETENTION_MS;
  const jobs = await store.db.all<BrowserJob>('SELECT * FROM gws_ea_browser_jobs ORDER BY id');
  for (const job of jobs) {
    const session = await getSession(job.browser_session_id);
    if (!session || session.status !== 'active' || session.container_status === 'running') continue;
    if (
      !(
        Math.max(
          Date.parse(job.updated_at),
          Date.parse(session.created_at),
          Date.parse(session.last_active ?? session.created_at),
        ) <= cutoff
      )
    )
      continue;
    const view = await readBrowserJob(job.thread_id, store);
    if (!view || (view.state !== 'idle' && view.state !== 'cancelled')) continue;
    if ((await store.pending(job.id)).length > 0) continue;
    const mailbox = await withExistingMailboxSession(session.agent_group_id, session.id, (messages) => ({
      latest: Math.max(
        ...messages.getInboundHistory(1).map((message) => Date.parse(message.timestamp)),
        ...messages.getOutboundHistory(1).map((message) => Date.parse(message.timestamp)),
      ),
      pending:
        messages.countDueMessages() > 0 ||
        messages.getProcessingClaims().length > 0 ||
        messages.getDueMessages(messages.getDeliveredIds()).length > 0,
    }));
    if (mailbox?.pending) continue;
    const lastActivity = Math.max(
      Date.parse(job.updated_at),
      Date.parse(session.created_at),
      Date.parse(session.last_active ?? session.created_at),
      mailbox?.latest ?? -Infinity,
    );
    if (!(lastActivity <= cutoff)) continue;
    await store.db.transaction(async () => {
      const currentSession = await getSession(session.id);
      const currentJob = await store.getJob(job.id);
      if (
        !currentSession ||
        !currentJob ||
        currentSession.status !== 'active' ||
        currentSession.container_status === 'running' ||
        currentSession.last_active !== session.last_active ||
        currentJob.updated_at !== job.updated_at ||
        currentJob.cancelled !== job.cancelled
      )
        return;
      // Re-read host-owned work under the closing transaction; workers cannot race it.
      const pending = await store.pending(job.id);
      const lease = await store.db.get('SELECT 1 FROM gws_ea_browser_site_leases WHERE job_id = ? LIMIT 1', job.id);
      const purchase =
        ((await store.db.hasTable('gws_ea_browser_authorities')) &&
          ((await store.db.get(
            "SELECT 1 FROM gws_ea_browser_authorities WHERE job_id = ? AND state IN ('live','committing') LIMIT 1",
            job.id,
          )) ||
            (await store.db.get(
              "SELECT 1 FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' LIMIT 1",
              job.id,
            )))) ||
        ((await store.db.hasTable('gws_ea_browser_payment_intents')) &&
          (await store.db.get(
            `SELECT 1 FROM gws_ea_browser_payment_intents
             WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})
             LIMIT 1`,
            job.id,
          )));
      const watch =
        (await store.db.hasTable('gws_ea_browser_watches')) &&
        (await store.db.get(
          "SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('awaiting_principal','armed','checking','preparing','booking') LIMIT 1",
          job.id,
        ));
      // An unresolved credential attempt can be settled only through this job.
      const credential = (await heldCredentialSites(job.id)).size > 0;
      const takeover = (await hasActiveTakeover(store.db, job.id)) || (await store.hasTakeoverPageHold(job.id));
      if (pending.length > 0 || lease || purchase || watch || credential || takeover) return;
      await updateSession(session.id, { status: 'closed' });
    });
  }
}

export const browserDelegateGuard = defineGuardedAction({
  action: 'gws_ea_browser.delegate',
  async decide({ actor }) {
    const policy = await browserAvailability();
    if (actor.kind !== 'agent' || !(await hasBrowserAccess(actor.agentGroupId)))
      return DENY('Only an agent with browser access may manage browser jobs.');
    if (!policy.available) return DENY('Browser is unavailable; ask your operator to check Chrome.');
    return ALLOW('An agent with browser access manages its own browser errands.');
  },
});

/** Local job management remains available when the browser prerequisite is unavailable. */
export const browserManagementGuard = defineGuardedAction({
  action: 'gws_ea_browser.manage',
  async decide({ actor }) {
    if (actor.kind !== 'agent' || !(await hasBrowserAccess(actor.agentGroupId)))
      return DENY('Only an agent with browser access may manage browser jobs.');
    return ALLOW('An agent with browser access manages its own browser errands.');
  },
});

export function registerBrowserCancellationDelivery(queue: () => BrowserQueue): void {
  registerDeliveryAction(
    'cancel_job',
    answeringAction('cancel_job', async (content, session) => {
      if (typeof content.thread !== 'string' || !content.thread) throw invalidArgs('thread is required');
      configureBrowserCancellation(queue());
      // Each agent cancels only the errands it opened.
      const result = await cancelBrowserJob(content.thread, undefined, session.agent_group_id);
      return { status: result.status, thread: result.thread };
    }),
    answeredGuard(browserManagementGuard),
  );
}
