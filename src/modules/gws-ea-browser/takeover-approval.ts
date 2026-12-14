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
import { siteCard, ERRAND_ORIGIN_LINE } from './cards.js';
import { hasPageSubmissionHold, registrableSite } from './commit-classifier.js';
import { BrowserStore } from './db.js';
import {
  ErrandControlCoordinator,
  PRINCIPAL_HOLD_CONTROLLERS,
  resolveErrandJobIds,
  type BrowserDecisionKind,
  type BrowserDecisionRow,
  type BrowserErrandController,
  type BrowserErrandRow,
  type DecisionWakeCursor,
  type ErrandSweepCursor,
  type HandbackResult,
  type TransitionResult,
} from './errands.js';
import { closeFreeDialog } from './free-press.js';
import {
  beginTakeoverSettlementLock,
  heldCredentialSites,
  isTakeoverSettlingForJob,
  type TakeoverSettlementLock,
} from './leases.js';
import { writeBrowserNotice } from './notices.js';
import { resetPageObservation } from './observe.js';
import {
  mainDocumentLoader,
  pageFieldHoldsHostSecret,
  sanitizeBrowserUrl,
  scrubTakeoverSecretInputs,
} from './page-privacy.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL, type PaymentIntentRow } from './payment-intent-store.js';
import { revokeIntentInProvider } from './payment-orchestrator.js';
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
import { closePageBounded } from './windows.js';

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
      return 'Handed back. I’ll check the page.';
    case 'expired':
      return 'The 10-minute window ended.';
    case 'cancelled':
      return 'Security check cancelled.';
    case 'withdrawn':
      return 'Task cancelled.';
    case 'disconnected':
      return 'The tab closed.';
    default:
      return 'Security check closed.';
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
    const holdReason = 'Clearing a website security check requires the principal.';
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
  const [hasCards, hasAuthorities, hasIntents] = await Promise.all([
    db.hasTable('gws_ea_browser_purchase_cards'),
    db.hasTable('gws_ea_browser_authorities'),
    db.hasTable('gws_ea_browser_payment_intents'),
  ]);
  const [card, authority, intent] = await Promise.all([
    hasCards
      ? db.get("SELECT 1 FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' LIMIT 1", jobId)
      : Promise.resolve(undefined),
    hasAuthorities
      ? db.get(
          "SELECT 1 FROM gws_ea_browser_authorities WHERE job_id = ? AND state IN ('live','committing') LIMIT 1",
          jobId,
        )
      : Promise.resolve(undefined),
    hasIntents
      ? db.get(
          `SELECT 1 FROM gws_ea_browser_payment_intents
           WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})
           LIMIT 1`,
          jobId,
        )
      : Promise.resolve(undefined),
  ]);
  return Boolean(card || authority || intent);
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
      const cardTitle = `Security check on ${activeStop.site}`;
      const cardQuestion = `Complete the check by ${expiresLabel}, then choose Hand back.\n${linkUrl}`;

      const approvalId = await requestApproval({
        session: context.session,
        agentName: 'browser',
        action: TAKEOVER_APPROVAL_ACTION,
        payload: approvalPayload,
        ...siteCard(activeStop.site, cardTitle, 'Security check', cardQuestion),
        options: [{ label: 'Cancel check', selectedLabel: 'Check cancelled', value: REJECT_OPTION, style: 'danger' }],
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
  if (event.outcome !== 'expired') return;
  if (event.approval.action === TAKEOVER_APPROVAL_ACTION) {
    const payload = parseApprovalStopPayload(event.approval.payload);
    if (!payload) return;
    await settleActiveTakeover(payload.stopId, 'expired');
    return;
  }
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_decisions')) || !(await db.hasTable('gws_ea_browser_errands'))) {
    return;
  }
  const coordinator = new ErrandControlCoordinator(db);
  const expired = await coordinator.expireDecisionByApprovalId(event.approval.approval_id);
  if (!expired) return;
  await notifyExpiredDecisionSideEffects(coordinator, expired.errand, expired.decision, new Date());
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

// ---------------------------------------------------------------------------
// Errand Cockpit Control, Decision Sync, Payment × Takeover, and Handback
// ---------------------------------------------------------------------------

const ERRAND_PRE_PRESS_PAYMENT_STATES = new Set([
  'creating',
  'awaiting_approval',
  'requires_action',
  'approved_ready',
  'issuing',
  'revoking',
]);
const ERRAND_PRE_PRESS_PAYMENT_STATES_SQL =
  "'creating','awaiting_approval','requires_action','approved_ready','issuing','revoking'";
const ERRAND_ALL_ACTIVE_PAYMENT_STATES_SQL = `${ERRAND_PRE_PRESS_PAYMENT_STATES_SQL},'committing','unconfirmed'`;

export interface ErrandPrePressPaymentSummary {
  readonly intentId: string;
  readonly site: string;
  readonly state: string;
  readonly amountLabel: string;
}

export type BeginErrandClaimResult =
  | { readonly status: 'claimed'; readonly errand: BrowserErrandRow; readonly scoped3ds: boolean }
  | {
      readonly status: 'confirm_cancel_payment';
      readonly errand: BrowserErrandRow;
      readonly payment: ErrandPrePressPaymentSummary;
    }
  | {
      readonly status: 'rejected';
      readonly reason:
        | 'not_found'
        | 'invalid_state'
        | 'stale_epoch'
        | 'judge_in_flight'
        | 'input_draining'
        | 'active_pre_press_payment'
        | 'profile_leased_by_other'
        | 'unreadable_tab_open';
      readonly leaseHolderErrandId?: string;
      readonly errand?: BrowserErrandRow;
    };

export type HandbackErrandResult =
  HandbackResult | TransitionResult | { readonly ok: false; readonly reason: 'unreadable_tab_open' };

export type ConfirmPaymentCancelClaimResult =
  | { readonly status: 'claimed'; readonly errand: BrowserErrandRow; readonly scoped3ds: boolean }
  | {
      readonly status: 'failed';
      readonly reason: string;
      readonly errand?: BrowserErrandRow;
      readonly leaseHolderErrandId?: string;
    };

export interface ErrandControlHooks {
  readonly onStateChange?: (errand: BrowserErrandRow) => void;
  readonly onDecisionChange?: (errandId: string, decision: BrowserDecisionRow | null) => void;
  readonly onControlEvict?: (errandId: string, newEpoch: number) => Promise<void> | void;
  readonly onClearWatchOverlay?: (errandId: string) => Promise<void> | void;
  readonly onDrainInput?: (errandId: string) => Promise<void> | void;
  readonly onYieldAgent?: (errandId: string) => Promise<void> | void;
  readonly onCancelRemotePayment?: (
    intent: PaymentIntentRow,
    errandId: string,
  ) => Promise<{ readonly cancelled: boolean; readonly alreadySubmitted?: boolean; readonly reason?: string }>;
  readonly onCleanPaymentDom?: (errandId: string) => Promise<void> | void;
  readonly onCloseErrandTabs?: (errandId: string) => Promise<void> | void;
  readonly onScrubErrandTabs?: (errandId: string) => Promise<{
    readonly scrubbedCount: number;
    readonly unreadableFrame: boolean;
    readonly permanentlyTainted: boolean;
  }>;
  readonly onResetErrandRefs?: (errandId: string) => Promise<void> | void;
  readonly onWakeErrandAgent?: (
    errand: BrowserErrandRow,
    reason: string,
    payload?: Record<string, unknown>,
  ) => Promise<void> | void;
  readonly onWakeWaitingErrands?: (errandIds: readonly string[]) => Promise<void> | void;
  readonly onSpawnPrincipalErrand?: (sourceErrand: BrowserErrandRow, startUrl: string) => Promise<BrowserErrandRow>;
}

let errandControlHooks: ErrandControlHooks = {};
const errandControlLocks = new Map<string, Promise<void>>();
const orphanedOpenErrandPages = new Map<string, Set<Page>>();

/** Serializes errand control transitions and side-effecting teardown hooks per errand. */
async function withErrandControlLock<T>(errandId: string, fn: () => Promise<T>): Promise<T> {
  const prior = errandControlLocks.get(errandId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prior.then(() => next);
  errandControlLocks.set(errandId, chained);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    if (errandControlLocks.get(errandId) === chained) {
      errandControlLocks.delete(errandId);
    }
  }
}

export function configureErrandControlHooks(hooks: ErrandControlHooks): void {
  errandControlHooks = { ...errandControlHooks, ...hooks };
}

export function resetErrandControlHooks(): void {
  errandControlHooks = {};
  orphanedOpenErrandPages.clear();
}

/** Returns the canonical principal `/browser/<errandId>` link when web is available, or undefined (`web_unavailable`). */
export async function resolveErrandWebUrl(errandId: string): Promise<string | undefined> {
  const host = await resolveTakeoverWebHost();
  return host ? `https://${host}/browser/${encodeURIComponent(errandId)}` : undefined;
}

function summarizePaymentAmount(intent: PaymentIntentRow): string {
  /* eslint-disable no-catch-all/no-catch-all -- best-effort display formatting of stored JSON facts */
  try {
    const facts = JSON.parse(intent.facts_json) as Record<string, unknown>;
    const bounds = JSON.parse(intent.bounds_json) as Record<string, unknown>;
    const currency =
      (typeof facts.currency === 'string' && facts.currency) ||
      (typeof bounds.currency === 'string' && bounds.currency) ||
      '';
    const amount =
      (typeof facts.totalText === 'string' && facts.totalText) ||
      (typeof facts.amount === 'number' ? String(facts.amount) : '') ||
      (typeof bounds.maxMinor === 'number' ? (bounds.maxMinor / 100).toFixed(2) : '');
    return [currency, amount].filter(Boolean).join(' ') || intent.site;
  } catch {
    return intent.site;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function findActivePaymentIntents(errandId: string, statesSql: string): Promise<PaymentIntentRow[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  let jobIds: readonly string[] = [errandId];
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await new ErrandControlCoordinator(db).getErrand(errandId);
    if (errand) jobIds = await resolveErrandJobIds(db, errand);
  }
  const placeholders = jobIds.map(() => '?').join(', ');
  return db.all<PaymentIntentRow>(
    `SELECT * FROM gws_ea_browser_payment_intents WHERE job_id IN (${placeholders}) AND state IN (${statesSql}) ORDER BY created_at DESC`,
    ...jobIds,
  );
}

export async function getPendingPrePressPayment(
  errandId: string,
): Promise<{ readonly amountSummary: string; readonly count: number } | undefined> {
  const prePress = await findActivePaymentIntents(errandId, ERRAND_PRE_PRESS_PAYMENT_STATES_SQL);
  const first = prePress[0];
  if (!first) return undefined;
  return {
    amountSummary: summarizePaymentAmount(first),
    count: prePress.length,
  };
}

function rememberOpenErrandPages(errandId: string, pages: readonly Page[]): void {
  let bucket = orphanedOpenErrandPages.get(errandId);
  for (const page of pages) {
    if (page.isClosed()) {
      bucket?.delete(page);
      continue;
    }
    if (!bucket) {
      bucket = new Set<Page>();
      orphanedOpenErrandPages.set(errandId, bucket);
    }
    bucket.add(page);
  }
  if (bucket && bucket.size === 0) {
    orphanedOpenErrandPages.delete(errandId);
  }
}

function pruneClosedOrphanedPages(errandId: string): Page[] {
  const bucket = orphanedOpenErrandPages.get(errandId);
  if (!bucket) return [];
  const open: Page[] = [];
  for (const page of bucket) {
    if (page.isClosed()) bucket.delete(page);
    else open.push(page);
  }
  if (bucket.size === 0) orphanedOpenErrandPages.delete(errandId);
  return open;
}

function listLiveErrandPages(errandId: string, runtime?: BrowserExecutionContext['runtime']): Page[] {
  const activeRuntime = runtime ?? activeTakeoverQueue?.runtime;
  const multiTabRuntime = activeRuntime as
    { readonly existingPagesForErrand?: (id: string) => readonly Page[] } | undefined;
  const listed = multiTabRuntime?.existingPagesForErrand?.(errandId);
  const seen = new Set<Page>();
  const pages: Page[] = [];
  const pushOpen = (candidate: Page | undefined): void => {
    if (!candidate || seen.has(candidate) || candidate.isClosed()) return;
    seen.add(candidate);
    pages.push(candidate);
  };
  if (listed && listed.length > 0) {
    for (const candidate of listed) pushOpen(candidate);
  } else {
    pushOpen(activeRuntime?.existingPageForJob?.(errandId));
  }
  for (const candidate of pruneClosedOrphanedPages(errandId)) pushOpen(candidate);
  return pages;
}

function collectOpenErrandPages(
  errandId: string,
  priorPages: readonly Page[],
  runtime?: BrowserExecutionContext['runtime'],
): Page[] {
  const seen = new Set<Page>();
  const open: Page[] = [];
  for (const candidate of [...priorPages, ...listLiveErrandPages(errandId, runtime)]) {
    if (seen.has(candidate) || candidate.isClosed()) continue;
    seen.add(candidate);
    open.push(candidate);
  }
  return open;
}

async function closeAndVerifyErrandTabs(
  errandId: string,
  trackedPages: readonly Page[],
  runtime?: BrowserExecutionContext['runtime'],
): Promise<boolean> {
  const activeRuntime = runtime ?? activeTakeoverQueue?.runtime;
  /* eslint-disable no-catch-all/no-catch-all -- tab closure failure must fail closed so callers retain the control fence */
  try {
    if (activeRuntime?.closeJob) {
      await activeRuntime.closeJob(errandId);
    } else if (errandControlHooks.onCloseErrandTabs) {
      await errandControlHooks.onCloseErrandTabs(errandId);
    } else if (trackedPages.length === 0) {
      return false;
    }
    await Promise.all(trackedPages.map((page) => (page.isClosed() ? Promise.resolve() : closePageBounded(page))));
  } catch (error) {
    log.warn('Failed to close browser errand tabs after unreadable frame', {
      errandId,
      error: error instanceof Error ? error.message : String(error),
    });
    rememberOpenErrandPages(errandId, collectOpenErrandPages(errandId, trackedPages, runtime));
    return false;
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const stillOpen = collectOpenErrandPages(errandId, trackedPages, runtime);
  if (stillOpen.length > 0) {
    rememberOpenErrandPages(errandId, stillOpen);
    return false;
  }
  orphanedOpenErrandPages.delete(errandId);
  return true;
}

async function scrubLiveErrandTabs(
  errandId: string,
  runtime?: BrowserExecutionContext['runtime'],
): Promise<{
  readonly scrubbedCount: number;
  readonly unreadableFrame: boolean;
  readonly permanentlyTainted: boolean;
  readonly safe: boolean;
}> {
  if (errandControlHooks.onScrubErrandTabs) {
    const result = await errandControlHooks.onScrubErrandTabs(errandId);
    if (!result.unreadableFrame) return { ...result, safe: true };
    const livePages = listLiveErrandPages(errandId, runtime);
    const closed = await closeAndVerifyErrandTabs(errandId, livePages, runtime);
    return { ...result, safe: closed };
  }
  const pages = listLiveErrandPages(errandId, runtime);
  if (pages.length === 0) {
    return { scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false, safe: true };
  }
  let scrubbedCount = 0;
  let unreadableFrame = false;
  let permanentlyTainted = false;
  for (const page of pages) {
    if (page.isClosed()) continue;
    const result = await scrubTakeoverSecretInputs(page);
    scrubbedCount += result.scrubbedCount;
    if (result.unreadableFrame) unreadableFrame = true;
    if (result.permanentlyTainted) permanentlyTainted = true;
  }
  if (unreadableFrame) {
    const closed = await closeAndVerifyErrandTabs(errandId, pages, runtime);
    return { scrubbedCount, unreadableFrame, permanentlyTainted, safe: closed };
  }
  return { scrubbedCount, unreadableFrame, permanentlyTainted, safe: true };
}

/**
 * Transitions an errand into `principal_claiming`, yields agent work, drains input, clears Watch overlays,
 * and either prompts for pre-press Link cancellation or immediately confirms single-writer `principal` control.
 */
export async function beginErrandTakeoverClaim(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly now?: Date;
}): Promise<BeginErrandClaimResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const existing = await coordinator.getErrand(input.errandId);
    let claimedErrand: BrowserErrandRow;
    if (existing && existing.controller === 'principal_claiming' && existing.control_epoch === input.expectedEpoch) {
      claimedErrand = existing;
      if (existing.input_draining === 1) {
        await errandControlHooks.onYieldAgent?.(input.errandId);
        await errandControlHooks.onDrainInput?.(input.errandId);
        await errandControlHooks.onClearWatchOverlay?.(input.errandId);
        await coordinator.markInputDrained(input.errandId, input.now, claimedErrand.control_epoch);
      }
    } else {
      const claimed = await coordinator.requestTakeControl(input.errandId, input.expectedEpoch, input.now);
      if (!claimed.ok) {
        const current = await coordinator.getErrand(input.errandId);
        return {
          status: 'rejected',
          reason: claimed.reason,
          ...(claimed.leaseHolderErrandId ? { leaseHolderErrandId: claimed.leaseHolderErrandId } : {}),
          ...(current ? { errand: current } : {}),
        };
      }
      claimedErrand = claimed.errand;
      errandControlHooks.onStateChange?.(claimedErrand);

      await errandControlHooks.onYieldAgent?.(input.errandId);
      await errandControlHooks.onDrainInput?.(input.errandId);
      await errandControlHooks.onClearWatchOverlay?.(input.errandId);
      await coordinator.markInputDrained(input.errandId, input.now, claimedErrand.control_epoch);
    }

    const afterDrain = await coordinator.getErrand(input.errandId);
    if (
      !afterDrain ||
      afterDrain.controller !== 'principal_claiming' ||
      afterDrain.control_epoch !== claimedErrand.control_epoch
    ) {
      return {
        status: 'rejected',
        reason: 'stale_epoch',
        ...(afterDrain ? { errand: afterDrain } : {}),
      };
    }

    const activeIntents = await findActivePaymentIntents(input.errandId, ERRAND_ALL_ACTIVE_PAYMENT_STATES_SQL);
    const prePressIntent = activeIntents.find((intent) => ERRAND_PRE_PRESS_PAYMENT_STATES.has(intent.state));
    if (prePressIntent) {
      return {
        status: 'confirm_cancel_payment',
        errand: afterDrain,
        payment: {
          intentId: prePressIntent.id,
          site: prePressIntent.site,
          state: prePressIntent.state,
          amountLabel: summarizePaymentAmount(prePressIntent),
        },
      };
    }

    const scoped3ds = activeIntents.length > 0;

    const scrub = await scrubLiveErrandTabs(input.errandId);
    if (!scrub.safe) {
      return {
        status: 'rejected',
        reason: 'unreadable_tab_open',
        errand: (await coordinator.getErrand(input.errandId)) ?? afterDrain,
      };
    }

    const confirmed = await coordinator.confirmPrincipalControl(input.errandId, claimedErrand.control_epoch, {
      scopedPostPress3ds: scoped3ds,
      now: input.now,
    });
    if (!confirmed.ok) {
      let latestErrand: BrowserErrandRow | undefined;
      if (confirmed.reason === 'profile_leased_by_other' || confirmed.reason === 'active_pre_press_payment') {
        const rolledBack = await coordinator.abortPrincipalClaim(
          input.errandId,
          claimedErrand.control_epoch,
          confirmed.reason,
          input.now,
        );
        if (rolledBack.ok) {
          errandControlHooks.onStateChange?.(rolledBack.errand);
          latestErrand = rolledBack.errand;
        }
      }
      latestErrand ??= await coordinator.getErrand(input.errandId);
      return {
        status: 'rejected',
        reason: confirmed.reason,
        ...(confirmed.leaseHolderErrandId ? { leaseHolderErrandId: confirmed.leaseHolderErrandId } : {}),
        ...(latestErrand ? { errand: latestErrand } : {}),
      };
    }
    errandControlHooks.onStateChange?.(confirmed.errand);
    return { status: 'claimed', errand: confirmed.errand, scoped3ds };
  });
}

