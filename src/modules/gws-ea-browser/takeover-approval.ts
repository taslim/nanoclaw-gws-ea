import type { Page } from 'playwright-core';

import { REJECT_OPTION } from '../../channels/ask-question.js';
import { forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getSession } from '../../db/sessions.js';
import { DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { formatLocalTimeWithZone } from '../../timezone.js';
import type { PendingApproval } from '../../types.js';
import {
  detachApproval,
  finishApprovalWithdrawal,
  registerApprovalHandler,
  requestApproval,
} from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { principalApproverUserId } from '../gws-ea-profile/db.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import { browserAvailability } from './availability.js';
import { ERRAND_ORIGIN_LINE } from './cards.js';
import { hasPageSubmissionHold, registrableSite } from './commit-classifier.js';
import { BrowserStore } from './db.js';
import { closeFreeDialog } from './free-press.js';
import {
  beginTakeoverSettlementLock,
  heldCredentialSites,
  isTakeoverSettlingForJob,
  type TakeoverSettlementLock,
} from './leases.js';
import { writeBrowserNotice } from './notices.js';
import { resetPageObservation } from './observe.js';
import { mainDocumentLoader, pageFieldHoldsHostSecret, sanitizeBrowserUrl } from './page-privacy.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';
import type { BrowserQueue } from './queue.js';
import {
  bindTakeoverApproval,
  claimTakeover,
  clearPendingTakeoverWaiters,
  clearTakeoverGrace,
  countTakeoversForJob,
  disconnectActiveTakeovers,
  findTakeoverApproval,
  getActiveTakeoverForJob,
  getChallengeStop,
  isTerminalTakeoverStatus,
  listActiveTakeovers,
  listExpiredActiveTakeovers,
  listPendingTakeoverOutcomes,
  markChallengeStopUnavailable,
  markTakeoverOutcomeDelivered,
  MAX_TAKEOVERS_PER_JOB,
  parseApprovalStopPayload,
  parseLeasedSites,
  releaseAllJobLeasesForStop,
  releaseTakeoverLeasesForStop,
  settleTakeover,
  supersedeAllOpenChallengeStops,
  supersedeOpenChallengeStops,
  TAKEOVER_APPROVAL_ACTION,
  type ActiveTakeoverTerminalStatus,
  type ChallengeStop,
  type SettleTakeoverResult,
} from './takeover-store.js';
import { loadPrincipalClock } from './watch-policy.js';

const STOP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const APPROVAL_EXPIRY_OFFSET_MS = 60_000;

/** Stops whose `requestApproval` delivery is currently in flight; terminal transitions defer approval deletion. */
export const creatingTakeoverCards = new Set<string>();

const expiryTimers = new Map<string, NodeJS.Timeout>();

export type TakeoverWebHostResolver = () => Promise<string | undefined>;

export type TakeoverTeardownResult = { readonly safe: true } | { readonly safe: false; readonly openPage: Page };

export interface TakeoverSessionHooks {
  readonly onActivate: (stop: ChallengeStop, page: Page) => Promise<void> | void;
  readonly onSettle: (
    stop: ChallengeStop,
    outcome: ActiveTakeoverTerminalStatus,
    options: { readonly runtime?: BrowserExecutionContext['runtime'] },
  ) => Promise<TakeoverTeardownResult | void> | TakeoverTeardownResult | void;
  readonly closeAll: () => Promise<void> | void;
}

interface PendingUnsafeTakeover {
  readonly stop: ChallengeStop;
  readonly outcome: ActiveTakeoverTerminalStatus;
  readonly page?: Page;
  readonly lock: TakeoverSettlementLock;
  readonly releaseAllJobLeases: boolean;
  readonly runtime?: BrowserExecutionContext['runtime'];
  readonly wakeWaiters?: (jobIds: readonly string[], eventId: string) => Promise<void>;
  readonly waitingJobs: readonly string[];
  readonly notifyBrowser: boolean;
  readonly prepareBeforeRelease?: () => Promise<boolean>;
  retrying: boolean;
}

const pendingUnsafeTakeovers = new Map<string, PendingUnsafeTakeover>();
const inFlightSettlements = new Map<string, number>();

function enterInFlightSettlement(stopId: string): () => void {
  inFlightSettlements.set(stopId, (inFlightSettlements.get(stopId) ?? 0) + 1);
  let exited = false;
  return () => {
    if (exited) return;
    exited = true;
    const next = (inFlightSettlements.get(stopId) ?? 1) - 1;
    if (next <= 0) inFlightSettlements.delete(stopId);
    else inFlightSettlements.set(stopId, next);
  };
}

/** True when `stopId` transferred `lock` (or any lock if omitted) to `pendingUnsafeTakeovers` pending tab closure or lease retry. */
export function isTakeoverLockRetained(stopId: string, lock?: TakeoverSettlementLock): boolean {
  const entry = pendingUnsafeTakeovers.get(stopId);
  if (!entry) return false;
  return lock === undefined ? true : entry.lock === lock;
}

/** Stable waiter wakeup event ID shared across initial settlement, cancellation, and recovery retries. */
export function takeoverWaiterEventId(stopId: string, outcome: ActiveTakeoverTerminalStatus): string {
  return `takeover:${stopId}:${outcome}`;
}

/** Retains a settlement lock in `pendingUnsafeTakeovers` when a post-teardown lease release fails so no newer request can renew leases before sweep retries. */
export function deferFailedTakeoverLeaseRelease(input: {
  readonly stop: ChallengeStop;
  readonly outcome: ActiveTakeoverTerminalStatus;
  readonly lock: TakeoverSettlementLock;
  readonly releaseAllJobLeases: boolean;
  readonly runtime?: BrowserExecutionContext['runtime'];
  readonly wakeWaiters?: (jobIds: readonly string[], eventId: string) => Promise<void>;
  readonly waitingJobs: readonly string[];
  readonly notifyBrowser: boolean;
  readonly prepareBeforeRelease?: () => Promise<boolean>;
}): void {
  input.lock.restoreSites(parseLeasedSites(input.stop.leased_sites_json));
  if (pendingUnsafeTakeovers.has(input.stop.id)) return;
  pendingUnsafeTakeovers.set(input.stop.id, {
    stop: input.stop,
    outcome: input.outcome,
    page: undefined,
    lock: input.lock,
    releaseAllJobLeases: input.releaseAllJobLeases,
    runtime: input.runtime,
    wakeWaiters: input.wakeWaiters,
    waitingJobs: input.waitingJobs,
    notifyBrowser: input.notifyBrowser,
    prepareBeforeRelease: input.prepareBeforeRelease,
    retrying: false,
  });
}

let webHostResolver: TakeoverWebHostResolver | undefined;
let sessionHooks: TakeoverSessionHooks | undefined;
let activeTakeoverQueue: BrowserQueue | undefined;

export function configureTakeoverWebHost(resolver: TakeoverWebHostResolver | undefined): void {
  webHostResolver = resolver;
}

export function configureTakeoverSessionHooks(hooks: TakeoverSessionHooks | undefined): void {
  sessionHooks = hooks;
}

export function configureTakeoverQueue(queue: BrowserQueue | undefined): void {
  activeTakeoverQueue = queue;
}

async function defaultResolveWebHost(): Promise<string | undefined> {
  const policy = await readWebPolicy();
  if (policy.status !== 'enabled') return undefined;
  const { webReadiness } = await import('../gws-ea-web/index.js');
  return (await webReadiness.publicationReady(policy.config)) ? policy.config.hostname : undefined;
}

async function resolveTakeoverWebHost(): Promise<string | undefined> {
  /* eslint-disable no-catch-all/no-catch-all -- unready or disabled optional web surface falls back to web_unavailable */
  try {
    return await (webHostResolver ?? defaultResolveWebHost)();
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function clearExpiryTimer(stopId: string): void {
  const timer = expiryTimers.get(stopId);
  if (!timer) return;
  clearTimeout(timer);
  expiryTimers.delete(stopId);
}

function queueSideEffectOptions(queue?: BrowserQueue): Pick<TakeoverSideEffectOptions, 'runtime' | 'wakeWaiters'> {
  const effective = queue ?? activeTakeoverQueue;
  return {
    runtime: effective?.runtime,
    wakeWaiters: effective ? (ids, eventId) => effective.wakeWaiters(ids, eventId) : undefined,
  };
}

function scheduleExpiryTimer(stop: ChallengeStop): void {
  clearExpiryTimer(stop.id);
  if (!stop.expires_at) return;
  const delayMs = Math.max(0, Date.parse(stop.expires_at) - Date.now());
  const timer = setTimeout(() => {
    expiryTimers.delete(stop.id);
    void settleActiveTakeover(stop.id, 'expired').catch((error: unknown) => {
      log.warn('Scheduled takeover expiry settlement failed', { stopId: stop.id, error: String(error) });
    });
  }, delayMs);
  timer.unref();
  expiryTimers.set(stop.id, timer);
}

export function clearAllTakeoverTimers(): void {
  for (const timer of expiryTimers.values()) clearTimeout(timer);
  expiryTimers.clear();
  for (const entry of pendingUnsafeTakeovers.values()) entry.lock.releaseAll();
  pendingUnsafeTakeovers.clear();
  inFlightSettlements.clear();
}

async function finishPendingUnsafeTakeover(stopId: string): Promise<void> {
  const entry = pendingUnsafeTakeovers.get(stopId);
  if (!entry || entry.retrying) return;
  entry.retrying = true;
  try {
    if (entry.page && !entry.page.isClosed()) {
      await entry.runtime?.closeJob?.(entry.stop.job_id).catch(() => undefined);
      if (!entry.page.isClosed()) {
        await entry.page.close().catch(() => undefined);
      }
    }
    if (entry.page && !entry.page.isClosed()) return;
    if (entry.prepareBeforeRelease) {
      let ready = false;
      /* eslint-disable no-catch-all/no-catch-all -- failed pre-release preparation keeps the settlement lock retained for sweep retry */
      try {
        ready = await entry.prepareBeforeRelease();
      } catch (error) {
        log.warn('Deferred takeover pre-release preparation failed; will retry on sweep', {
          stopId: entry.stop.id,
          jobId: entry.stop.job_id,
          error: String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
      if (!ready) return;
    }

    const db = getDb();
    entry.lock.releaseSites();
    let releasedWaiters: string[];
    /* eslint-disable no-catch-all/no-catch-all -- failed lease release must retain retry state and release mode until sweep succeeds */
    try {
      releasedWaiters = entry.releaseAllJobLeases
        ? await releaseAllJobLeasesForStop(db, entry.stop.job_id, entry.stop.id)
        : await releaseTakeoverLeasesForStop(db, entry.stop.id);
    } catch (error) {
      entry.lock.restoreSites(parseLeasedSites(entry.stop.leased_sites_json));
      log.warn('Failed to release leases after unsafe takeover tab closed; will retry on sweep', {
        stopId: entry.stop.id,
        jobId: entry.stop.job_id,
        error: String(error),
      });
      return;
    }
    /* eslint-enable no-catch-all/no-catch-all */
    pendingUnsafeTakeovers.delete(stopId);
    entry.lock.releaseAll();
    const allWaitingJobs = [...new Set([...entry.waitingJobs, ...releasedWaiters])];
    if (allWaitingJobs.length > 0 && entry.wakeWaiters) {
      /* eslint-disable no-catch-all/no-catch-all -- waiter wake failure preserves durable pendingWaiters for sweep retry */
      try {
        await entry.wakeWaiters(allWaitingJobs, takeoverWaiterEventId(entry.stop.id, entry.outcome));
        await clearPendingTakeoverWaiters(db, entry.stop.id).catch(() => undefined);
      } catch (error) {
        log.warn('Failed to wake site waiters after unsafe takeover tab close; will retry on sweep', {
          stopId: entry.stop.id,
          jobId: entry.stop.job_id,
          error: String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    } else if (allWaitingJobs.length === 0) {
      await clearPendingTakeoverWaiters(db, entry.stop.id).catch(() => undefined);
    }
    if (entry.notifyBrowser) {
      /* eslint-disable no-catch-all/no-catch-all -- mailbox failure leaves outcome_delivered_at NULL for 30s sweep retry */
      try {
        await notifyTakeoverOutcome(entry.stop, entry.outcome);
      } catch (error) {
        log.warn('Failed to deliver deferred takeover outcome after unsafe tab close', {
          stopId: entry.stop.id,
          jobId: entry.stop.job_id,
          error: String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    } else {
      await markTakeoverOutcomeDelivered(db, entry.stop.id).catch(() => undefined);
    }
  } finally {
    entry.retrying = false;
  }
}

export function takeoverCardResolution(status: ChallengeStop['status']): string {
  switch (status) {
    case 'handed_back':
      return 'Handed back — continuing now.';
    case 'expired':
      return 'Time’s up — the 10-minute window ended.';
    case 'cancelled':
      return 'Cancelled — stopped waiting.';
    case 'withdrawn':
      return 'Task cancelled — stopped waiting.';
    case 'disconnected':
      return 'Tab closed — session ended.';
    default:
      return 'Closed — no longer open.';
  }
}

/** to: browser */
const TAKEOVER_OUTCOME_MESSAGES: Readonly<Record<ActiveTakeoverTerminalStatus, string>> = {
  handed_back:
    'The principal handed the tab back. Pre-takeover refs are stale; observe the page fresh before continuing.',
  expired:
    'The handoff timed out. Pre-takeover refs are stale; observe the page fresh to check whether the security check cleared before escalating.',
  cancelled:
    'The principal cancelled the handoff. Do not ask again on this unchanged page; report this to the agent that sent the errand.',
  withdrawn: 'The browser errand was cancelled; the handoff ended.',
  disconnected: 'The browser tab or Chrome closed during the handoff; report this to the agent that sent the errand.',
};

/** Only a live browser job may ask for its own challenge stop, and only the principal may act. */
export const browserTakeoverGuard = defineGuardedAction({
  action: 'gws_ea_browser.takeover',
  grantActionName: TAKEOVER_APPROVAL_ACTION,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload }) {
    if (actor.kind !== 'agent' || !actor.sessionId)
      return DENY('Only a live browser job can ask for a browser handoff.');
    const session = await getSession(actor.sessionId);
    const store = new BrowserStore(getDb());
    const stop = typeof payload.stopId === 'string' ? await getChallengeStop(getDb(), payload.stopId) : undefined;
    const job = stop ? await store.getJob(stop.job_id) : undefined;
    if (
      !session ||
      !stop ||
      stop.job_id !== payload.jobId ||
      session.agent_group_id !== actor.agentGroupId ||
      session.status !== 'active' ||
      !(await store.jobForSession(session, false)) ||
      job?.browser_session_id !== session.id ||
      job.cancelled
    )
      return DENY('The browser job is no longer live.');
    if (!(await browserAvailability()).available)
      return DENY('Browser is unavailable; ask your operator to check Chrome.');
    const principal = await principalApproverUserId();
    const holdReason =
      stop.stop_kind === 'blocked_action'
        ? 'Reviewing a blocked browser action requires the principal.'
        : 'Clearing a website security check requires the principal.';
    return principal ? HOLD(holdReason, principal) : DENY(noVerifiedPrincipalMessage());
  },
});

/** to: browser */
export function validateTakeoverRequest(content: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(content).some((key) => !['action', 'requestId', 'budget_ms', 'stop_id'].includes(key)))
    throw invalidArgs('Unknown browser handoff field.');
  if (typeof content.stop_id !== 'string' || !STOP_ID.test(content.stop_id))
    throw invalidArgs('A browser handoff needs the stop_id returned by a challenge stop.');
  return { stop_id: content.stop_id };
}

async function hasOpenPurchaseHold(jobId: string): Promise<boolean> {
  const db = getDb();
  if (
    (await db.hasTable('gws_ea_browser_purchase_cards')) &&
    (await db.get("SELECT 1 FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' LIMIT 1", jobId))
  )
    return true;
  if (
    (await db.hasTable('gws_ea_browser_authorities')) &&
    (await db.get(
      "SELECT 1 FROM gws_ea_browser_authorities WHERE job_id = ? AND state IN ('live','committing') LIMIT 1",
      jobId,
    ))
  )
    return true;
  if (
    (await db.hasTable('gws_ea_browser_payment_intents')) &&
    (await db.get(
      `SELECT 1 FROM gws_ea_browser_payment_intents
       WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})
       LIMIT 1`,
      jobId,
    ))
  )
    return true;
  return false;
}

export async function deliverTakeoverOutcome(stop: ChallengeStop, status: ActiveTakeoverTerminalStatus): Promise<void> {
  await notifyTakeoverOutcome(stop, status);
}

async function notifyTakeoverOutcome(stop: ChallengeStop, status: ActiveTakeoverTerminalStatus): Promise<void> {
  const db = getDb();
  const current = await getChallengeStop(db, stop.id);
  if (!current || current.status !== status || current.outcome_delivered_at !== null) return;
  const job = await new BrowserStore(db).getJob(stop.job_id);
  const session = job ? await getSession(job.browser_session_id) : undefined;
  if (!session) return;
  const trigger = status !== 'withdrawn';
  let written = false;
  try {
    await writeBrowserNotice(
      session,
      `browser-takeover-${stop.id}-${status}`,
      JSON.stringify({
        type: 'browser_takeover_outcome',
        job: stop.job_id,
        stop_id: stop.id,
        status,
        site: stop.site,
        message: TAKEOVER_OUTCOME_MESSAGES[status],
      }),
      { trigger },
    );
    written = true;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  await markTakeoverOutcomeDelivered(db, stop.id);
  if (written && trigger) void requestWake(session, 'approval-response').catch(() => undefined);
}

async function formatPrincipalExpiryWithZone(isoInstant: string): Promise<string> {
  /* eslint-disable no-catch-all/no-catch-all -- fall back to install timezone when whereabouts tables are absent */
  try {
    const clock = await loadPrincipalClock();
    return formatLocalTimeWithZone(isoInstant, clock(isoInstant));
  } catch {
    return formatLocalTimeWithZone(isoInstant, TIMEZONE);
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export interface TakeoverSideEffectOptions {
  readonly runtime?: BrowserExecutionContext['runtime'];
  readonly wakeWaiters?: ((jobIds: readonly string[], eventId: string) => Promise<void>) | false;
  /** Wake callback used only if teardown defers cleanup to `pendingUnsafeTakeovers` (defaults to `wakeWaiters`). */
  readonly unsafeRetryWakeWaiters?: (jobIds: readonly string[], eventId: string) => Promise<void>;
  readonly notifyBrowser?: boolean;
  /** Whether deferred unsafe-tab cleanup should deliver the outcome notice (defaults to `notifyBrowser !== false`). */
  readonly unsafeRetryNotifyBrowser?: boolean;
  /** Catch mailbox delivery errors so startup/shutdown recovery continues and 30s sweep retries later. */
  readonly bestEffortNotify?: boolean;
  /** Serialize teardown with `BrowserQueue.withJobLock` (only for callers outside `withJobLock`). */
  readonly acquireJobLock?: boolean;
  /** Release the takeover's non-purchase site leases only after teardown and secret scan complete. */
  readonly releaseLeasesAfterTeardown?: boolean;
  /** When retaining an unsafe open tab for a cancelled job, release all job leases once the page finally closes. */
  readonly releaseAllJobLeasesOnUnsafeRetry?: boolean;
  /** Keep `settlementLock` held on return when safe so the caller can run `closeJob` and release job leases first. */
  readonly deferLockRelease?: boolean;
  /** In-memory settlement lock guarding the job and leased sites across teardown. */
  readonly settlementLock?: TakeoverSettlementLock;
  /** Optional pre-release gate returning true once cancellation interruption completed (retried by sweep on failure). */
  readonly prepareBeforeRelease?: () => Promise<boolean>;
}

export interface TakeoverSideEffectOutcome {
  /** True when teardown failed to close an unscanned tab and retained the settlement lock until closure. */
  readonly lockRetained: boolean;
}

/** Runs post-commit teardown for a newly settled takeover: live session, tab hygiene, lease release, card edit, waiters, and notice. */
export async function finalizeTakeoverSideEffects(
  settled: Extract<SettleTakeoverResult, { readonly transitioned: true }>,
  options: TakeoverSideEffectOptions = {},
): Promise<TakeoverSideEffectOutcome> {
  const { stop, outcome, detachedApproval, waitingJobs } = settled;
  clearExpiryTimer(stop.id);
  const defaults = queueSideEffectOptions();
  const runtime = options.runtime ?? defaults.runtime;
  const defaultWakeWaiters = defaults.wakeWaiters === false ? undefined : defaults.wakeWaiters;
  const wakeWaiters = options.wakeWaiters === false ? undefined : (options.wakeWaiters ?? defaultWakeWaiters);

  const runTeardown = async (): Promise<TakeoverTeardownResult> => {
    let result: TakeoverTeardownResult = { safe: true };
    /* eslint-disable no-catch-all/no-catch-all -- live session or tab cleanup failure must fail closed and retain locks if an unscanned tab stays open */
    try {
      const hookResult = await sessionHooks?.onSettle(stop, outcome, { runtime });
      if (hookResult && !hookResult.safe) {
        result = hookResult;
      }
    } catch (error) {
      log.warn('Live takeover session teardown failed', { stopId: stop.id, outcome, error: String(error) });
      if (outcome !== 'withdrawn' && outcome !== 'disconnected') {
        await clearTakeoverGrace(getDb(), stop.job_id).catch(() => undefined);
        const existingBeforeClose = runtime?.existingPageForJob?.(stop.job_id);
        if (runtime?.closeJob) {
          await runtime.closeJob(stop.job_id).catch(() => undefined);
        } else if (existingBeforeClose && !existingBeforeClose.isClosed()) {
          await existingBeforeClose.close().catch(() => undefined);
        }
        const stillOpen =
          existingBeforeClose && !existingBeforeClose.isClosed()
            ? existingBeforeClose
            : runtime?.existingPageForJob?.(stop.job_id);
        if (stillOpen && !stillOpen.isClosed()) {
          result = { safe: false, openPage: stillOpen };
        }
      }
    }
    if (result.safe) {
      try {
        const page = runtime?.existingPageForJob?.(stop.job_id);
        if (page && !page.isClosed()) {
          closeFreeDialog(page);
          resetPageObservation(page);
        }
      } catch (error) {
        log.warn('Takeover page reset failed', { stopId: stop.id, outcome, error: String(error) });
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
    return result;
  };

  const exitInFlight = enterInFlightSettlement(stop.id);
  try {
    const teardownResult =
      options.acquireJobLock && activeTakeoverQueue
        ? await activeTakeoverQueue.withJobLock(stop.job_id, runTeardown)
        : await runTeardown();

    if (!teardownResult.safe && !teardownResult.openPage.isClosed()) {
      const retainedLock =
        options.settlementLock ?? beginTakeoverSettlementLock(stop.job_id, parseLeasedSites(stop.leased_sites_json));
      if (!pendingUnsafeTakeovers.has(stop.id)) {
        pendingUnsafeTakeovers.set(stop.id, {
          stop,
          outcome,
          page: teardownResult.openPage,
          lock: retainedLock,
          releaseAllJobLeases: Boolean(options.releaseAllJobLeasesOnUnsafeRetry),
          runtime,
          wakeWaiters: options.unsafeRetryWakeWaiters ?? wakeWaiters ?? defaultWakeWaiters,
          waitingJobs,
          notifyBrowser: options.unsafeRetryNotifyBrowser ?? options.notifyBrowser !== false,
          prepareBeforeRelease: options.prepareBeforeRelease,
          retrying: false,
        });
        if (typeof teardownResult.openPage.once === 'function') {
          teardownResult.openPage.once('close', () => {
            void finishPendingUnsafeTakeover(stop.id).catch((error: unknown) => {
              log.warn('Deferred unsafe takeover cleanup failed on page close', {
                stopId: stop.id,
                jobId: stop.job_id,
                error: String(error),
              });
            });
          });
        }
      }
      if (detachedApproval) {
        await finishApprovalWithdrawal(
          detachedApproval,
          takeoverCardResolution(outcome),
          outcome === 'expired' ? 'expired' : 'withdrawn',
        );
      }
      if (teardownResult.openPage.isClosed()) {
        if (options.prepareBeforeRelease) {
          void finishPendingUnsafeTakeover(stop.id).catch((error: unknown) => {
            log.warn('Deferred unsafe takeover cleanup failed after page close', {
              stopId: stop.id,
              jobId: stop.job_id,
              error: String(error),
            });
          });
        } else {
          await finishPendingUnsafeTakeover(stop.id);
        }
      }
      return { lockRetained: true };
    }

    let allWaitingJobs: readonly string[] = waitingJobs;
    if (options.releaseLeasesAfterTeardown) {
      options.settlementLock?.releaseSites();
      let releasedWaiters: string[];
      try {
        releasedWaiters = await releaseTakeoverLeasesForStop(getDb(), stop.id);
      } catch (error) {
        const retainedLock =
          options.settlementLock ?? beginTakeoverSettlementLock(stop.job_id, parseLeasedSites(stop.leased_sites_json));
        deferFailedTakeoverLeaseRelease({
          stop,
          outcome,
          lock: retainedLock,
          releaseAllJobLeases: Boolean(options.releaseAllJobLeasesOnUnsafeRetry),
          runtime,
          wakeWaiters: options.unsafeRetryWakeWaiters ?? wakeWaiters ?? defaultWakeWaiters,
          waitingJobs,
          notifyBrowser: options.unsafeRetryNotifyBrowser ?? options.notifyBrowser !== false,
          prepareBeforeRelease: options.prepareBeforeRelease,
        });
        if (detachedApproval) {
          await finishApprovalWithdrawal(
            detachedApproval,
            takeoverCardResolution(outcome),
            outcome === 'expired' ? 'expired' : 'withdrawn',
          ).catch(() => undefined);
        }
        throw error;
      }
      if (releasedWaiters.length > 0) {
        allWaitingJobs = [...new Set([...waitingJobs, ...releasedWaiters])];
      }
    }
    if (!options.deferLockRelease) {
      options.settlementLock?.releaseAll();
    }

    if (allWaitingJobs.length > 0 && wakeWaiters) {
      /* eslint-disable no-catch-all/no-catch-all -- wake failure keeps durable pendingWaiters for sweep retry */
      try {
        await wakeWaiters(allWaitingJobs, takeoverWaiterEventId(stop.id, outcome));
        await clearPendingTakeoverWaiters(getDb(), stop.id).catch(() => undefined);
      } catch (error) {
        log.warn('Failed to wake site waiters after takeover settlement; will retry on sweep', {
          stopId: stop.id,
          jobId: stop.job_id,
          outcome,
          error: String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    } else if (allWaitingJobs.length === 0 && !options.deferLockRelease) {
      await clearPendingTakeoverWaiters(getDb(), stop.id).catch(() => undefined);
    }
    if (detachedApproval) {
      await finishApprovalWithdrawal(
        detachedApproval,
        takeoverCardResolution(outcome),
        outcome === 'expired' ? 'expired' : 'withdrawn',
      );
    }
    if (options.notifyBrowser !== false) {
      if (options.bestEffortNotify) {
        /* eslint-disable no-catch-all/no-catch-all -- startup/shutdown recovery isolates mailbox failures so sweep retries later */
        try {
          await notifyTakeoverOutcome(stop, outcome);
        } catch (error) {
          log.warn('Failed to deliver takeover outcome notice; will retry on sweep', {
            stopId: stop.id,
            jobId: stop.job_id,
            outcome,
            error: String(error),
          });
        }
        /* eslint-enable no-catch-all/no-catch-all */
      } else {
        await notifyTakeoverOutcome(stop, outcome);
      }
    }
    return { lockRetained: false };
  } finally {
    exitInFlight();
  }
}

/** Atomically settles an active takeover, keeps job/sites locked across teardown & secret scan, then releases leases and notifies. */
export async function settleActiveTakeover(
  stopId: string,
  targetStatus: ActiveTakeoverTerminalStatus,
  options: TakeoverSideEffectOptions & { readonly now?: Date } = {},
): Promise<SettleTakeoverResult> {
  const db = getDb();
  const existing = await getChallengeStop(db, stopId);
  let lock: TakeoverSettlementLock | undefined =
    existing?.status === 'active'
      ? beginTakeoverSettlementLock(existing.job_id, parseLeasedSites(existing.leased_sites_json))
      : undefined;
  const exitInFlight = enterInFlightSettlement(stopId);
  let transitioned = false;
  try {
    const deferApprovalDetach = creatingTakeoverCards.has(stopId);
    const settled = await settleTakeover(db, {
      stopId,
      targetStatus,
      deferApprovalDetach,
      releaseLeases: false,
      now: options.now,
    });
    if (settled.transitioned) {
      transitioned = true;
      const leasedSites = parseLeasedSites(settled.stop.leased_sites_json);
      if (lock) {
        lock.extendSites(leasedSites);
      } else {
        lock = beginTakeoverSettlementLock(settled.stop.job_id, leasedSites);
      }
      await finalizeTakeoverSideEffects(settled, {
        ...options,
        // Skip withJobLock when request_takeover itself still holds the job lock during in-flight card delivery.
        acquireJobLock: !deferApprovalDetach,
        releaseLeasesAfterTeardown: true,
        settlementLock: lock,
      });
    }
    return settled;
  } finally {
    exitInFlight();
    if (!transitioned || !isTakeoverLockRetained(stopId, lock)) lock?.releaseAll();
  }
}

export async function executeTakeoverRequest(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { db } = context.store;
  const stopId = typeof payload.stop_id === 'string' ? payload.stop_id : '';
  const stop = await getChallengeStop(db, stopId);
  if (!stop || stop.job_id !== context.job.id) return { status: 'refused', reason: 'unknown_stop', repeat_safe: true };
  if (stop.status === 'active') {
    return {
      status: 'awaiting_principal',
      stop_id: stop.id,
      site: stop.site,
      ...(stop.expires_at ? { expires_at: stop.expires_at } : {}),
      repeat_safe: true,
    };
  }
  if (stop.status !== 'open') return { status: 'refused', reason: 'stop_used', repeat_safe: true };
  if (creatingTakeoverCards.has(stop.id)) {
    return {
      status: 'awaiting_principal',
      stop_id: stop.id,
      site: stop.site,
      ...(stop.expires_at ? { expires_at: stop.expires_at } : {}),
      repeat_safe: true,
    };
  }

  const approvalPayload = { stopId: stop.id, jobId: stop.job_id };
  const decision = await guard(browserTakeoverGuard, {
    actor: { kind: 'agent', agentGroupId: context.session.agent_group_id, sessionId: context.session.id },
    payload: approvalPayload,
  });
  if (decision.effect !== 'hold') throw forbidden(decision.reason);

  const activeForJob = await getActiveTakeoverForJob(db, context.job.id);
  if (activeForJob || isTakeoverSettlingForJob(context.job.id)) {
    return { status: 'stopped', reason: 'takeover_active', repeat_safe: true };
  }

  if ((await countTakeoversForJob(db, context.job.id)) >= MAX_TAKEOVERS_PER_JOB) {
    return { status: 'refused', reason: 'takeover_limit', repeat_safe: true };
  }

  const page = context.runtime.existingPageForJob?.(context.job.id);
  if (!page || page.isClosed()) {
    await supersedeOpenChallengeStops(db, context.job.id);
    return { status: 'stopped', reason: 'window_closed', repeat_safe: true };
  }

  const currentSite = registrableSite(page.url());
  const currentLoader = (await mainDocumentLoader(page).catch(() => undefined)) ?? null;
  if (currentSite !== stop.site || currentLoader !== stop.document_loader) {
    await supersedeOpenChallengeStops(db, context.job.id);
    return { status: 'refused', reason: 'stop_used', repeat_safe: true };
  }

  if (
    (await pageFieldHoldsHostSecret(page)) ||
    (await hasPageSubmissionHold(page)) ||
    (await heldCredentialSites(context.job.id)).size > 0
  ) {
    return { status: 'refused', reason: 'secret_field', repeat_safe: true };
  }
  if (await hasOpenPurchaseHold(context.job.id)) {
    return { status: 'refused', reason: 'purchase_blocked', repeat_safe: true };
  }

  const webHostname = await resolveTakeoverWebHost();
  if (!webHostname) {
    const unavailable = await markChallengeStopUnavailable(db, stop.id, context.job.id);
    const safeUrl = sanitizeBrowserUrl(page, page.url()) ?? (unavailable?.fallback_url || stop.fallback_url);
    return {
      status: 'stopped',
      reason: 'web_unavailable',
      site: stop.site,
      ...(safeUrl ? { url: safeUrl } : {}),
      repeat_safe: true,
    };
  }

  creatingTakeoverCards.add(stop.id);
  try {
    const claimed = await claimTakeover(db, { stopId: stop.id, jobId: context.job.id });
    if (!claimed.ok) {
      switch (claimed.reason) {
        case 'already_active':
          return {
            status: 'awaiting_principal',
            stop_id: claimed.stop.id,
            site: claimed.stop.site,
            ...(claimed.stop.expires_at ? { expires_at: claimed.stop.expires_at } : {}),
            repeat_safe: true,
          };
        case 'unknown_stop':
        case 'stop_used':
          return { status: 'refused', reason: claimed.reason, repeat_safe: true };
        case 'takeover_limit':
          return { status: 'refused', reason: 'takeover_limit', repeat_safe: true };
        case 'takeover_active':
        case 'takeover_settling':
          return { status: 'stopped', reason: 'takeover_active', repeat_safe: true };
        case 'site_busy':
          if (claimed.waitingJobs.length > 0) {
            await context.wakeWaiters(claimed.waitingJobs, `takeover-wait:${stop.id}`).catch(() => undefined);
          }
          return { status: 'stopped', reason: 'site_busy', repeat_safe: true };
      }
    }

    const activeStop = claimed.stop;
    if (!activeStop.takeover_id || !activeStop.expires_at) {
      throw new Error('Claimed takeover is missing required fields.');
    }

    try {
      closeFreeDialog(page);
      resetPageObservation(page);
      await sessionHooks?.onActivate(activeStop, page);
      scheduleExpiryTimer(activeStop);

      const linkUrl = `https://${webHostname}/browser/${activeStop.takeover_id}`;
      const approvalExpiresAt = new Date(Date.parse(activeStop.expires_at) + APPROVAL_EXPIRY_OFFSET_MS).toISOString();
      const expiresLabel = await formatPrincipalExpiryWithZone(activeStop.expires_at);
      const cardTitle =
        activeStop.stop_kind === 'blocked_action'
          ? `${activeStop.site} needs you to step in`
          : `${activeStop.site} needs a quick check`;
      const cardQuestion =
        activeStop.stop_kind === 'blocked_action'
          ? [
              `I paused on ${activeStop.site} because an action triggered a protected request.`,
              `Open it here: ${linkUrl}`,
              `Available until ${expiresLabel}. Review or complete the step, then tap Hand back.`,
            ].join('\n')
          : [
              `${activeStop.site} is asking for a quick security check before I can continue.`,
              `Open it here: ${linkUrl}`,
              `Available until ${expiresLabel}. Complete the check, then tap Hand back.`,
            ].join('\n');

      const approvalId = await requestApproval({
        session: context.session,
        agentName: 'browser',
        action: TAKEOVER_APPROVAL_ACTION,
        payload: approvalPayload,
        title: cardTitle,
        question: cardQuestion,
        options: [{ label: 'Cancel check', value: REJECT_OPTION, style: 'danger' }],
        approverUserId: decision.approverUserId,
        expiresAt: approvalExpiresAt,
        originLine: ERRAND_ORIGIN_LINE,
        details: { facts: { site: activeStop.site } },
      });

      if (!approvalId) {
        await withdrawUnpostedTakeover(db, activeStop.id, {
          runtime: context.runtime,
          wakeWaiters: context.wakeWaiters,
        });
        return { status: 'withdrawn', stop_id: activeStop.id, site: activeStop.site, repeat_safe: true };
      }

      const bound = await bindTakeoverApproval(db, activeStop.id, approvalId);
      if (bound.detachedApproval && bound.stop && bound.stop.status !== 'active') {
        await finishApprovalWithdrawal(
          bound.detachedApproval,
          takeoverCardResolution(bound.stop.status),
          bound.stop.status === 'expired' ? 'expired' : 'withdrawn',
        );
      }

      return {
        status: 'awaiting_principal',
        stop_id: activeStop.id,
        site: activeStop.site,
        expires_at: activeStop.expires_at,
        repeat_safe: true,
      };
    } catch (error) {
      const existingApproval = await findTakeoverApproval(db, activeStop).catch(() => undefined);
      if (existingApproval) {
        const bound = await bindTakeoverApproval(db, activeStop.id, existingApproval.approval_id).catch(
          () => undefined,
        );
        if (bound?.detachedApproval && bound.stop && bound.stop.status !== 'active') {
          await finishApprovalWithdrawal(
            bound.detachedApproval,
            takeoverCardResolution(bound.stop.status),
            bound.stop.status === 'expired' ? 'expired' : 'withdrawn',
          ).catch(() => undefined);
        }
        return {
          status: 'awaiting_principal',
          stop_id: activeStop.id,
          site: activeStop.site,
          expires_at: activeStop.expires_at,
          repeat_safe: true,
        };
      }
      await withdrawUnpostedTakeover(db, activeStop.id, {
        runtime: context.runtime,
        wakeWaiters: context.wakeWaiters,
      }).catch(() => undefined);
      throw error;
    }
  } finally {
    creatingTakeoverCards.delete(stop.id);
  }
}

async function withdrawUnpostedTakeover(
  db: ReturnType<typeof getDb>,
  stopId: string,
  options: Pick<TakeoverSideEffectOptions, 'runtime' | 'wakeWaiters'>,
): Promise<void> {
  const existing = await getChallengeStop(db, stopId);
  let lock =
    existing?.status === 'active'
      ? beginTakeoverSettlementLock(existing.job_id, parseLeasedSites(existing.leased_sites_json))
      : undefined;
  const exitInFlight = enterInFlightSettlement(stopId);
  let transitioned = false;
  try {
    const settled = await settleTakeover(db, {
      stopId,
      targetStatus: 'withdrawn',
      deferApprovalDetach: false,
      releaseLeases: false,
    });
    if (settled.transitioned) {
      transitioned = true;
      const leasedSites = parseLeasedSites(settled.stop.leased_sites_json);
      if (lock) {
        lock.extendSites(leasedSites);
      } else {
        lock = beginTakeoverSettlementLock(settled.stop.job_id, leasedSites);
      }
      const outcome = await finalizeTakeoverSideEffects(settled, {
        ...options,
        acquireJobLock: false,
        releaseLeasesAfterTeardown: true,
        notifyBrowser: false,
        settlementLock: lock,
      });
      if (!outcome.lockRetained) {
        await markTakeoverOutcomeDelivered(db, stopId);
      }
    }
  } finally {
    exitInFlight();
    if (!transitioned || !isTakeoverLockRetained(stopId, lock)) lock?.releaseAll();
  }
}

async function ignoreApprove(): Promise<void> {}

async function handleTakeoverApprovalRejection({ approval, outcome }: ApprovalResolvedEvent): Promise<void> {
  if (approval.action !== TAKEOVER_APPROVAL_ACTION || outcome !== 'reject') return;
  const payload = parseApprovalStopPayload(approval.payload);
  if (!payload) return;
  await settleActiveTakeover(payload.stopId, 'cancelled');
}

registerApprovalHandler(TAKEOVER_APPROVAL_ACTION, ignoreApprove, {
  restartSafe: true,
  rejectionNote: () => null,
  finalizeRejection: handleTakeoverApprovalRejection,
});

registerApprovalResolvedHandler(async (event) => {
  if (event.approval.action !== TAKEOVER_APPROVAL_ACTION || event.outcome !== 'expired') return;
  const payload = parseApprovalStopPayload(event.approval.payload);
  if (!payload) return;
  await settleActiveTakeover(payload.stopId, 'expired');
});

/** Periodic sweep: settles active takeovers past their 10-minute TTL without closing their tabs. */
export async function sweepBrowserTakeovers(queue?: BrowserQueue, now = new Date()): Promise<void> {
  const db = getDb();
  const expired = await listExpiredActiveTakeovers(db, now);
  const sideEffects = queueSideEffectOptions(queue);
  for (const stop of expired) {
    await settleActiveTakeover(stop.id, 'expired', { ...sideEffects, now });
  }
}

/** Repairs orphaned takeover approvals and delivers any pending terminal takeover notices. */
export async function recoverTakeoverOutcomes(queue?: BrowserQueue): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) return;

  const [active, pendingOutcomes, hasApprovalsTable] = await Promise.all([
    listActiveTakeovers(db),
    listPendingTakeoverOutcomes(db),
    db.hasTable('pending_approvals'),
  ]);
  const unboundActive = active.filter((stop) => !creatingTakeoverCards.has(stop.id) && stop.approval_id === null);
  const approvalRows = hasApprovalsTable
    ? await db.all<PendingApproval>(
        unboundActive.length > 0
          ? "SELECT * FROM pending_approvals WHERE action = ? AND status IN ('pending', 'rejected')"
          : "SELECT * FROM pending_approvals WHERE action = ? AND status = 'pending'",
        TAKEOVER_APPROVAL_ACTION,
      )
    : [];
  const sideEffects = queueSideEffectOptions(queue);

  for (const stop of unboundActive) {
    const match = approvalRows.find((row) => {
      const parsed = parseApprovalStopPayload(row.payload);
      return parsed?.stopId === stop.id && parsed.jobId === stop.job_id;
    });
    if (match) {
      await bindTakeoverApproval(db, stop.id, match.approval_id);
    } else {
      await withdrawUnpostedTakeover(db, stop.id, sideEffects);
    }
  }

  const activeById = new Set(active.map((stop) => stop.id));
  for (const row of approvalRows) {
    if (row.status !== 'pending') continue;
    const parsed = parseApprovalStopPayload(row.payload);
    if (!parsed || creatingTakeoverCards.has(parsed.stopId)) continue;
    if (activeById.has(parsed.stopId)) continue;
    const stop = await getChallengeStop(db, parsed.stopId);
    if (stop && stop.status === 'active') continue;
    const detached = await detachApproval(row.approval_id);
    if (detached) {
      await finishApprovalWithdrawal(
        detached,
        takeoverCardResolution(stop?.status ?? 'withdrawn'),
        stop?.status === 'expired' ? 'expired' : 'withdrawn',
      );
    }
  }

  for (const unsafeStopId of [...pendingUnsafeTakeovers.keys()]) {
    await finishPendingUnsafeTakeover(unsafeStopId);
  }

  for (const pending of pendingOutcomes) {
    if (!isTerminalTakeoverStatus(pending.status)) continue;
    if (
      pendingUnsafeTakeovers.has(pending.id) ||
      inFlightSettlements.has(pending.id) ||
      isTakeoverSettlingForJob(pending.job_id)
    )
      continue;
    /* eslint-disable no-catch-all/no-catch-all -- isolate per-errand lease or mailbox failures so unrelated errands and startup continue */
    try {
      const waiters = await releaseTakeoverLeasesForStop(db, pending.id);
      if (waiters.length > 0 && sideEffects.wakeWaiters) {
        try {
          await sideEffects.wakeWaiters(waiters, takeoverWaiterEventId(pending.id, pending.status));
          await clearPendingTakeoverWaiters(db, pending.id);
        } catch (wakeError) {
          log.warn('Failed to wake site waiters for pending takeover outcome; will retry on sweep', {
            stopId: pending.id,
            jobId: pending.job_id,
            status: pending.status,
            error: String(wakeError),
          });
        }
      } else if (waiters.length === 0) {
        await clearPendingTakeoverWaiters(db, pending.id);
      }
      await notifyTakeoverOutcome(pending, pending.status);
    } catch (error) {
      log.warn('Failed to deliver pending takeover outcome; will retry on sweep', {
        stopId: pending.id,
        jobId: pending.job_id,
        status: pending.status,
        error: String(error),
      });
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
}

/** Disconnects every active takeover (used on Chrome crash/stop or host shutdown). */
export async function disconnectLiveBrowserTakeovers(queue?: BrowserQueue): Promise<void> {
  const results = await disconnectActiveTakeovers(getDb(), {
    deferApprovalDetachFor: creatingTakeoverCards,
    releaseLeases: true,
  });
  const sideEffects = queueSideEffectOptions(queue);
  for (const settled of results) {
    if (!settled.transitioned) continue;
    await finalizeTakeoverSideEffects(settled, {
      ...sideEffects,
      notifyBrowser: true,
      bestEffortNotify: true,
    });
  }
}

/** Runs on host startup before site-lease sweeps: disconnects pre-restart active takeovers and supersedes open stops. */
export async function recoverBrowserTakeovers(queue: BrowserQueue): Promise<void> {
  configureTakeoverQueue(queue);
  await disconnectLiveBrowserTakeovers(queue);
  await supersedeAllOpenChallengeStops(queue.store.db);
  await recoverTakeoverOutcomes(queue);
}

/** Runs on host shutdown before `runtime.shutdown()`: closes live WS/CDP sessions and settles active takeovers. */
export async function shutdownBrowserTakeovers(queue?: BrowserQueue): Promise<void> {
  clearAllTakeoverTimers();
  /* eslint-disable no-catch-all/no-catch-all -- shutdown teardown must proceed to settle durable rows */
  try {
    await sessionHooks?.closeAll();
  } catch (error) {
    log.warn('Takeover live session closeAll failed during shutdown', { error: String(error) });
  }
  /* eslint-enable no-catch-all/no-catch-all */
  await disconnectLiveBrowserTakeovers(queue);
  configureTakeoverQueue(undefined);
}

export const requestTakeoverAction: BrowserQueuedAction = {
  validate: validateTakeoverRequest,
  execute: executeTakeoverRequest,
};
