import { randomBytes, randomUUID } from 'node:crypto';

import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { PendingApproval } from '../../types.js';
import {
  SiteLeaseStore,
  enrollSiteWaiterAndEvictIdle,
  isSiteHeldByOther,
  isTakeoverSettlingForJob,
  parseTakeoverLeasedSites,
  upsertActiveSiteLease,
} from './leases.js';
import { recordBrowserTraceBarrier } from './recording.js';

const TABLE = 'gws_ea_browser_challenge_stops';

/** Maximum counted completed takeovers allowed per browser job. */
export const MAX_TAKEOVERS_PER_JOB = 3;
/** Default active takeover TTL (10 minutes). */
export const TAKEOVER_TTL_MS = 10 * 60 * 1000;
/** Post-handback and post-expiry tab grace while the browser container cold-boots (120 seconds). */
export const TAKEOVER_GRACE_MS = 120 * 1000;
/** Approval action name stored in `pending_approvals.action` for takeover cards. */
export const TAKEOVER_APPROVAL_ACTION = 'browser_takeover';

export const CHALLENGE_STOP_STATUSES = [
  'open',
  'unavailable',
  'superseded',
  'active',
  'handed_back',
  'expired',
  'cancelled',
  'withdrawn',
  'disconnected',
] as const;

export type ChallengeStopStatus = (typeof CHALLENGE_STOP_STATUSES)[number];

export const ACTIVE_TAKEOVER_TERMINAL_STATUSES = [
  'handed_back',
  'expired',
  'cancelled',
  'withdrawn',
  'disconnected',
] as const;

export type ActiveTakeoverTerminalStatus = (typeof ACTIVE_TAKEOVER_TERMINAL_STATUSES)[number];

const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_TAKEOVER_TERMINAL_STATUSES);

export function isTerminalTakeoverStatus(status: ChallengeStopStatus): status is ActiveTakeoverTerminalStatus {
  return TERMINAL_STATUS_SET.has(status);
}

export type SuppressedTakeoverStatus = 'handed_back' | 'expired' | 'cancelled';

export type TakeoverStopKind = 'challenge' | 'blocked_action';

export interface ChallengeStop {
  readonly id: string;
  readonly job_id: string;
  readonly site: string;
  readonly url: string;
  readonly fallback_url: string;
  readonly document_loader: string | null;
  readonly stop_kind: TakeoverStopKind;
  readonly status: ChallengeStopStatus;
  readonly takeover_id: string | null;
  readonly approval_id: string | null;
  readonly leased_sites_json: string;
  readonly created_at: string;
  readonly activated_at: string | null;
  readonly expires_at: string | null;
  readonly ended_at: string | null;
  readonly grace_until: string | null;
  readonly outcome_delivered_at: string | null;
  readonly suppression_cleared_at: string | null;
}

export interface RecordChallengeStopInput {
  readonly jobId: string;
  readonly site: string;
  readonly url: string;
  readonly fallbackUrl: string;
  readonly documentLoader: string | null;
  readonly stopKind?: TakeoverStopKind;
}

export interface ClaimTakeoverInput {
  readonly stopId: string;
  readonly jobId: string;
  readonly ttlMs?: number;
  readonly now?: Date;
}

export type ClaimTakeoverResult =
  | { readonly ok: true; readonly stop: ChallengeStop }
  | { readonly ok: false; readonly reason: 'unknown_stop' }
  | { readonly ok: false; readonly reason: 'already_active'; readonly stop: ChallengeStop }
  | { readonly ok: false; readonly reason: 'stop_used'; readonly stop: ChallengeStop }
  | { readonly ok: false; readonly reason: 'takeover_active'; readonly activeStop: ChallengeStop }
  | { readonly ok: false; readonly reason: 'takeover_settling' }
  | { readonly ok: false; readonly reason: 'takeover_limit'; readonly count: number }
  | {
      readonly ok: false;
      readonly reason: 'site_busy';
      readonly site: string;
      readonly waitingJobs: readonly string[];
    };

