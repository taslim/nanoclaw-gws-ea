import type { Page } from 'playwright-core';

import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/lifecycle.js';
import { registerApprovalResolvedHandler } from '../approvals/primitive.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import type { BrowserExecutionContext } from './actions.js';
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
import { scrubTakeoverSecretInputs } from './page-privacy.js';
import {
  REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES_SQL,
  REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATE_SET,
  type PaymentIntentRow,
} from './payment-intent-store.js';
import { revokeIntentInProvider } from './payment-orchestrator.js';
import type { BrowserQueue } from './queue.js';
import { closePageBounded } from './windows.js';

export type TakeoverWebHostResolver = () => Promise<string | undefined>;

let webHostResolver: TakeoverWebHostResolver | undefined;
let activeTakeoverQueue: BrowserQueue | undefined;

export function configureTakeoverWebHost(resolver: TakeoverWebHostResolver | undefined): void {
  webHostResolver = resolver;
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

const ERRAND_PRE_PRESS_PAYMENT_STATES = REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATE_SET;
const ERRAND_PRE_PRESS_PAYMENT_STATES_SQL = REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES_SQL;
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
  const listed = activeRuntime?.existingPagesForErrand?.(errandId);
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
    unreadableFrame = unreadableFrame || result.unreadableFrame;
    permanentlyTainted = permanentlyTainted || result.permanentlyTainted;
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

    // Wait briefly for any in-flight alignment judge check to finish draining after epoch rotation.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const latest = await coordinator.getErrand(input.errandId);
      if (!latest || latest.judge_in_flight === 0 || latest.control_epoch !== claimedErrand.control_epoch) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 50).unref());
    }

    const confirmed = await coordinator.confirmPrincipalControl(input.errandId, claimedErrand.control_epoch, {
      scopedPostPress3ds: scoped3ds,
      now: input.now,
    });
    if (!confirmed.ok) {
      let latestErrand: BrowserErrandRow | undefined;
      if (
        confirmed.reason === 'profile_leased_by_other' ||
        confirmed.reason === 'active_pre_press_payment' ||
        confirmed.reason === 'judge_in_flight'
      ) {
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
      if (
        confirmed.reason === 'profile_leased_by_other' ||
        confirmed.reason === 'active_pre_press_payment' ||
        confirmed.reason === 'judge_in_flight'
      ) {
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

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'expired') return;
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_decisions')) || !(await db.hasTable('gws_ea_browser_errands'))) {
    return;
  }
  const coordinator = new ErrandControlCoordinator(db);
  const expired = await coordinator.expireDecisionByApprovalId(event.approval.approval_id);
  if (!expired) return;
  await notifyExpiredDecisionSideEffects(coordinator, expired.errand, expired.decision, new Date());
});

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
