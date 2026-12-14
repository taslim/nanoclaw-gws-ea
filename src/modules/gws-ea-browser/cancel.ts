/** Browser errand reads, cancellation, and session retention backed by `gws_ea_browser_errands`. */
import { invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getSession, updateSession } from '../../db/sessions.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import { formatLocalTimeWithZone } from '../../timezone.js';
import type { PendingApproval, Session } from '../../types.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import { errandSource, hasBrowserAccess } from './access.js';
import { browserAvailability } from './availability.js';
import { credentialAttempts } from './credential-attempts.js';
import { BrowserStore, type BrowserJob } from './db.js';
import { errandCockpit } from './errand-cockpit-session.js';
import { ErrandControlCoordinator, hasCancelRequested, type BrowserErrandRow } from './errands.js';
import { registrableSite } from './navigation-guard.js';
import { heldCredentialSites, SiteLeaseStore } from './leases.js';
import {
  ACTIVE_PAYMENT_INTENT_STATES_SQL,
  IN_FLIGHT_PAYMENT_INTENT_STATES_SQL,
  PaymentIntentStore,
  type PaymentIntentRow,
} from './payment-intent-store.js';
import {
  cleanErrandPaymentDom,
  detachIntentStatusCard,
  reconcileRemotePaymentCancellation,
} from './payment-orchestrator.js';
import { currencyExponent, formatMoney, parseStoredPaymentFacts } from './payment-types.js';
import type { BrowserQueue } from './queue.js';
import { loadPrincipalClock } from './watch-policy.js';
import { detachBrowserWatchCards, finishDetachedWatchCardWithdrawals } from './watch-state.js';

export type BrowserJobState = 'idle' | 'working' | 'awaiting_principal' | 'watching' | 'cancelled';

export interface BrowserJobTakeover {
  readonly site: string;
  readonly expires: string;
}

export interface BrowserJobPayment {
  readonly site: string;
  readonly provider: string;
  readonly state: 'awaiting_approval' | 'requires_action';
  readonly total?: string;
  readonly due_now?: string;
  readonly expires?: string;
}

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
  readonly open_payment?: BrowserJobPayment;
  readonly open_takeover?: BrowserJobTakeover;
  readonly unconfirmed?: readonly BrowserJobUnconfirmed[];
  readonly last_report?: { readonly at: string; readonly text: string };
}

function errandAsBrowserJob(errand: BrowserErrandRow): BrowserJob {
  return {
    id: errand.id,
    thread_id: errand.thread_id,
    browser_session_id: errand.browser_session_id ?? '',
    source_agent_group_id: errand.source_agent_group_id,
    cancelled: errand.controller === 'cancelled' ? 1 : 0,
    cancel_requested: hasCancelRequested(errand.latest_facts_json) ? 1 : 0,
    created_at: errand.created_at,
    updated_at: errand.updated_at,
  };
}

async function paymentStateForJob(
  store: BrowserStore,
  jobId: string,
  nowIso: string = new Date().toISOString(),
): Promise<{ open_payment?: BrowserJobPayment; unconfirmed?: BrowserJobUnconfirmed[] }> {
  if (!(await store.db.hasTable('gws_ea_browser_payment_intents'))) return {};
  const payment = await store.db.get<{
    site: string;
    provider_id: string;
    state: 'awaiting_approval' | 'requires_action';
    facts_json: string;
    expires_at: string | null;
  }>(
    `SELECT site,provider_id,state,facts_json,expires_at
       FROM gws_ea_browser_payment_intents
      WHERE job_id = ?
        AND state IN ('awaiting_approval','requires_action')
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC LIMIT 1`,
    jobId,
    nowIso,
  );
  const unconfirmedRows = await new PaymentIntentStore(store.db).listUnconfirmedForJob(jobId);
  if (!payment && unconfirmedRows.length === 0) return {};
  const clock = await loadPrincipalClock();
  const paymentFacts = payment ? parseStoredPaymentFacts(payment.facts_json) : undefined;
  const hasMoney =
    paymentFacts !== undefined && currencyExponent(paymentFacts.currency) !== undefined && paymentFacts.totalMinor > 0;
  return {
    ...(payment
      ? {
          open_payment: {
            site: payment.site,
            provider: payment.provider_id,
            state: payment.state,
            ...(paymentFacts && hasMoney ? { total: formatMoney(paymentFacts.totalMinor, paymentFacts.currency) } : {}),
            ...(paymentFacts && hasMoney
              ? { due_now: formatMoney(paymentFacts.dueNowMinor, paymentFacts.currency) }
              : {}),
            ...(payment.expires_at
              ? { expires: formatLocalTimeWithZone(payment.expires_at, clock(payment.expires_at)) }
              : {}),
          },
        }
      : {}),
    ...(unconfirmedRows.length > 0
      ? {
          unconfirmed: unconfirmedRows.map((row) => {
            const facts = parseStoredPaymentFacts(row.facts_json);
            const total =
              facts && currencyExponent(facts.currency) !== undefined && facts.totalMinor > 0
                ? formatMoney(facts.totalMinor, facts.currency)
                : undefined;
            return {
              attempt_id: row.id,
              what: facts ? `${facts.merchant} (${facts.site})` : row.site,
              ...(total ? { total } : {}),
              pressed: formatLocalTimeWithZone(row.updated_at, clock(row.updated_at)),
            };
          }),
        }
      : {}),
  };
}