export interface SettleTakeoverInput {
  readonly stopId: string;
  readonly targetStatus: ActiveTakeoverTerminalStatus;
  /** Leave a still-pending approval row intact while card delivery is in flight. */
  readonly deferApprovalDetach?: boolean;
  /** Release non-purchase leased sites in the same transaction (defaults to true). */
  readonly releaseLeases?: boolean;
  readonly now?: Date;
}

export type SettleTakeoverResult =
  | {
      readonly transitioned: true;
      readonly stop: ChallengeStop;
      readonly requestedStatus: ActiveTakeoverTerminalStatus;
      readonly outcome: ActiveTakeoverTerminalStatus;
      readonly yieldedToCancelled: boolean;
      readonly detachedApproval: PendingApproval | null;
      readonly waitingJobs: readonly string[];
    }
  | {
      readonly transitioned: false;
      readonly stop: ChallengeStop | undefined;
      readonly detachedApproval: null;
      readonly waitingJobs: readonly string[];
    };

export interface CancelJobTakeoversResult {
  readonly settled: SettleTakeoverResult | undefined;
  readonly supersededCount: number;
}

export { parseTakeoverLeasedSites as parseLeasedSites };

type TransitionCommand =
  | {
      readonly from: 'open';
      readonly to: 'unavailable' | 'superseded';
      readonly endedAt: string;
    }
  | {
      readonly from: 'open';
      readonly to: 'active';
      readonly takeoverId: string;
      readonly leasedSitesJson: string;
      readonly activatedAt: string;
      readonly expiresAt: string;
    }
  | {
      readonly from: 'active';
      readonly to: ActiveTakeoverTerminalStatus;
      readonly endedAt: string;
      readonly graceUntil: string | null;
      readonly approvalId: string | null;
    };

async function transitionChallengeStop(
  db: DbDriver,
  stopId: string,
  command: TransitionCommand,
): Promise<ChallengeStop | undefined> {
  switch (command.to) {
    case 'unavailable':
    case 'superseded': {
      const result = await db.run(
        `UPDATE ${TABLE} SET status = ?, ended_at = ? WHERE id = ? AND status = ?`,
        command.to,
        command.endedAt,
        stopId,
        command.from,
      );
      return result.changes ? getChallengeStop(db, stopId) : undefined;
    }
    case 'active': {
      const result = await db.run(
        `UPDATE ${TABLE}
         SET status = 'active',
             takeover_id = ?,
             leased_sites_json = ?,
             activated_at = ?,
             expires_at = ?
         WHERE id = ? AND status = ?`,
        command.takeoverId,
        command.leasedSitesJson,
        command.activatedAt,
        command.expiresAt,
        stopId,
        command.from,
      );
      return result.changes ? getChallengeStop(db, stopId) : undefined;
    }
    case 'handed_back':
    case 'expired':
    case 'cancelled':
    case 'withdrawn':
    case 'disconnected': {
      const result = await db.run(
        `UPDATE ${TABLE}
         SET status = ?,
             ended_at = ?,
             grace_until = ?,
             approval_id = COALESCE(approval_id, ?)
         WHERE id = ? AND status = ?`,
        command.to,
        command.endedAt,
        command.graceUntil,
        command.approvalId,
        stopId,
        command.from,
      );
      return result.changes ? getChallengeStop(db, stopId) : undefined;
    }
  }
}

function mintTakeoverId(stopId: string): string {
  let token = randomBytes(24).toString('base64url');
  while (token === stopId) token = randomBytes(24).toString('base64url');
  return token;
}

export function parseApprovalStopPayload(raw: string): { readonly stopId: string; readonly jobId: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(parsed) || typeof parsed.stopId !== 'string' || typeof parsed.jobId !== 'string') return undefined;
  return { stopId: parsed.stopId, jobId: parsed.jobId };
}