/**
 * Confirms "Cancel Link payment & take control": reconciles remote Link cancellation + orphan lookup,
 * cleans payment DOM fields, withdraws chat approval cards, and atomically confirms `principal` control.
 */
export async function confirmErrandClaimWithPaymentCancel(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly now?: Date;
}): Promise<ConfirmPaymentCancelClaimResult> {
  return withErrandControlLock(input.errandId, async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const errand = await coordinator.getErrand(input.errandId);
    if (!errand) return { status: 'failed', reason: 'not_found' };
    if (errand.controller !== 'principal_claiming' || errand.control_epoch !== input.expectedEpoch) {
      return { status: 'failed', reason: 'stale_epoch', errand };
    }
    if (errand.input_draining === 1) {
      return { status: 'failed', reason: 'input_draining', errand };
    }

    const prePressIntents = await findActivePaymentIntents(input.errandId, ERRAND_PRE_PRESS_PAYMENT_STATES_SQL);
    let escalatedToScoped3ds = false;
    const nowIso = (input.now ?? new Date()).toISOString();

    for (const intent of prePressIntents) {
      const claimGuard = await db.transaction(async () => {
        const freshErrand = await coordinator.getErrand(input.errandId);
        if (
          !freshErrand ||
          freshErrand.controller !== 'principal_claiming' ||
          freshErrand.control_epoch !== input.expectedEpoch
        ) {
          return { failureReason: 'stale_epoch' as const, errand: freshErrand };
        }
        if (freshErrand.input_draining === 1) {
          return { failureReason: 'input_draining' as const, errand: freshErrand };
        }
        await db.run(
          `UPDATE gws_ea_browser_payment_intents
           SET state = 'revoking', cancel_requested = 1, abort_reason = COALESCE(abort_reason, 'principal_takeover'), updated_at = ?
           WHERE id = ? AND state IN (${ERRAND_PRE_PRESS_PAYMENT_STATES_SQL})`,
          nowIso,
          intent.id,
        );
        const currentIntent = await db.get<PaymentIntentRow>(
          'SELECT * FROM gws_ea_browser_payment_intents WHERE id = ?',
          intent.id,
        );
        return { failureReason: null, intent: currentIntent };
      });
      if (claimGuard.failureReason !== null) {
        return {
          status: 'failed',
          reason: claimGuard.failureReason,
          errand: claimGuard.errand ?? errand,
        };
      }
      const currentIntent = claimGuard.intent;
      if (!currentIntent) {
        return {
          status: 'failed',
          reason: 'remote_payment_cancel_failed',
          errand: (await coordinator.getErrand(input.errandId)) ?? errand,
        };
      }
      if (currentIntent.state === 'aborted') {
        if (currentIntent.status_card_approval_id) {
          const detached = await detachApproval(currentIntent.status_card_approval_id).catch(() => undefined);
          if (detached) {
            await finishApprovalWithdrawal(
              detached,
              'Cancelled because the principal took control of the browser.',
              'withdrawn',
            ).catch(() => undefined);
          }
        }
        continue;
      }
      if (
        currentIntent.state === 'committing' ||
        currentIntent.state === 'committed' ||
        currentIntent.state === 'unconfirmed'
      ) {
        escalatedToScoped3ds = true;
        continue;
      }
      if (currentIntent.state !== 'revoking') {
        return {
          status: 'failed',
          reason: 'remote_payment_cancel_failed',
          errand: (await coordinator.getErrand(input.errandId)) ?? errand,
        };
      }

      if (errandControlHooks.onCancelRemotePayment) {
        const remote = await errandControlHooks.onCancelRemotePayment(currentIntent, input.errandId);
        if (remote.alreadySubmitted) {
          await db.run(
            "UPDATE gws_ea_browser_payment_intents SET state = 'unconfirmed', updated_at = ? WHERE id = ? AND state = 'revoking'",
            nowIso,
            currentIntent.id,
          );
          escalatedToScoped3ds = true;
          continue;
        }
        if (remote.cancelled !== true) {
          return {
            status: 'failed',
            reason: remote.reason ?? 'remote_payment_cancel_failed',
            errand: (await coordinator.getErrand(input.errandId)) ?? errand,
          };
        }
        const aborted = await db.run(
          "UPDATE gws_ea_browser_payment_intents SET state = 'aborted', updated_at = ? WHERE id = ? AND state = 'revoking'",
          nowIso,
          currentIntent.id,
        );
        if (aborted.changes === 0) {
          const after = await db.get<PaymentIntentRow>(
            'SELECT * FROM gws_ea_browser_payment_intents WHERE id = ?',
            currentIntent.id,
          );
          if (after && (after.state === 'committing' || after.state === 'committed' || after.state === 'unconfirmed')) {
            escalatedToScoped3ds = true;
            continue;
          }
          if (!after || after.state !== 'aborted') {
            return {
              status: 'failed',
              reason: 'remote_payment_cancel_failed',
              errand: (await coordinator.getErrand(input.errandId)) ?? errand,
            };
          }
        }
      } else {
        const revoked = await revokeIntentInProvider(db, currentIntent, {
          queue: activeTakeoverQueue,
          skipStatusCardUpdate: true,
        });
        if (!revoked) {
          return {
            status: 'failed',
            reason: 'remote_payment_cancel_failed',
            errand: (await coordinator.getErrand(input.errandId)) ?? errand,
          };
        }
      }

      if (currentIntent.status_card_approval_id) {
        const detached = await detachApproval(currentIntent.status_card_approval_id).catch(() => undefined);
        if (detached) {
          await finishApprovalWithdrawal(
            detached,
            'Cancelled because the principal took control of the browser.',
            'withdrawn',
          ).catch(() => undefined);
        }
      }
    }

    const beforeScrub = await coordinator.getErrand(input.errandId);
    if (
      !beforeScrub ||
      beforeScrub.controller !== 'principal_claiming' ||
      beforeScrub.control_epoch !== input.expectedEpoch
    ) {
      return { status: 'failed', reason: 'stale_epoch', errand: beforeScrub ?? errand };
    }
    if (beforeScrub.input_draining === 1) {
      return { status: 'failed', reason: 'input_draining', errand: beforeScrub };
    }

    await errandControlHooks.onCleanPaymentDom?.(input.errandId);
    const scrub = await scrubLiveErrandTabs(input.errandId);
    if (!scrub.safe) {
      return {
        status: 'failed',
        reason: 'unreadable_tab_open',
        errand: (await coordinator.getErrand(input.errandId)) ?? beforeScrub,
      };
    }

    const postPressIntents = await findActivePaymentIntents(input.errandId, "'committing','unconfirmed'");
    const scopedPostPress3ds = escalatedToScoped3ds || postPressIntents.length > 0;

    const confirmed = await coordinator.confirmPrincipalControl(input.errandId, input.expectedEpoch, {
      scopedPostPress3ds,
      now: input.now,
    });
    if (!confirmed.ok) {
      let latestErrand: BrowserErrandRow | undefined;
      if (confirmed.reason === 'profile_leased_by_other' || confirmed.reason === 'active_pre_press_payment') {
        const rolledBack = await coordinator.abortPrincipalClaim(
          input.errandId,
          input.expectedEpoch,
          confirmed.reason,
          input.now,
        );
        if (rolledBack.ok) {
          errandControlHooks.onStateChange?.(rolledBack.errand);
          latestErrand = rolledBack.errand;
        }
      }
      return {
        status: 'failed',
        reason: confirmed.reason,
        errand: latestErrand ?? (await coordinator.getErrand(input.errandId)) ?? errand,
        ...(confirmed.leaseHolderErrandId ? { leaseHolderErrandId: confirmed.leaseHolderErrandId } : {}),
      };
    }
    let latest = confirmed.errand;
    if (scopedPostPress3ds) {
      const interacted = await coordinator.recordPrincipalInteraction(input.errandId, confirmed.errand.control_epoch, {
        possibleSubmission: true,
        now: input.now,
      });
      if (interacted.ok) latest = interacted.errand;
    }
    errandControlHooks.onStateChange?.(latest);
    return { status: 'claimed', errand: latest, scoped3ds: scopedPostPress3ds };
  });
}