/**
 * Resolves a browser errand or legacy job by errand id or thread id.
 * With `owner`, restricts resolution to errands opened by that agent group.
 */
export async function resolveBrowserJob(
  threadOrId: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJob | undefined> {
  if (await store.db.hasTable('gws_ea_browser_errands')) {
    const coordinator = new ErrandControlCoordinator(store.db);
    const errand = (await coordinator.getErrand(threadOrId)) ?? (await coordinator.getErrandByThread(threadOrId));
    if (errand) {
      if (owner !== undefined && errand.source_agent_group_id !== owner) return undefined;
      return errandAsBrowserJob(errand);
    }
  }
  const source = errandSource(threadOrId);
  const browser = await getBrowserAgentGroupId();
  if (source === undefined || browser === null || (owner !== undefined && source !== owner)) return undefined;
  const existing = await store.getJob(threadOrId);
  if (existing) return existing.source_agent_group_id === source ? existing : undefined;
  const session = await store.db.get<Session>(
    'SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id IS NULL AND thread_id = ?',
    browser,
    threadOrId,
  );
  if (!session) return undefined;
  return owner === undefined ? store.errandJob(session) : store.jobForSession(session);
}

export async function readBrowserJob(thread: string, store = new BrowserStore()): Promise<BrowserJobView | undefined> {
  const job = await resolveBrowserJob(thread, store);
  if (!job) return undefined;
  const browser = await getBrowserAgentGroupId();
  if (browser === null) return undefined;
  const errand = (await store.db.hasTable('gws_ea_browser_errands'))
    ? await new ErrandControlCoordinator(store.db).getErrand(job.id)
    : undefined;
  const leases = await store.db.all<{ site: string }>(
    'SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ? ORDER BY site',
    job.id,
  );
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
  const errandWaitingPrincipal =
    errand !== undefined &&
    (errand.controller === 'awaiting_decision' ||
      errand.controller === 'principal' ||
      errand.controller === 'principal_claiming' ||
      errand.controller === 'principal_frozen' ||
      errand.controller === 'principal_paused' ||
      errand.controller === 'principal_interrupted');

  let openTakeover: BrowserJobTakeover | undefined;
  if (
    errand &&
    (errand.controller === 'principal' ||
      errand.controller === 'principal_claiming' ||
      errand.controller === 'principal_frozen') &&
    errand.hold_expires_at
  ) {
    const clock = await loadPrincipalClock();
    openTakeover = {
      site: (errand.current_url ? registrableSite(errand.current_url) : undefined) || errand.title || 'browser',
      expires: formatLocalTimeWithZone(errand.hold_expires_at, clock(errand.hold_expires_at)),
    };
  }
  const report = job.browser_session_id
    ? await withExistingMailboxSession(browser, job.browser_session_id, (mailbox) =>
        mailbox.getLatestDeliveredAgentReport(job.source_agent_group_id),
      )
    : undefined;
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
  const isCancelled = job.cancelled === 1 || errand?.controller === 'cancelled';
  return {
    job,
    state: isCancelled
      ? 'cancelled'
      : errandWaitingPrincipal || watchCard || paymentWaiting
        ? 'awaiting_principal'
        : running || leases.length > 0 || paymentActive
          ? 'working'
          : watch
            ? 'watching'
            : 'idle',
    held_sites: leases.map((lease) => lease.site),
    ...(await paymentStateForJob(store, job.id, nowIso)),
    ...(openTakeover ? { open_takeover: openTakeover } : {}),
    ...(text === undefined || !report ? {} : { last_report: { at: report.timestamp, text } }),
  };
}

export interface BrowserJobCancellation {
  readonly status: 'cancelled' | 'already_cancelled' | 'already_completed' | 'in_progress';
  readonly thread: string;
  readonly job: BrowserJob;
  readonly waitingJobs: readonly string[];
  readonly withdrawnCards?: readonly PendingApproval[];
  readonly revokingPaymentIntents?: readonly PaymentIntentRow[];
}

async function committing(db: DbDriver, jobId: string): Promise<boolean> {
  const payment =
    (await db.hasTable('gws_ea_browser_payment_intents')) &&
    (await db.get(
      `SELECT 1 FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN (${IN_FLIGHT_PAYMENT_INTENT_STATES_SQL}) LIMIT 1`,
      jobId,
    ));
  const booking =
    (await db.hasTable('gws_ea_browser_watches')) &&
    (await db.get("SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status = 'booking' LIMIT 1", jobId));
  return Boolean(payment) || Boolean(booking);
}

async function unresolvedWork(db: DbDriver, jobId: string): Promise<boolean> {
  return (await committing(db, jobId)) || (await heldCredentialSites(jobId)).size > 0;
}

async function loadPendingRevokingPaymentIntents(db: DbDriver, jobId: string): Promise<PaymentIntentRow[]> {
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  return db.all<PaymentIntentRow>(
    "SELECT * FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state = 'revoking' ORDER BY created_at ASC, id ASC",
    jobId,
  );
}

export async function cancelBrowserJobInTransaction(
  thread: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJobCancellation> {
  const job = await resolveBrowserJob(thread, store, owner);
  if (!job) throw invalidArgs('No delegated browser job exists for that thread.');
  if (job.cancelled) {
    const pendingRevoking = await loadPendingRevokingPaymentIntents(store.db, job.id);
    return {
      status: 'already_cancelled',
      thread,
      job,
      waitingJobs: [],
      ...(pendingRevoking.length > 0 ? { revokingPaymentIntents: pendingRevoking } : {}),
    };
  }
  if (await store.db.hasTable('gws_ea_browser_errands')) {
    const existingErrand = await new ErrandControlCoordinator(store.db).getErrand(job.id);
    if (existingErrand?.controller === 'completed') {
      return { status: 'already_completed', thread, job, waitingJobs: [] };
    }
  }
  const revokingPaymentIntents: PaymentIntentRow[] = [];
  const withdrawnCards: PendingApproval[] = [];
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
  if (await store.db.hasTable('gws_ea_browser_watches')) {
    withdrawnCards.push(...(await detachBrowserWatchCards(job.id, 'cancelled')));
  }
  await credentialAttempts.abandonForJob(job.id);

  if (inProgress || (await heldCredentialSites(job.id)).size > 0) {
    if (await store.db.hasTable('gws_ea_browser_errands')) {
      const existing = await new ErrandControlCoordinator(store.db).getErrand(job.id);
      if (existing) {
        let facts: Record<string, unknown> = {};
        if (existing.latest_facts_json) {
          try {
            const parsed: unknown = JSON.parse(existing.latest_facts_json);
            if (isRecord(parsed)) {
              facts = { ...parsed };
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        facts.cancel_requested = true;
        await store.db.run(
          'UPDATE gws_ea_browser_errands SET latest_facts_json = ?, updated_at = ? WHERE id = ?',
          JSON.stringify(facts),
          new Date().toISOString(),
          job.id,
        );
      }
    }
    return {
      status: 'in_progress',
      thread,
      job,
      waitingJobs: [],
      withdrawnCards,
      ...(revokingPaymentIntents.length ? { revokingPaymentIntents } : {}),
    };
  }

  let releasedErrandWaiters: readonly string[] = [];
  if (await store.db.hasTable('gws_ea_browser_errands')) {
    const cancelledErrand = await new ErrandControlCoordinator(store.db).cancelErrand({
      errandId: job.id,
      callerAgentGroupId: owner ?? job.source_agent_group_id,
      isPrincipal: true,
    });
    if (cancelledErrand.ok) {
      releasedErrandWaiters = cancelledErrand.releasedWaitingErrandIds;
      withdrawnCards.push(...cancelledErrand.withdrawnSettleApprovals);
    } else if (cancelledErrand.code !== 'not_found') {
      throw new Error(`Failed to cancel browser errand ${job.id}: ${cancelledErrand.code}`);
    }
  }
  return {
    status: 'cancelled',
    thread,
    job,
    waitingJobs: [...new Set(releasedErrandWaiters)],
    withdrawnCards,
    ...(revokingPaymentIntents.length ? { revokingPaymentIntents } : {}),
  };
}

const CANCELLATION_CLEANUP_RETRY_BASE_MS = 1_000;
const CANCELLATION_CLEANUP_RETRY_MAX_MS = 30_000;

interface PendingCancellationCleanupEntry {
  readonly status: 'already_cancelled' | 'in_progress';
  readonly job: BrowserJob;
  readonly waitingJobs: readonly string[];
  readonly running?: string;
  readonly needsTeardown: boolean;
  readonly needsPaymentReconciliation: boolean;
}

let cancellationQueue: BrowserQueue | undefined;
let cancellationConfigEpoch = 0;
const pendingCancellationCleanup = new Map<string, PendingCancellationCleanupEntry>();
const cancellationCleanupRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightCancellationCleanupRetries = new Set<string>();

function clearCancellationCleanupRetry(jobId: string): void {
  const timer = cancellationCleanupRetryTimers.get(jobId);
  if (timer !== undefined) {
    clearTimeout(timer);
    cancellationCleanupRetryTimers.delete(jobId);
  }
}

function cancellationCleanupRetryDelayMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(attempt, 10));
  return Math.min(CANCELLATION_CLEANUP_RETRY_BASE_MS * 2 ** exponent, CANCELLATION_CLEANUP_RETRY_MAX_MS);
}

function scheduleCancellationCleanupRetry(
  jobId: string,
  queue: BrowserQueue | undefined,
  db: DbDriver,
  attempt = 0,
): void {
  if (cancellationCleanupRetryTimers.has(jobId)) return;
  if (!pendingCancellationCleanup.has(jobId)) return;
  const configEpoch = cancellationConfigEpoch;
  const delayMs = cancellationCleanupRetryDelayMs(attempt);
  const timer = setTimeout(() => {
    cancellationCleanupRetryTimers.delete(jobId);
    if (configEpoch !== cancellationConfigEpoch) return;
    if (inFlightCancellationCleanupRetries.has(jobId)) return;
    const pending = pendingCancellationCleanup.get(jobId);
    if (!pending) return;
    const retryQueue = queue ?? cancellationQueue;
    const retryDb = retryQueue?.store.db ?? db;
    inFlightCancellationCleanupRetries.add(jobId);
    void finishBrowserJobCancellationInternal(
      {
        status: pending.status,
        thread: pending.job.thread_id,
        job: pending.job,
        waitingJobs: [],
      },
      retryQueue,
      pending.running,
      retryDb,
      { retryAttempt: attempt + 1, configEpoch },
    )
      .catch((error: unknown) => {
        log.warn('Background retry of browser job cancellation cleanup failed; will retry', {
          jobId,
          attempt: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
        if (configEpoch === cancellationConfigEpoch && pendingCancellationCleanup.has(jobId)) {
          scheduleCancellationCleanupRetry(jobId, retryQueue, retryDb, attempt + 1);
        }
      })
      .finally(() => {
        inFlightCancellationCleanupRetries.delete(jobId);
      });
  }, delayMs);
  timer.unref();
  cancellationCleanupRetryTimers.set(jobId, timer);
}

export function configureBrowserCancellation(queue: BrowserQueue): void {
  cancellationQueue = queue;
  cancellationConfigEpoch += 1;
  for (const timer of cancellationCleanupRetryTimers.values()) {
    clearTimeout(timer);
  }
  cancellationCleanupRetryTimers.clear();
  pendingCancellationCleanup.clear();
  inFlightCancellationCleanupRetries.clear();
}

async function hasPendingTeardownCleanup(db: DbDriver, jobId: string, queue?: BrowserQueue): Promise<boolean> {
  if (pendingCancellationCleanup.get(jobId)?.needsTeardown) return true;
  if (
    (await db.hasTable('gws_ea_browser_site_leases')) &&
    Boolean(await db.get('SELECT 1 FROM gws_ea_browser_site_leases WHERE job_id = ? LIMIT 1', jobId))
  ) {
    return true;
  }
  if (queue && (await queue.store.pending(jobId)).length > 0) return true;
  return false;
}

async function finishBrowserJobCancellationInternal(
  result: BrowserJobCancellation,
  queue: BrowserQueue | undefined,
  running: string | undefined,
  db: DbDriver,
  options?: { readonly retryAttempt?: number; readonly configEpoch?: number },
): Promise<readonly string[]> {
  const configEpoch = options?.configEpoch ?? cancellationConfigEpoch;
  let finalWaitingJobs: readonly string[] = result.waitingJobs;
  const shouldRunTeardown =
    result.status === 'cancelled' ||
    (result.status === 'already_cancelled' && (await hasPendingTeardownCleanup(db, result.job.id, queue)));
  const revokingIntents = result.revokingPaymentIntents?.length
    ? result.revokingPaymentIntents
    : result.status === 'already_cancelled' || result.status === 'in_progress'
      ? await loadPendingRevokingPaymentIntents(db, result.job.id)
      : [];
  let remainingWaiters: readonly string[] = [];
  const cleanup = await Promise.allSettled([
    (async () => {
      if (!revokingIntents.length) return;
      const coordinator = (await db.hasTable('gws_ea_browser_errands')) ? new ErrandControlCoordinator(db) : undefined;
      let firstError: unknown;
      for (const intent of revokingIntents) {
        /* eslint-disable no-catch-all/no-catch-all -- attempt all revoking intents before surfacing the first failure */
        try {
          const reconciled = await reconcileRemotePaymentCancellation(db, intent, result.job.id, {
            queue,
            skipStatusCardUpdate: true,
            skipLeaseRelease: shouldRunTeardown,
          });
          if (reconciled.alreadySubmitted && coordinator) {
            await coordinator
              .markEffectUnknown(result.job.id, 'errand_cancelled_after_provider_settlement', { intentId: intent.id })
              .catch(() => undefined);
          }
        } catch (error) {
          firstError ??= error;
        }
        /* eslint-enable no-catch-all/no-catch-all */
      }
      await cleanErrandPaymentDom(result.job.id, queue?.runtime).catch(() => undefined);
      if (firstError !== undefined) throw firstError;
    })(),
    (async () => {
      if (!result.withdrawnCards?.length) return;
      await finishDetachedWatchCardWithdrawals(
        db,
        result.withdrawnCards,
        'Withdrawn: this browser errand was cancelled.',
        'withdrawn',
        { ignoreWithdrawalErrors: true, checkTable: true },
      );
    })(),
    (async () => {
      if (!shouldRunTeardown) return;
      const existing = pendingCancellationCleanup.get(result.job.id);
      const priorWaiters = existing?.waitingJobs ?? [];
      const baseWaiters = [...new Set([...priorWaiters, ...result.waitingJobs])];
      if (configEpoch === cancellationConfigEpoch) {
        pendingCancellationCleanup.set(result.job.id, {
          status: 'already_cancelled',
          job: result.job,
          waitingJobs: baseWaiters,
          ...(running !== undefined ? { running } : {}),
          needsTeardown: true,
          needsPaymentReconciliation: existing?.needsPaymentReconciliation ?? revokingIntents.length > 0,
        });
      }
      await errandCockpit.detachErrand(result.job.id, 'Errand cancelled').catch(() => undefined);
      if (queue) {
        await queue.interruptJob(result.job.id, running);
        await queue.runtime.closeJob(result.job.id).catch(() => undefined);
      }
      const leaseWaitingJobs = (await db.hasTable('gws_ea_browser_site_leases'))
        ? await new SiteLeaseStore(db).release(result.job.id)
        : [];
      const currentPending =
        configEpoch === cancellationConfigEpoch ? pendingCancellationCleanup.get(result.job.id) : undefined;
      const currentPendingWaiters = currentPending?.waitingJobs ?? [];
      const allWaitingJobs = [...new Set([...currentPendingWaiters, ...baseWaiters, ...leaseWaitingJobs])];
      if (configEpoch === cancellationConfigEpoch) {
        pendingCancellationCleanup.set(result.job.id, {
          status: 'already_cancelled',
          job: result.job,
          waitingJobs: allWaitingJobs,
          ...(running !== undefined ? { running } : {}),
          needsTeardown: true,
          needsPaymentReconciliation: currentPending?.needsPaymentReconciliation ?? revokingIntents.length > 0,
        });
      }
      const wokenWaiters = new Set<string>();
      if (queue) {
        let toWake = allWaitingJobs;
        while (toWake.length > 0) {
          await queue.wakeWaiters(toWake, `cancel:${result.job.id}`);
          for (const waiter of toWake) wokenWaiters.add(waiter);
          if (configEpoch !== cancellationConfigEpoch) break;
          const latestWaiters = pendingCancellationCleanup.get(result.job.id)?.waitingJobs ?? [];
          toWake = latestWaiters.filter((waiter) => !wokenWaiters.has(waiter));
        }
      }
      if (configEpoch === cancellationConfigEpoch) {
        const latestWaiters = pendingCancellationCleanup.get(result.job.id)?.waitingJobs ?? [];
        remainingWaiters = queue ? latestWaiters.filter((waiter) => !wokenWaiters.has(waiter)) : [];
      }
      finalWaitingJobs = [...new Set([...allWaitingJobs, ...wokenWaiters])];
    })(),
  ]);
  const paymentFailed = cleanup[0].status === 'rejected';
  const teardownFailed = cleanup[2].status === 'rejected';
  if (configEpoch === cancellationConfigEpoch) {
    const existingPending = pendingCancellationCleanup.get(result.job.id);
    const stillNeedsTeardown = shouldRunTeardown
      ? teardownFailed || remainingWaiters.length > 0
      : (existingPending?.needsTeardown ?? false);
    const stillNeedsPayment = paymentFailed
      ? (await loadPendingRevokingPaymentIntents(db, result.job.id)).length > 0
      : false;
    if (stillNeedsTeardown || stillNeedsPayment) {
      const nextWaiters = shouldRunTeardown
        ? teardownFailed
          ? (existingPending?.waitingJobs ?? result.waitingJobs)
          : remainingWaiters
        : (existingPending?.waitingJobs ?? []);
      const nextRunning = running ?? existingPending?.running;
      pendingCancellationCleanup.set(result.job.id, {
        status: result.status === 'in_progress' && !stillNeedsTeardown ? 'in_progress' : 'already_cancelled',
        job: result.job,
        waitingJobs: nextWaiters,
        ...(nextRunning !== undefined ? { running: nextRunning } : {}),
        needsTeardown: stillNeedsTeardown,
        needsPaymentReconciliation: stillNeedsPayment,
      });
      if (teardownFailed || paymentFailed) {
        scheduleCancellationCleanupRetry(result.job.id, queue, db, options?.retryAttempt ?? 0);
      }
    } else {
      pendingCancellationCleanup.delete(result.job.id);
      clearCancellationCleanupRetry(result.job.id);
    }
  }
  const failed = cleanup.find((entry) => entry.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return finalWaitingJobs;
}

export async function finishBrowserJobCancellation(
  result: BrowserJobCancellation,
  queue = cancellationQueue,
  running?: string,
): Promise<void> {
  await finishBrowserJobCancellationInternal(result, queue, running, queue?.store.db ?? getDb());
}

export async function cancelBrowserJob(
  thread: string,
  store = new BrowserStore(),
  owner?: string,
): Promise<BrowserJobCancellation> {
  const result = await store.db.transaction(async () => cancelBrowserJobInTransaction(thread, store, owner));
  const waitingJobs = await finishBrowserJobCancellationInternal(result, cancellationQueue, undefined, store.db);
  return { ...result, waitingJobs };
}

export async function finishRequestedCancellation(jobId: string, queue: BrowserQueue): Promise<void> {
  const { db } = queue.store;
  const result = await db.transaction(async (): Promise<BrowserJobCancellation | undefined> => {
    if (!(await db.hasTable('gws_ea_browser_errands'))) return undefined;
    const errand = await new ErrandControlCoordinator(db).getErrand(jobId);
    if (!errand || errand.controller === 'completed') return undefined;
    if (errand.controller === 'cancelled') {
      const needsTeardown = await hasPendingTeardownCleanup(db, jobId, queue);
      const pendingRevoking = await loadPendingRevokingPaymentIntents(db, jobId);
      if (!needsTeardown && pendingRevoking.length === 0) return undefined;
      const job = errandAsBrowserJob(errand);
      return {
        status: 'already_cancelled',
        thread: job.thread_id,
        job,
        waitingJobs: [],
        ...(pendingRevoking.length > 0 ? { revokingPaymentIntents: pendingRevoking } : {}),
      };
    }
    if (await unresolvedWork(db, jobId)) return undefined;
    if (!hasCancelRequested(errand.latest_facts_json)) return undefined;
    const cancelledErrand = await new ErrandControlCoordinator(db).cancelErrand({
      errandId: jobId,
      callerAgentGroupId: errand.source_agent_group_id,
      isPrincipal: true,
    });
    if (!cancelledErrand.ok) {
      if (cancelledErrand.code !== 'not_found') {
        throw new Error(`Failed to cancel browser errand ${jobId}: ${cancelledErrand.code}`);
      }
      return undefined;
    }
    if (cancelledErrand.errand.controller !== 'cancelled') return undefined;
    const releasedErrandWaiters = cancelledErrand.releasedWaitingErrandIds;
    const job = errandAsBrowserJob(errand);
    return {
      status: 'cancelled',
      thread: job.thread_id,
      job: { ...job, cancelled: 1 },
      waitingJobs: [...new Set(releasedErrandWaiters)],
      ...(cancelledErrand.withdrawnSettleApprovals.length > 0
        ? { withdrawnCards: cancelledErrand.withdrawnSettleApprovals }
        : {}),
    };
  });
  if (result) await finishBrowserJobCancellation(result, queue);
}

const JOB_IDLE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export async function sweepBrowserJobSessions(
  at = new Date().toISOString(),
  store = new BrowserStore(),
): Promise<void> {
  const cutoff = Date.parse(at) - JOB_IDLE_RETENTION_MS;
  if (!(await store.db.hasTable('gws_ea_browser_errands'))) return;
  const candidates = await store.db.all<BrowserErrandRow>(
    `SELECT e.* FROM gws_ea_browser_errands e
     JOIN sessions s ON s.id = e.browser_session_id
     WHERE s.status = 'active' AND s.container_status <> 'running'
     ORDER BY e.id`,
  );
  for (const candidate of candidates) {
    const job = errandAsBrowserJob(candidate);
    if (job.cancel_requested === 1 && candidate.controller !== 'cancelled' && candidate.controller !== 'completed') {
      continue;
    }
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
    if (
      candidate.controller === 'awaiting_decision' ||
      candidate.controller === 'principal' ||
      candidate.controller === 'principal_claiming' ||
      candidate.controller === 'principal_frozen' ||
      candidate.controller === 'principal_paused' ||
      candidate.controller === 'principal_interrupted'
    )
      continue;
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
      const currentJob = await resolveBrowserJob(job.id, store);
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
      const pending = await store.pending(job.id);
      const lease = await store.db.get('SELECT 1 FROM gws_ea_browser_site_leases WHERE job_id = ? LIMIT 1', job.id);
      const payment =
        (await store.db.hasTable('gws_ea_browser_payment_intents')) &&
        (await store.db.get(
          `SELECT 1 FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL}) LIMIT 1`,
          job.id,
        ));
      const watch =
        (await store.db.hasTable('gws_ea_browser_watches')) &&
        (await store.db.get(
          "SELECT 1 FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('awaiting_principal','armed','checking','preparing','booking') LIMIT 1",
          job.id,
        ));
      const credential = (await heldCredentialSites(job.id)).size > 0;
      const errand = await new ErrandControlCoordinator(store.db).getErrand(job.id);
      const errandHeld =
        errand !== undefined &&
        (errand.controller === 'principal' ||
          errand.controller === 'principal_claiming' ||
          errand.controller === 'principal_frozen' ||
          errand.controller === 'principal_paused' ||
          errand.controller === 'principal_interrupted' ||
          errand.controller === 'awaiting_decision');
      if (pending.length > 0 || lease || payment || watch || credential || errandHeld) return;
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

export const browserManagementGuard = defineGuardedAction({
  action: 'gws_ea_browser.manage',
  async decide({ actor }) {
    if (actor.kind !== 'agent' || !(await hasBrowserAccess(actor.agentGroupId)))
      return DENY('Only an agent with browser access may manage browser jobs.');
    return ALLOW('An agent with browser access manages its own browser errands.');
  },
});