export async function findTakeoverApproval(db: DbDriver, stop: ChallengeStop): Promise<PendingApproval | undefined> {
  if (!(await db.hasTable('pending_approvals'))) return undefined;
  if (stop.approval_id !== null) {
    const direct = await db.get<PendingApproval>(
      'SELECT * FROM pending_approvals WHERE approval_id = ?',
      stop.approval_id,
    );
    if (direct) return direct;
  }
  const rows = await db.all<PendingApproval>(
    "SELECT * FROM pending_approvals WHERE action = ? AND status IN ('pending', 'rejected')",
    TAKEOVER_APPROVAL_ACTION,
  );
  return rows.find((row) => {
    const parsed = parseApprovalStopPayload(row.payload);
    return parsed?.stopId === stop.id && parsed.jobId === stop.job_id;
  });
}

export async function getChallengeStop(db: DbDriver, stopId: string): Promise<ChallengeStop | undefined> {
  if (!(await db.hasTable(TABLE))) return undefined;
  return db.get<ChallengeStop>(`SELECT * FROM ${TABLE} WHERE id = ?`, stopId);
}

export async function getChallengeStopByTakeoverId(
  db: DbDriver,
  takeoverId: string,
): Promise<ChallengeStop | undefined> {
  if (!(await db.hasTable(TABLE))) return undefined;
  return db.get<ChallengeStop>(`SELECT * FROM ${TABLE} WHERE takeover_id = ?`, takeoverId);
}

export async function getActiveTakeoverForJob(db: DbDriver, jobId: string): Promise<ChallengeStop | undefined> {
  if (!(await db.hasTable(TABLE))) return undefined;
  return db.get<ChallengeStop>(`SELECT * FROM ${TABLE} WHERE job_id = ? AND status = 'active' LIMIT 1`, jobId);
}

export async function hasActiveTakeover(db: DbDriver, jobId: string): Promise<boolean> {
  return (await getActiveTakeoverForJob(db, jobId)) !== undefined;
}

export async function listActiveTakeovers(db: DbDriver): Promise<ChallengeStop[]> {
  if (!(await db.hasTable(TABLE))) return [];
  return db.all<ChallengeStop>(`SELECT * FROM ${TABLE} WHERE status = 'active' ORDER BY activated_at ASC, id ASC`);
}

export async function listExpiredActiveTakeovers(db: DbDriver, now = new Date()): Promise<ChallengeStop[]> {
  if (!(await db.hasTable(TABLE))) return [];
  return db.all<ChallengeStop>(
    `SELECT * FROM ${TABLE} WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC, id ASC`,
    now.toISOString(),
  );
}

export function listPendingTakeoverOutcomes(db: DbDriver): Promise<ChallengeStop[]> {
  return (async () => {
    if (!(await db.hasTable(TABLE))) return [];
    return db.all<ChallengeStop>(
      `SELECT * FROM ${TABLE}
       WHERE (outcome_delivered_at IS NULL OR leased_sites_json LIKE '{%')
         AND status IN ('handed_back','expired','cancelled','withdrawn','disconnected')
       ORDER BY ended_at ASC, id ASC`,
    );
  })();
}