/** Aborts `principal_claiming` ("Keep Link payment") cleanly back to the prior controller. */
export async function abortErrandTakeoverClaim(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly reason?: string;
  readonly now?: Date;
}): Promise<TransitionResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const result = await coordinator.abortPrincipalClaim(
      input.errandId,
      input.expectedEpoch,
      input.reason ?? 'principal_kept_payment',
      input.now,
    );
    if (result.ok) {
      errandControlHooks.onStateChange?.(result.errand);
    }
    return result;
  });
}

/** Promotes another principal device into active control by rotating `control_epoch` and evicting the prior socket. */
export async function claimErrandControlOnDevice(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly now?: Date;
}): Promise<TransitionResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const current = await coordinator.getErrand(input.errandId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
    if (current.controller !== 'principal') return { ok: false, reason: 'invalid_state' };
    await errandControlHooks.onDrainInput?.(input.errandId);
    const rotated = await coordinator.rotatePrincipalDeviceEpoch(input.errandId, input.expectedEpoch, input.now);
    if (rotated.ok) {
      await errandControlHooks.onControlEvict?.(input.errandId, rotated.errand.control_epoch);
      errandControlHooks.onStateChange?.(rotated.errand);
    }
    return rotated;
  });
}

/** Transitions active `principal` control to `principal_frozen` on WS disconnect without waking the agent. */
export async function freezeErrandOnDisconnect(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly now?: Date;
}): Promise<TransitionResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const current = await coordinator.getErrand(input.errandId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
    if (current.controller !== 'principal') return { ok: false, reason: 'invalid_state' };
    await errandControlHooks.onDrainInput?.(input.errandId);
    const frozen = await coordinator.freezeOnDisconnect(input.errandId, input.expectedEpoch, input.now);
    if (frozen.ok) {
      errandControlHooks.onStateChange?.(frozen.errand);
    }
    return frozen;
  });
}