export async function countTakeoversForJob(db: DbDriver, jobId: string): Promise<number> {
  if (!(await db.hasTable(TABLE))) return 0;
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${TABLE}
     WHERE job_id = ? AND status IN ('handed_back','expired','cancelled','disconnected')`,
    jobId,
  );
  return row?.count ?? 0;
}

/**
 * Records a durable open challenge stop for a job, reusing any existing open stop matching
 * `(job_id, site, url, document_loader)`.
 */
export async function recordChallengeStop(
  db: DbDriver,
  input: RecordChallengeStopInput,
  now = new Date(),
): Promise<ChallengeStop> {
  const stopKind: TakeoverStopKind = input.stopKind ?? 'challenge';
  return db.transaction(async () => {
    const existing =
      input.documentLoader === null
        ? await db.get<ChallengeStop>(
            `SELECT * FROM ${TABLE}
             WHERE job_id = ? AND site = ? AND url = ? AND document_loader IS NULL AND stop_kind = ? AND status = 'open'
             ORDER BY created_at DESC, id DESC LIMIT 1`,
            input.jobId,
            input.site,
            input.url,
            stopKind,
          )
        : await db.get<ChallengeStop>(
            `SELECT * FROM ${TABLE}
             WHERE job_id = ? AND site = ? AND url = ? AND document_loader = ? AND stop_kind = ? AND status = 'open'
             ORDER BY created_at DESC, id DESC LIMIT 1`,
            input.jobId,
            input.site,
            input.url,
            input.documentLoader,
            stopKind,
          );
    if (existing) return existing;
    const id = randomUUID();
    const createdAt = now.toISOString();
    await db.run(
      `INSERT INTO ${TABLE}
       (id, job_id, site, url, fallback_url, document_loader, stop_kind, status, leased_sites_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', '[]', ?)`,
      id,
      input.jobId,
      input.site,
      input.url,
      input.fallbackUrl,
      input.documentLoader,
      stopKind,
      createdAt,
    );
    const created = await getChallengeStop(db, id);
    if (!created) throw new Error('Failed to load created challenge stop');
    return created;
  });
}

/**
 * Atomically claims `open -> active` for one stop of `jobId`, enforcing per-job active uniqueness,
 * the per-job cap, and exclusive site ownership before upserting the job's non-purchase site lease.
 */