/** Explicitly resumes control from `principal_frozen` or `principal_paused` on principal tap. */
export async function resumeErrandControl(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly now?: Date;
}): Promise<TransitionResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const current = await coordinator.getErrand(input.errandId);
    if (!current) return { ok: false, reason: 'not_found' };
    const result =
      current.controller === 'principal_paused'
        ? await coordinator.resumeFromPause(input.errandId, input.expectedEpoch, input.now)
        : await coordinator.resumeFromFreeze(input.errandId, input.expectedEpoch, input.now);
    if (result.ok) {
      errandControlHooks.onStateChange?.(result.errand);
    }
    return result;
  });
}

async function finishTerminalErrandTeardown(
  coordinator: ErrandControlCoordinator,
  errandId: string,
  options: {
    readonly scrubAndReset: boolean;
    readonly isolateWakeError?: boolean;
    readonly now?: Date;
    readonly attemptedWaiterIds?: Set<string>;
  },
): Promise<Extract<HandbackResult, { readonly ok: true }>> {
  if (options.scrubAndReset) {
    await errandControlHooks.onDrainInput?.(errandId);
    const scrub = await scrubLiveErrandTabs(errandId);
    if (!scrub.safe) {
      throw new Error('Unable to close unreadable browser tab during teardown');
    }
    await errandControlHooks.onResetErrandRefs?.(errandId);
  }
  const trackedPagesBeforeClose = listLiveErrandPages(errandId);
  try {
    await errandControlHooks.onCloseErrandTabs?.(errandId);
  } catch (error) {
    rememberOpenErrandPages(errandId, trackedPagesBeforeClose);
    throw error;
  }
  const remainingPages = collectOpenErrandPages(errandId, trackedPagesBeforeClose);
  if (remainingPages.length > 0) {
    const closed = await closeAndVerifyErrandTabs(errandId, remainingPages);
    if (!closed) {
      throw new Error('Unable to close remaining browser tabs during teardown');
    }
  }
  const completed = await coordinator.completeTerminalTeardown(errandId, options.now);
  if (!completed.ok) {
    throw new Error('Unable to finalize browser errand teardown');
  }
  errandControlHooks.onStateChange?.(completed.errand);
  if (completed.releasedWaitingErrandIds.length > 0 && errandControlHooks.onWakeWaitingErrands) {
    if (options.attemptedWaiterIds) {
      for (const id of completed.releasedWaitingErrandIds) options.attemptedWaiterIds.add(id);
    }
    if (options.isolateWakeError) {
      /* eslint-disable no-catch-all/no-catch-all -- isolate waiter wake failure during periodic sweeps; waiting_for_profile stays set for retry */
      try {
        await errandControlHooks.onWakeWaitingErrands(completed.releasedWaitingErrandIds);
        await coordinator.acknowledgeProfileWaitersWoken(completed.releasedWaitingErrandIds, options.now);
      } catch (error) {
        log.warn('Failed to wake waiting errands after terminal errand teardown', {
          errandId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    } else {
      await errandControlHooks.onWakeWaitingErrands(completed.releasedWaitingErrandIds);
      await coordinator.acknowledgeProfileWaitersWoken(completed.releasedWaitingErrandIds, options.now);
    }
  }
  return completed;
}

export type ErrandHandbackMode = 'continue' | 'finished' | 'keep_paused' | 'cancel';

/** Executes explicit principal handback: fences state/epoch first, drains input, scrubs secrets across tabs, persists unknown effects, and wakes waiters. */
export async function handbackErrand(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly mode: ErrandHandbackMode;
  readonly possibleSubmission?: boolean;
  readonly now?: Date;
}): Promise<HandbackErrandResult> {
  return withErrandControlLock(input.errandId, async () => {
    const coordinator = new ErrandControlCoordinator(getDb());

    if (input.mode === 'keep_paused') {
      const paused = await coordinator.pausePrincipalControl(input.errandId, input.expectedEpoch, input.now);
      if (paused.ok) {
        await errandControlHooks.onDrainInput?.(input.errandId);
        errandControlHooks.onStateChange?.(paused.errand);
      }
      return paused;
    }

    if (input.mode === 'finished') {
      const existing = await coordinator.getErrand(input.errandId);
      if (
        existing &&
        existing.controller === 'completed' &&
        existing.input_draining === 1 &&
        (existing.control_epoch === input.expectedEpoch || existing.control_epoch === input.expectedEpoch + 1)
      ) {
        return finishTerminalErrandTeardown(coordinator, input.errandId, { scrubAndReset: true, now: input.now });
      }
      const result = await coordinator.handbackFinished(input.errandId, input.expectedEpoch, input.now, {
        possibleSubmission: input.possibleSubmission,
        deferTeardown: true,
      });
      if (!result.ok) return result;
      return finishTerminalErrandTeardown(coordinator, input.errandId, { scrubAndReset: true, now: input.now });
    }

    if (input.mode === 'cancel') {
      const current = await coordinator.getErrand(input.errandId);
      if (!current) return { ok: false, reason: 'not_found' };
      if (
        current.controller === 'cancelled' &&
        current.input_draining === 1 &&
        (current.control_epoch === input.expectedEpoch || current.control_epoch === input.expectedEpoch + 1)
      ) {
        return finishTerminalErrandTeardown(coordinator, input.errandId, { scrubAndReset: true, now: input.now });
      }
      const cancelled = await coordinator.cancelErrand({
        errandId: input.errandId,
        callerAgentGroupId: current.source_agent_group_id,
        isPrincipal: true,
        expectedEpoch: input.expectedEpoch,
        allowedControllers: PRINCIPAL_HOLD_CONTROLLERS,
        possibleSubmission: input.possibleSubmission,
        deferTeardown: true,
        now: input.now,
      });
      if (!cancelled.ok) {
        return {
          ok: false,
          reason:
            cancelled.code === 'not_found'
              ? 'not_found'
              : cancelled.code === 'stale_epoch'
                ? 'stale_epoch'
                : 'invalid_state',
        };
      }
      return finishTerminalErrandTeardown(coordinator, input.errandId, { scrubAndReset: true, now: input.now });
    }

    const current = await coordinator.getErrand(input.errandId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
    if (current.controller !== 'principal') return { ok: false, reason: 'invalid_state' };

    await errandControlHooks.onDrainInput?.(input.errandId);
    const afterDrain = await coordinator.getErrand(input.errandId);
    if (!afterDrain) return { ok: false, reason: 'not_found' };
    if (afterDrain.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
    if (afterDrain.controller !== 'principal') return { ok: false, reason: 'invalid_state' };

    const scrub = await scrubLiveErrandTabs(input.errandId);
    if (!scrub.safe) return { ok: false, reason: 'unreadable_tab_open' };

    const afterScrub = await coordinator.getErrand(input.errandId);
    if (!afterScrub) return { ok: false, reason: 'not_found' };
    if (afterScrub.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
    if (afterScrub.controller !== 'principal') return { ok: false, reason: 'invalid_state' };

    await errandControlHooks.onResetErrandRefs?.(input.errandId);

    const result = await coordinator.handbackContinue(input.errandId, input.expectedEpoch, input.now, {
      possibleSubmission: input.possibleSubmission,
      clearPrincipalTouchUnknown: input.possibleSubmission !== true,
    });
    if (result.ok) {
      errandControlHooks.onStateChange?.(result.errand);
      if (result.releasedWaitingErrandIds.length > 0 && errandControlHooks.onWakeWaitingErrands) {
        /* eslint-disable no-catch-all/no-catch-all -- isolate profile-waiter wake failures so principal_handback_reconcile still runs and sweep retries failed waiters */
        try {
          await errandControlHooks.onWakeWaitingErrands(result.releasedWaitingErrandIds);
          await coordinator.acknowledgeProfileWaitersWoken(result.releasedWaitingErrandIds, input.now);
        } catch (error) {
          log.warn('Failed to wake waiting errands after continue handback', {
            errandId: input.errandId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        /* eslint-enable no-catch-all/no-catch-all */
      }
      await errandControlHooks.onWakeErrandAgent?.(result.errand, 'principal_handback_reconcile', {
        effect_state: result.errand.effect_state,
      });
    }
    return result;
  });
}

/** Opens a synchronized decision card (web + optional chat card with `web_unavailable` fallback). */
export async function openErrandDecision(input: {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly kind: BrowserDecisionKind;
  readonly prompt: Record<string, unknown>;
  readonly binding?: Record<string, unknown> | null;
  readonly approvalId?: string | null;
  readonly expiresAt?: string | null;
  readonly now?: Date;
}): Promise<
  | {
      readonly ok: true;
      readonly errand: BrowserErrandRow;
      readonly decision: BrowserDecisionRow;
      readonly webUrl?: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const coordinator = new ErrandControlCoordinator(getDb());
  const opened = await coordinator.openDecision({
    errandId: input.errandId,
    expectedEpoch: input.expectedEpoch,
    kind: input.kind,
    prompt: input.prompt,
    binding: input.binding,
    approvalId: input.approvalId,
    expiresAt: input.expiresAt,
    now: input.now,
  });
  if (!opened.ok) return opened;
  const webUrl = await resolveErrandWebUrl(input.errandId);
  errandControlHooks.onDecisionChange?.(input.errandId, opened.decision);
  errandControlHooks.onStateChange?.(opened.errand);
  return { ok: true, errand: opened.errand, decision: opened.decision, ...(webUrl ? { webUrl } : {}) };
}

async function notifyExpiredDecisionSideEffects(
  coordinator: ErrandControlCoordinator,
  errand: BrowserErrandRow,
  decision: BrowserDecisionRow,
  now: Date,
  options?: { readonly wakeImmediately?: boolean },
): Promise<void> {
  if (decision.approval_id) {
    const detached = await detachApproval(decision.approval_id).catch(() => undefined);
    if (detached) {
      await finishApprovalWithdrawal(detached, 'Decision expired.', 'expired').catch(() => undefined);
    }
  }
  errandControlHooks.onDecisionChange?.(errand.id, null);
  errandControlHooks.onStateChange?.(errand);
  if (options?.wakeImmediately !== false && errand.controller === 'agent' && errandControlHooks.onWakeErrandAgent) {
    /* eslint-disable no-catch-all/no-catch-all -- wake failure leaves wake_delivered_at NULL for sweep retry */
    try {
      await errandControlHooks.onWakeErrandAgent(errand, 'decision_expired', {
        decision_id: decision.id,
        source: 'expiry',
      });
      await coordinator.markDecisionWakeDelivered(decision.id, now);
    } catch (error) {
      log.warn('Failed to deliver expired browser decision wake', {
        decisionId: decision.id,
        errandId: errand.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
}

/** Atomically answers an open decision, syncs the bound chat card + WS banner, and wakes the errand agent. */
export async function answerErrandDecision(input: {
  readonly errandId: string;
  readonly decisionId: string;
  readonly expectedEpoch: number;
  readonly answer: Record<string, unknown>;
  readonly source: 'web' | 'chat';
  readonly now?: Date;
}): Promise<
  | { readonly ok: true; readonly errand: BrowserErrandRow; readonly decision: BrowserDecisionRow }
  | { readonly ok: false; readonly reason: string }
> {
  const coordinator = new ErrandControlCoordinator(getDb());
  const answered = await coordinator.answerDecision({
    errandId: input.errandId,
    decisionId: input.decisionId,
    expectedEpoch: input.expectedEpoch,
    answer: input.answer,
    now: input.now,
  });
  if (!answered.ok) {
    if (answered.reason === 'decision_not_open') {
      const decision = await coordinator.getDecision(input.decisionId);
      const errand = await coordinator.getErrand(input.errandId);
      if (
        decision &&
        errand &&
        decision.errand_id === errand.id &&
        decision.status === 'expired' &&
        decision.wake_delivered_at === null
      ) {
        await notifyExpiredDecisionSideEffects(coordinator, errand, decision, input.now ?? new Date());
      }
    }
    return answered;
  }

  if (answered.decision.approval_id) {
    const detached = await detachApproval(answered.decision.approval_id).catch(() => undefined);
    if (detached) {
      const label =
        typeof input.answer.choice === 'string' && input.answer.choice.trim()
          ? `Decision recorded (${input.answer.choice.trim()}).`
          : 'Decision recorded.';
      await finishApprovalWithdrawal(detached, label, 'withdrawn').catch(() => undefined);
    }
  }

  errandControlHooks.onDecisionChange?.(input.errandId, null);
  errandControlHooks.onStateChange?.(answered.errand);
  if (errandControlHooks.onWakeErrandAgent) {
    await errandControlHooks.onWakeErrandAgent(answered.errand, 'decision_answered', {
      decision_id: answered.decision.id,
      source: input.source,
      answer: input.answer,
    });
    await coordinator.markDecisionWakeDelivered(answered.decision.id, input.now);
  }
  return answered;
}

const DECISION_WAKE_RECOVERY_PAGE_SIZE = 50;

/** Expires overdue open decisions and retries waking errand agents for answered/expired decisions whose wake was not delivered. */
export async function recoverPendingErrandDecisionWakes(now: Date = new Date()): Promise<readonly string[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_decisions')) || !(await db.hasTable('gws_ea_browser_errands'))) {
    return [];
  }
  const coordinator = new ErrandControlCoordinator(db);
  const newlyExpired = await coordinator.expireOpenDecisions(now);
  for (const entry of newlyExpired) {
    await notifyExpiredDecisionSideEffects(coordinator, entry.errand, entry.decision, now, { wakeImmediately: false });
  }

  const delivered: string[] = [];
  let cursor: DecisionWakeCursor | undefined;
  for (;;) {
    const pending = await coordinator.listUndeliveredDecisionWakes(DECISION_WAKE_RECOVERY_PAGE_SIZE, cursor);
    if (pending.length === 0) break;
    for (const decision of pending) {
      /* eslint-disable no-catch-all/no-catch-all -- isolate per-decision wake failures so remaining wakes still deliver */
      try {
        const errand = await coordinator.getErrand(decision.errand_id);
        if (!errand || errand.controller === 'completed' || errand.controller === 'cancelled') {
          await coordinator.markDecisionWakeDelivered(decision.id, now);
          continue;
        }
        if (errand.controller !== 'agent' || !errandControlHooks.onWakeErrandAgent) continue;
        if (decision.status === 'expired') {
          await errandControlHooks.onWakeErrandAgent(errand, 'decision_expired', {
            decision_id: decision.id,
            source: 'expiry',
          });
        } else {
          let parsedAnswer: Record<string, unknown> = {};
          if (decision.answer_json) {
            try {
              const raw: unknown = JSON.parse(decision.answer_json);
              if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                parsedAnswer = raw as Record<string, unknown>;
              }
            } catch {
              parsedAnswer = {};
            }
          }
          await errandControlHooks.onWakeErrandAgent(errand, 'decision_answered', {
            decision_id: decision.id,
            source: 'recovery',
            answer: parsedAnswer,
          });
        }
        await coordinator.markDecisionWakeDelivered(decision.id, now);
        delivered.push(decision.id);
      } catch (error) {
        log.warn('Failed to deliver browser decision wake', {
          decisionId: decision.id,
          errandId: decision.errand_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }
    if (pending.length < DECISION_WAKE_RECOVERY_PAGE_SIZE) break;
    const last = pending.at(-1);
    if (!last) break;
    cursor = { decidedAt: last.decided_at, id: last.id };
  }
  return delivered;
}

/** Spawns a separate Principal-context errand starting at the current sanitized URL without cross-Chrome migration. */
export async function spawnPrincipalErrandFromCurrent(input: {
  readonly sourceErrandId: string;
  readonly currentUrl: string;
  readonly now?: Date;
}): Promise<
  { readonly ok: true; readonly errand: BrowserErrandRow } | { readonly ok: false; readonly reason: string }
> {
  const coordinator = new ErrandControlCoordinator(getDb());
  const source = await coordinator.getErrand(input.sourceErrandId);
  if (!source) return { ok: false, reason: 'not_found' };
  const safeUrl = URL.canParse(input.currentUrl) ? new URL(input.currentUrl).href : (source.current_url ?? '');
  if (!safeUrl || (!safeUrl.startsWith('http://') && !safeUrl.startsWith('https://'))) {
    return { ok: false, reason: 'invalid_url' };
  }
  if (errandControlHooks.onSpawnPrincipalErrand) {
    const spawned = await errandControlHooks.onSpawnPrincipalErrand(source, safeUrl);
    return { ok: true, errand: spawned };
  }
  const created = await coordinator.createErrand({
    threadId: `principal-${source.id}-${Date.now()}`,
    sourceAgentGroupId: source.source_agent_group_id,
    isMainDelegator: true,
    matterId: source.matter_id,
    title: `${source.title} (Principal)`,
    goal: `Continue in Principal browser at ${safeUrl}`,
    identityContext: 'principal',
    mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'accept_terms'] },
    now: input.now,
  });
  if (!created.ok) return { ok: false, reason: created.code };
  await coordinator.updateErrandLocation(created.errand.id, { currentUrl: safeUrl, now: input.now });
  const fresh = (await coordinator.getErrand(created.errand.id)) ?? created.errand;
  return { ok: true, errand: fresh };
}

/** Startup recovery: transitions any pre-restart principal-controlled errands to `principal_interrupted` without waking agent. */
export async function recoverBrowserErrandsOnStartup(now: Date = new Date()): Promise<readonly string[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_errands'))) return [];
  const coordinator = new ErrandControlCoordinator(db);
  return coordinator.markInterruptedOnCrash(now);
}

const EXPIRED_HOLD_CONTROLLERS: ReadonlySet<BrowserErrandController> = new Set<BrowserErrandController>([
  'principal_frozen',
  'principal_paused',
]);
const PENDING_TEARDOWN_SWEEP_PAGE_SIZE = 50;
const PROFILE_WAITER_RECOVERY_PAGE_SIZE = 50;

/** Periodic sweep: retries pending terminal teardowns, expires principal_frozen / principal_paused holds past their 2-hour TTL, and retries unblocked profile waiter wakes. */
export async function sweepBrowserErrandHolds(now: Date = new Date()): Promise<readonly string[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_errands'))) return [];
  const coordinator = new ErrandControlCoordinator(db);
  const attemptedWaiterIds = new Set<string>();

  let teardownCursor: ErrandSweepCursor | undefined;
  for (;;) {
    const pendingTeardowns = await coordinator.listPendingTerminalTeardowns(
      PENDING_TEARDOWN_SWEEP_PAGE_SIZE,
      teardownCursor,
    );
    if (pendingTeardowns.length === 0) break;
    for (const pending of pendingTeardowns) {
      /* eslint-disable no-catch-all/no-catch-all -- isolate per-errand teardown retries so remaining errands still complete */
      try {
        await withErrandControlLock(pending.id, async () => {
          const fresh = await coordinator.getErrand(pending.id);
          if (!fresh || fresh.input_draining !== 1) return;
          await finishTerminalErrandTeardown(coordinator, pending.id, {
            scrubAndReset: true,
            isolateWakeError: true,
            now,
            attemptedWaiterIds,
          });
        });
      } catch (error) {
        log.warn('Failed to retry pending browser errand teardown', {
          errandId: pending.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }
    if (pendingTeardowns.length < PENDING_TEARDOWN_SWEEP_PAGE_SIZE) break;
    const last = pendingTeardowns.at(-1);
    if (!last) break;
    teardownCursor = { updatedAt: last.updated_at, id: last.id };
  }

  const expired = await coordinator.listExpiredPrincipalHolds(now);
  const closed: string[] = [];
  for (const errand of expired) {
    await withErrandControlLock(errand.id, async () => {
      const cancelled = await coordinator.cancelErrand({
        errandId: errand.id,
        callerAgentGroupId: errand.source_agent_group_id,
        isPrincipal: true,
        allowedControllers: EXPIRED_HOLD_CONTROLLERS,
        requireExpiredHold: true,
        deferTeardown: true,
        now,
      });
      if (!cancelled.ok) return;
      closed.push(errand.id);
      errandControlHooks.onStateChange?.(cancelled.errand);
      /* eslint-disable no-catch-all/no-catch-all -- isolate per-errand teardown failures so remaining expired holds still complete and failed ones stay retryable */
      try {
        await finishTerminalErrandTeardown(coordinator, errand.id, {
          scrubAndReset: false,
          isolateWakeError: true,
          now,
          attemptedWaiterIds,
        });
      } catch (error) {
        log.warn('Failed to close tabs for expired browser errand hold', {
          errandId: errand.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    });
  }

  if (errandControlHooks.onWakeWaitingErrands) {
    let waiterCursor: ErrandSweepCursor | undefined;
    for (;;) {
      const unblockedWaiters = await coordinator.listUnblockedProfileWaiters(
        PROFILE_WAITER_RECOVERY_PAGE_SIZE,
        waiterCursor,
      );
      if (unblockedWaiters.length === 0) break;
      for (const waiter of unblockedWaiters) {
        if (attemptedWaiterIds.has(waiter.id)) continue;
        attemptedWaiterIds.add(waiter.id);
        /* eslint-disable no-catch-all/no-catch-all -- isolate per-waiter wake failures so remaining waiters still wake and failed ones stay retryable */
        try {
          await errandControlHooks.onWakeWaitingErrands([waiter.id]);
          await coordinator.acknowledgeProfileWaitersWoken([waiter.id], now);
        } catch (error) {
          log.warn('Failed to retry waking profile-waiting browser errand', {
            errandId: waiter.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        /* eslint-enable no-catch-all/no-catch-all */
      }
      if (unblockedWaiters.length < PROFILE_WAITER_RECOVERY_PAGE_SIZE) break;
      const last = unblockedWaiters.at(-1);
      if (!last) break;
      waiterCursor = { updatedAt: last.updated_at, id: last.id };
    }
  }

  return closed;
}