export async function claimTakeover(db: DbDriver, input: ClaimTakeoverInput): Promise<ClaimTakeoverResult> {
  const now = input.now ?? new Date();
  const ttlMs = input.ttlMs ?? TAKEOVER_TTL_MS;
  return db.transaction(async () => {
    const stop = await getChallengeStop(db, input.stopId);
    if (!stop || stop.job_id !== input.jobId) return { ok: false, reason: 'unknown_stop' };
    if (stop.status === 'active') return { ok: false, reason: 'already_active', stop };
    if (stop.status !== 'open') return { ok: false, reason: 'stop_used', stop };

    const activeForJob = await getActiveTakeoverForJob(db, input.jobId);
    if (activeForJob) return { ok: false, reason: 'takeover_active', activeStop: activeForJob };
    if (isTakeoverSettlingForJob(input.jobId)) return { ok: false, reason: 'takeover_settling' };

    const count = await countTakeoversForJob(db, input.jobId);
    if (count >= MAX_TAKEOVERS_PER_JOB) return { ok: false, reason: 'takeover_limit', count };

    if (await isSiteHeldByOther(db, input.jobId, stop.site)) {
      const { waitingJobs } = await enrollSiteWaiterAndEvictIdle(db, input.jobId, stop.site, now.toISOString());
      return { ok: false, reason: 'site_busy', site: stop.site, waitingJobs };
    }

    const activatedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const takeoverId = mintTakeoverId(stop.id);
    const leasedSitesJson = JSON.stringify([stop.site]);

    let updated: ChallengeStop | undefined;
    try {
      updated = await transitionChallengeStop(db, stop.id, {
        from: 'open',
        to: 'active',
        takeoverId,
        leasedSitesJson,
        activatedAt,
        expiresAt,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const racedActive = await getActiveTakeoverForJob(db, input.jobId);
        if (racedActive) return { ok: false, reason: 'takeover_active', activeStop: racedActive };
      }
      throw error;
    }
    if (!updated) {
      const current = await getChallengeStop(db, stop.id);
      if (!current) return { ok: false, reason: 'unknown_stop' };
      return current.status === 'active'
        ? { ok: false, reason: 'already_active', stop: current }
        : { ok: false, reason: 'stop_used', stop: current };
    }

    await upsertActiveSiteLease(db, input.jobId, stop.site, activatedAt);
    await recordBrowserTraceBarrier(db, input.jobId, `takeover:${updated.id}`);
    return { ok: true, stop: updated };
  });
}

export async function markChallengeStopUnavailable(
  db: DbDriver,
  stopId: string,
  jobId: string,
  now = new Date(),
): Promise<ChallengeStop | undefined> {
  return db.transaction(async () => {
    const stop = await getChallengeStop(db, stopId);
    if (!stop || stop.job_id !== jobId || stop.status !== 'open') return undefined;
    return transitionChallengeStop(db, stopId, {
      from: 'open',
      to: 'unavailable',
      endedAt: now.toISOString(),
    });
  });
}

async function supersedeOpenStopsWhere(db: DbDriver, jobId: string | undefined, now: Date): Promise<number> {
  if (!(await db.hasTable(TABLE))) return 0;
  const endedAt = now.toISOString();
  const result =
    jobId === undefined
      ? await db.run(`UPDATE ${TABLE} SET status = 'superseded', ended_at = ? WHERE status = 'open'`, endedAt)
      : await db.run(
          `UPDATE ${TABLE} SET status = 'superseded', ended_at = ? WHERE job_id = ? AND status = 'open'`,
          endedAt,
          jobId,
        );
  return result.changes;
}

export async function supersedeOpenChallengeStops(db: DbDriver, jobId: string, now = new Date()): Promise<number> {
  return supersedeOpenStopsWhere(db, jobId, now);
}

export async function supersedeAllOpenChallengeStops(db: DbDriver, now = new Date()): Promise<number> {
  return supersedeOpenStopsWhere(db, undefined, now);
}

async function resolveTakeoverApprovalInTx(
  db: DbDriver,
  approval: PendingApproval | undefined,
  targetStatus: ActiveTakeoverTerminalStatus,
  deferApprovalDetach: boolean,
): Promise<{
  readonly outcome: ActiveTakeoverTerminalStatus;
  readonly detachedApproval: PendingApproval | null;
  readonly bindApprovalId: string | null;
}> {
  if (!approval) return { outcome: targetStatus, detachedApproval: null, bindApprovalId: null };
  if (approval.status === 'rejected') {
    return { outcome: 'cancelled', detachedApproval: null, bindApprovalId: approval.approval_id };
  }
  if (approval.status !== 'pending' || deferApprovalDetach) {
    return { outcome: targetStatus, detachedApproval: null, bindApprovalId: null };
  }
  const deleted = await db.run(
    "DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'pending'",
    approval.approval_id,
  );
  if (deleted.changes > 0) {
    return { outcome: targetStatus, detachedApproval: approval, bindApprovalId: approval.approval_id };
  }
  const currentApproval = await db.get<PendingApproval>(
    'SELECT * FROM pending_approvals WHERE approval_id = ?',
    approval.approval_id,
  );
  if (currentApproval?.status === 'rejected') {
    return { outcome: 'cancelled', detachedApproval: null, bindApprovalId: currentApproval.approval_id };
  }
  return { outcome: targetStatus, detachedApproval: null, bindApprovalId: null };
}

/**
 * Atomically transitions an `'active'` takeover to a terminal state.
 * Inside the same transaction, detaches any pending approval (unless deferred during in-flight card creation)
 * and yields to `'cancelled'` whenever `pending_approvals` was already marked `'rejected'`, keeping the
 * persisted takeover outcome aligned with the chat cancel card.
 */
export async function settleTakeover(db: DbDriver, input: SettleTakeoverInput): Promise<SettleTakeoverResult> {
  const now = input.now ?? new Date();
  const deferApprovalDetach = input.deferApprovalDetach ?? false;
  const releaseLeases = input.releaseLeases ?? true;
  return db.transaction(async () => {
    const stop = await getChallengeStop(db, input.stopId);
    if (!stop || stop.status !== 'active') {
      return { transitioned: false, stop, detachedApproval: null, waitingJobs: [] };
    }

    const approval = await findTakeoverApproval(db, stop);
    const { outcome, detachedApproval, bindApprovalId } = await resolveTakeoverApprovalInTx(
      db,
      approval,
      input.targetStatus,
      deferApprovalDetach,
    );

    const endedAt = now.toISOString();
    const graceUntil =
      outcome === 'handed_back' || outcome === 'expired'
        ? new Date(now.getTime() + TAKEOVER_GRACE_MS).toISOString()
        : null;

    const updated = await transitionChallengeStop(db, stop.id, {
      from: 'active',
      to: outcome,
      endedAt,
      graceUntil,
      approvalId: bindApprovalId,
    });
    if (!updated) {
      return {
        transitioned: false,
        stop: await getChallengeStop(db, stop.id),
        detachedApproval: null,
        waitingJobs: [],
      };
    }

    let waitingJobs: string[] = [];
    if (releaseLeases) {
      waitingJobs = await releaseTakeoverLeases(db, stop.job_id, parseTakeoverLeasedSites(stop.leased_sites_json));
      await db.run(
        `UPDATE ${TABLE} SET leased_sites_json = ? WHERE id = ?`,
        encodePendingTakeoverWaiters(waitingJobs),
        stop.id,
      );
    }

    return {
      transitioned: true,
      stop: updated,
      requestedStatus: input.targetStatus,
      outcome,
      yieldedToCancelled: outcome === 'cancelled' && input.targetStatus !== 'cancelled',
      detachedApproval,
      waitingJobs,
    };
  });
}

/**
 * Binds `approvalId` after `requestApproval` returns and reconciles any terminal transition
 * that completed while card delivery was in flight by detaching the pending approval row.
 */
export async function bindTakeoverApproval(
  db: DbDriver,
  stopId: string,
  approvalId: string,
): Promise<{ readonly stop: ChallengeStop | undefined; readonly detachedApproval: PendingApproval | null }> {
  return db.transaction(async () => {
    await db.run(`UPDATE ${TABLE} SET approval_id = ? WHERE id = ? AND approval_id IS NULL`, approvalId, stopId);
    const stop = await getChallengeStop(db, stopId);
    if (!stop || stop.status === 'active') return { stop, detachedApproval: null };
    if (!(await db.hasTable('pending_approvals'))) return { stop, detachedApproval: null };
    const approval = await db.get<PendingApproval>('SELECT * FROM pending_approvals WHERE approval_id = ?', approvalId);
    if (!approval || approval.status !== 'pending') return { stop, detachedApproval: null };
    const deleted = await db.run(
      "DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'pending'",
      approvalId,
    );
    return { stop, detachedApproval: deleted.changes > 0 ? approval : null };
  });
}

/**
 * Cancels all challenge stops for a job inside its cancellation transaction: supersedes open stops,
 * withdraws any active takeover (yielding to `'cancelled'` if chat already rejected it), and clears
 * tab grace and same-document suppression.
 */
export async function cancelJobTakeoversInTransaction(
  db: DbDriver,
  jobId: string,
  options?: {
    readonly deferApprovalDetachFor?: ReadonlySet<string>;
    readonly releaseLeases?: boolean;
    readonly now?: Date;
  },
): Promise<CancelJobTakeoversResult> {
  if (!(await db.hasTable(TABLE))) return { settled: undefined, supersededCount: 0 };
  const now = options?.now ?? new Date();
  return db.transaction(async () => {
    const supersededCount = await supersedeOpenChallengeStops(db, jobId, now);
    const active = await getActiveTakeoverForJob(db, jobId);
    const settled = active
      ? await settleTakeover(db, {
          stopId: active.id,
          targetStatus: 'withdrawn',
          deferApprovalDetach: options?.deferApprovalDetachFor?.has(active.id) ?? false,
          releaseLeases: options?.releaseLeases ?? true,
          now,
        })
      : undefined;
    await clearTakeoverGrace(db, jobId);
    await clearChallengeSuppression(db, jobId, now);
    return { settled, supersededCount };
  });
}

/** Transitions every active takeover to `'disconnected'` (yielding to `'cancelled'` if already rejected). */
export async function disconnectActiveTakeovers(
  db: DbDriver,
  options?: {
    readonly deferApprovalDetachFor?: ReadonlySet<string>;
    readonly releaseLeases?: boolean;
    readonly now?: Date;
  },
): Promise<SettleTakeoverResult[]> {
  if (!(await db.hasTable(TABLE))) return [];
  const active = await listActiveTakeovers(db);
  const results: SettleTakeoverResult[] = [];
  for (const stop of active) {
    results.push(
      await settleTakeover(db, {
        stopId: stop.id,
        targetStatus: 'disconnected',
        deferApprovalDetach: options?.deferApprovalDetachFor?.has(stop.id) ?? false,
        releaseLeases: options?.releaseLeases ?? true,
        now: options?.now,
      }),
    );
  }
  return results;
}

/** Reads any durable waiter job IDs persisted alongside a completed lease release. */
export function parsePendingTakeoverWaiters(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.pendingWaiters)) return [];
  return [...new Set(parsed.pendingWaiters.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function encodePendingTakeoverWaiters(waiters: readonly string[]): string {
  const unique = [...new Set(waiters.filter(Boolean))];
  return unique.length > 0 ? JSON.stringify({ pendingWaiters: unique }) : '[]';
}

/** Clears durably persisted pending waiter notifications once `wakeWaiters` has succeeded. */
export async function clearPendingTakeoverWaiters(db: DbDriver, stopId: string): Promise<void> {
  if (!(await db.hasTable(TABLE))) return;
  await db.run(`UPDATE ${TABLE} SET leased_sites_json = '[]' WHERE id = ? AND leased_sites_json LIKE '{%'`, stopId);
}

/** Releases each non-purchase leased site from a settled takeover and returns woken waiter job IDs. */
export async function releaseTakeoverLeases(db: DbDriver, jobId: string, sites: readonly string[]): Promise<string[]> {
  return new SiteLeaseStore(db).releaseNonPurchaseSites(jobId, sites);
}

/**
 * Atomically releases the leases still recorded on a terminal stop and replaces `leased_sites_json`
 * with any pending waiter job IDs (or `'[]'`) in the same transaction, so later notice retries or
 * stale recovery sweeps never delete a newer lease on the same job and site, while waiter wakeups
 * survive a crash between lease deletion and `wakeWaiters`. Cancelled jobs release all job leases.
 */
export async function releaseTakeoverLeasesForStop(db: DbDriver, stopId: string): Promise<string[]> {
  if (!(await db.hasTable(TABLE))) return [];
  return db.transaction(async () => {
    const stop = await getChallengeStop(db, stopId);
    if (!stop || !isTerminalTakeoverStatus(stop.status)) return [];
    const pendingWaiters = parsePendingTakeoverWaiters(stop.leased_sites_json);
    if (pendingWaiters.length > 0) return pendingWaiters;
    if (stop.outcome_delivered_at !== null) return [];
    const sites = parseTakeoverLeasedSites(stop.leased_sites_json);
    if (sites.length === 0) return [];
    const job = await db.get<{ cancelled: number }>(
      'SELECT cancelled FROM gws_ea_browser_jobs WHERE id = ?',
      stop.job_id,
    );
    const waiters =
      job?.cancelled === 1
        ? await new SiteLeaseStore(db).release(stop.job_id)
        : await new SiteLeaseStore(db).releaseNonPurchaseSites(stop.job_id, sites);
    await db.run(
      `UPDATE ${TABLE} SET leased_sites_json = ? WHERE id = ?`,
      encodePendingTakeoverWaiters(waiters),
      stopId,
    );
    return waiters;
  });
}

/**
 * Atomically releases all site leases for a cancelled job and replaces `leased_sites_json` on its
 * settled takeover stop with any pending waiter job IDs (or `'[]'`) so subsequent sweeps never
 * attempt another lease release while still retrying waiter wakeups across crashes.
 */
export async function releaseAllJobLeasesForStop(db: DbDriver, jobId: string, stopId?: string): Promise<string[]> {
  return db.transaction(async () => {
    const existingStop = stopId && (await db.hasTable(TABLE)) ? await getChallengeStop(db, stopId) : undefined;
    const existingPending = existingStop ? parsePendingTakeoverWaiters(existingStop.leased_sites_json) : [];
    const waiters = await new SiteLeaseStore(db).release(jobId);
    const allWaiters = [...new Set([...existingPending, ...waiters])];
    if (stopId && (await db.hasTable(TABLE))) {
      await db.run(
        `UPDATE ${TABLE} SET leased_sites_json = ? WHERE id = ?`,
        encodePendingTakeoverWaiters(allWaiters),
        stopId,
      );
    }
    return allWaiters;
  });
}

/** Clears post-handback and post-expiry tab grace holds for a job once its next request finishes or it cancels. */
export async function clearTakeoverGrace(db: DbDriver, jobId: string): Promise<number> {
  if (!(await db.hasTable(TABLE))) return 0;
  const result = await db.run(
    `UPDATE ${TABLE} SET grace_until = NULL WHERE job_id = ? AND grace_until IS NOT NULL`,
    jobId,
  );
  return result.changes;
}

/** Clears same-document challenge re-trigger suppression after navigation or a subsequent submission attempt. */
export async function clearChallengeSuppression(db: DbDriver, jobId: string, now = new Date()): Promise<number> {
  if (!(await db.hasTable(TABLE))) return 0;
  const result = await db.run(
    `UPDATE ${TABLE}
     SET suppression_cleared_at = ?
     WHERE job_id = ?
       AND suppression_cleared_at IS NULL
       AND status IN ('handed_back','expired','cancelled')`,
    now.toISOString(),
    jobId,
  );
  return result.changes;
}

/**
 * Returns the latest unsuppressed terminal takeover outcome matching `(url, documentLoader)` so
 * immediate post-takeover observations on the unchanged document do not loop into fresh stops.
 */
export async function getSuppressedChallengeOutcome(
  db: DbDriver,
  jobId: string,
  url: string,
  documentLoader: string | null,
): Promise<
  | { readonly stopId: string; readonly status: SuppressedTakeoverStatus; readonly stopKind: TakeoverStopKind }
  | undefined
> {
  if (!(await db.hasTable(TABLE))) return undefined;
  const latest = await db.get<
    Pick<ChallengeStop, 'id' | 'status' | 'url' | 'document_loader' | 'stop_kind' | 'suppression_cleared_at'>
  >(
    `SELECT id, status, url, document_loader, stop_kind, suppression_cleared_at FROM ${TABLE}
     WHERE job_id = ?
       AND status IN ('handed_back','expired','cancelled','withdrawn','disconnected')
     ORDER BY ended_at DESC, created_at DESC, id DESC
     LIMIT 1`,
    jobId,
  );
  if (!latest || latest.suppression_cleared_at !== null) return undefined;
  if (latest.url !== url || latest.document_loader !== documentLoader) return undefined;
  if (latest.status !== 'handed_back' && latest.status !== 'expired' && latest.status !== 'cancelled') {
    return undefined;
  }
  return { stopId: latest.id, status: latest.status, stopKind: latest.stop_kind };
}

/** Marks a terminal takeover's outcome notice as durably delivered to the browser job. */
export async function markTakeoverOutcomeDelivered(db: DbDriver, stopId: string, now = new Date()): Promise<boolean> {
  if (!(await db.hasTable(TABLE))) return false;
  const result = await db.run(
    `UPDATE ${TABLE}
     SET outcome_delivered_at = ?
     WHERE id = ?
       AND outcome_delivered_at IS NULL
       AND status IN ('handed_back','expired','cancelled','withdrawn','disconnected')`,
    now.toISOString(),
    stopId,
  );
  return result.changes > 0;
}
