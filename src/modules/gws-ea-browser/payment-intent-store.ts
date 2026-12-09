import { createHash } from 'node:crypto';

import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import type { PaymentApprovalMode, PaymentAuthorizationStatus, PaymentInstrumentKind } from './payment-provider.js';

const TABLE = 'gws_ea_browser_payment_intents';

export const PAYMENT_INTENT_STATES = [
  'creating',
  'awaiting_approval',
  'requires_action',
  'approved_ready',
  'issuing',
  'committing',
  'committed',
  'unconfirmed',
  'revoking',
  'aborted',
] as const;

export type PaymentIntentState = (typeof PAYMENT_INTENT_STATES)[number];

export const ACTIVE_PAYMENT_INTENT_STATES = [
  'creating',
  'awaiting_approval',
  'requires_action',
  'approved_ready',
  'issuing',
  'committing',
] as const;

export type ActivePaymentIntentState = (typeof ACTIVE_PAYMENT_INTENT_STATES)[number];

export const IN_FLIGHT_PAYMENT_INTENT_STATES = ['creating', 'issuing', 'committing'] as const;
export type InFlightPaymentIntentState = (typeof IN_FLIGHT_PAYMENT_INTENT_STATES)[number];

const ACTIVE_STATES_SQL = ACTIVE_PAYMENT_INTENT_STATES.map((state) => `'${state}'`).join(',');

export interface PaymentIntentRow {
  readonly id: string;
  readonly job_id: string;
  readonly request_id: string;
  readonly attempt_seq: number;
  readonly site: string;
  readonly provider_id: string;
  readonly approval_mode: PaymentApprovalMode;
  readonly instrument_kind: PaymentInstrumentKind;
  readonly state: PaymentIntentState;
  readonly cancel_requested: number;
  readonly idempotency_key: string;
  readonly external_request_id: string | null;
  readonly approval_url: string | null;
  readonly next_action_json: string | null;
  readonly status_card_approval_id: string | null;
  readonly status_card_json: string | null;
  readonly authority_id: string | null;
  readonly facts_json: string;
  readonly bounds_json: string;
  readonly surface_json: string;
  readonly change_text: string | null;
  readonly abort_reason: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly notified_at: string | null;
}

export interface ClaimCreatingInput {
  readonly id: string;
  readonly jobId: string;
  readonly requestId: string;
  readonly site: string;
  readonly providerId: string;
  readonly instrumentKind: PaymentInstrumentKind;
  readonly factsJson: string;
  readonly boundsJson: string;
  readonly surfaceJson: string;
  readonly changeText?: string;
  readonly expiresAt?: string;
}

export interface ClaimIntentOptions {
  readonly maxChangedReplacements?: number;
  readonly now?: Date;
}

export type ClaimIntentResult =
  | { readonly ok: true; readonly intent: PaymentIntentRow }
  | { readonly ok: false; readonly reason: 'job_cancelled' | 'change_cap_reached' }
  | { readonly ok: false; readonly reason: 'active_intent_exists'; readonly activeIntentId: string };

export type FinishCreateInput =
  | {
      readonly outcome: 'created';
      readonly externalRequestId: string;
      readonly status: PaymentAuthorizationStatus;
      readonly approvalUrl?: string;
      readonly nextActionJson?: string;
      readonly expiresAt?: string;
      readonly authorityId?: string;
    }
  | {
      readonly outcome: 'failed';
      readonly reason: string;
    };

export type FinishCreateResult =
  { readonly ok: true; readonly intent: PaymentIntentRow } | { readonly ok: false; readonly reason: 'not_creating' };

export interface PromoteApprovedInput {
  readonly authorityId?: string;
  readonly now?: Date;
}

export interface AbortIntentOptions {
  readonly forceRevoking?: boolean;
  readonly externalRequestId?: string;
  readonly now?: Date;
}

export function derivePaymentIdempotencyKey(jobId: string, requestId: string, attemptSeq: number): string {
  const digest = createHash('sha256').update(`${jobId}:${requestId}:${attemptSeq}`).digest('hex').slice(0, 32);
  return `pay-${digest}`;
}

async function isJobLive(db: DbDriver, jobId: string): Promise<boolean> {
  const job = await db.get<{ cancelled: number; cancel_requested: number }>(
    'SELECT cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
    jobId,
  );
  return job !== undefined && job.cancelled === 0 && job.cancel_requested === 0;
}

/** Atomically revokes any live SpendingAuthority linked to `intent` and clears its pending commit queue entry. */
async function revokeLinkedAuthorityInTx(
  db: DbDriver,
  intent: Pick<PaymentIntentRow, 'id' | 'authority_id'>,
): Promise<void> {
  const linked = await db.all<{ id: string }>(
    `SELECT id FROM gws_ea_browser_authorities
     WHERE state = 'live' AND (payment_intent_id = ? OR (? IS NOT NULL AND id = ?))`,
    intent.id,
    intent.authority_id,
    intent.authority_id,
  );
  for (const row of linked) {
    await db.run("UPDATE gws_ea_browser_authorities SET state = 'revoked' WHERE id = ? AND state = 'live'", row.id);
    await db.run('DELETE FROM gws_ea_browser_pending_commits WHERE authority_id = ?', row.id);
  }
}

export class PaymentIntentStore {
  constructor(readonly db: DbDriver = getDb()) {}

  get(id: string): Promise<PaymentIntentRow | undefined> {
    return this.db.get<PaymentIntentRow>(`SELECT * FROM ${TABLE} WHERE id = ?`, id);
  }

  activeForJob(jobId: string): Promise<PaymentIntentRow | undefined> {
    return this.db.get<PaymentIntentRow>(
      `SELECT * FROM ${TABLE} WHERE job_id = ? AND state IN (${ACTIVE_STATES_SQL}) ORDER BY created_at DESC LIMIT 1`,
      jobId,
    );
  }

  byAuthority(authorityId: string): Promise<PaymentIntentRow | undefined> {
    return this.db.get<PaymentIntentRow>(`SELECT * FROM ${TABLE} WHERE authority_id = ? LIMIT 1`, authorityId);
  }

  byStatusCardApproval(approvalId: string): Promise<PaymentIntentRow | undefined> {
    return this.db.get<PaymentIntentRow>(
      `SELECT * FROM ${TABLE} WHERE status_card_approval_id = ? LIMIT 1`,
      approvalId,
    );
  }

  async hasActiveForJob(jobId: string): Promise<boolean> {
    return (
      (await this.db.get(
        `SELECT 1 FROM ${TABLE} WHERE job_id = ? AND state IN (${ACTIVE_STATES_SQL}) LIMIT 1`,
        jobId,
      )) !== undefined
    );
  }

  async hasActiveForSite(site: string): Promise<boolean> {
    return (
      (await this.db.get(`SELECT 1 FROM ${TABLE} WHERE site = ? AND state IN (${ACTIVE_STATES_SQL}) LIMIT 1`, site)) !==
      undefined
    );
  }

  /** External poller strictly polls external-approval intents with a persisted remote request id. */
  listPollableExternalIntents(): Promise<PaymentIntentRow[]> {
    return this.db.all<PaymentIntentRow>(
      `SELECT * FROM ${TABLE}
       WHERE approval_mode = 'external'
         AND state IN ('awaiting_approval','requires_action')
         AND external_request_id IS NOT NULL
       ORDER BY updated_at ASC, id ASC`,
    );
  }

  listRevoking(): Promise<PaymentIntentRow[]> {
    return this.db.all<PaymentIntentRow>(
      `SELECT * FROM ${TABLE} WHERE state = 'revoking' ORDER BY updated_at ASC, id ASC`,
    );
  }

  listInFlightForRecovery(): Promise<PaymentIntentRow[]> {
    return this.db.all<PaymentIntentRow>(
      `SELECT * FROM ${TABLE} WHERE state IN ('creating','issuing','committing') ORDER BY created_at ASC, id ASC`,
    );
  }

  listExpiredWaiting(now: Date = new Date()): Promise<PaymentIntentRow[]> {
    return this.db.all<PaymentIntentRow>(
      `SELECT * FROM ${TABLE}
       WHERE state IN ('awaiting_approval','requires_action','approved_ready')
         AND expires_at IS NOT NULL
         AND expires_at <= ?
       ORDER BY expires_at ASC, id ASC`,
      now.toISOString(),
    );
  }

  claimCreating(input: ClaimCreatingInput, options: ClaimIntentOptions = {}): Promise<ClaimIntentResult> {
    return this.claimInitial(input, 'external', 'creating', options);
  }

  claimHostCardAwaitingApproval(
    input: ClaimCreatingInput,
    options: ClaimIntentOptions = {},
  ): Promise<ClaimIntentResult> {
    return this.claimInitial(input, 'host_card', 'awaiting_approval', options);
  }

  private async claimInitial(
    input: ClaimCreatingInput,
    approvalMode: PaymentApprovalMode,
    initialState: 'creating' | 'awaiting_approval',
    options: ClaimIntentOptions,
  ): Promise<ClaimIntentResult> {
    const now = (options.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      if (!(await isJobLive(this.db, input.jobId))) return { ok: false, reason: 'job_cancelled' };
      const active = await this.activeForJob(input.jobId);
      if (active) return { ok: false, reason: 'active_intent_exists', activeIntentId: active.id };

      const counts = await this.db.get<{ total: number }>(
        `SELECT COUNT(*) AS total
         FROM ${TABLE}
         WHERE job_id = ? AND request_id = ?`,
        input.jobId,
        input.requestId,
      );
      const changedRow = await this.db.get<{ changed: number }>(
        `SELECT COUNT(*) AS changed
         FROM ${TABLE}
         WHERE job_id = ? AND site = ? AND change_text IS NOT NULL`,
        input.jobId,
        input.site,
      );
      const attemptSeq = (counts?.total ?? 0) + 1;
      const changedCount = changedRow?.changed ?? 0;
      if (
        input.changeText !== undefined &&
        options.maxChangedReplacements !== undefined &&
        changedCount >= options.maxChangedReplacements
      ) {
        return { ok: false, reason: 'change_cap_reached' };
      }

      const idempotencyKey = derivePaymentIdempotencyKey(input.jobId, input.requestId, attemptSeq);
      try {
        await this.db.run(
          `INSERT INTO ${TABLE}(
             id,job_id,request_id,attempt_seq,site,provider_id,approval_mode,instrument_kind,state,
             cancel_requested,idempotency_key,facts_json,bounds_json,surface_json,change_text,
             expires_at,created_at,updated_at
           ) VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
          input.id,
          input.jobId,
          input.requestId,
          attemptSeq,
          input.site,
          input.providerId,
          approvalMode,
          input.instrumentKind,
          initialState,
          idempotencyKey,
          input.factsJson,
          input.boundsJson,
          input.surfaceJson,
          input.changeText ?? null,
          input.expiresAt ?? null,
          now,
          now,
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          const concurrent = await this.activeForJob(input.jobId);
          if (concurrent) return { ok: false, reason: 'active_intent_exists', activeIntentId: concurrent.id };
        }
        throw error;
      }

      const inserted = await this.get(input.id);
      if (!inserted) throw new Error(`Inserted payment intent ${input.id} was not readable`);
      return { ok: true, intent: inserted };
    });
  }

  async finishCreate(intentId: string, input: FinishCreateInput, now: Date = new Date()): Promise<FinishCreateResult> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (!current || current.state !== 'creating') return { ok: false, reason: 'not_creating' };

      if (input.outcome === 'failed') {
        await this.db.run(
          `UPDATE ${TABLE}
           SET state = 'aborted', abort_reason = ?, updated_at = ?
           WHERE id = ? AND state = 'creating'`,
          input.reason,
          timestamp,
          intentId,
        );
        const updated = await this.get(intentId);
        return updated ? { ok: true, intent: updated } : { ok: false, reason: 'not_creating' };
      }

      const cancelActive = current.cancel_requested === 1 || !(await isJobLive(this.db, current.job_id));
      const terminalFromProvider =
        input.status === 'declined' || input.status === 'expired' || input.status === 'cancelled';

      let nextState: PaymentIntentState;
      let abortReason: string | null = current.abort_reason;
      if (terminalFromProvider) {
        nextState = 'aborted';
        abortReason = `provider_${input.status}`;
      } else if (cancelActive) {
        nextState = 'revoking';
        abortReason = abortReason ?? 'cancelled_during_create';
      } else {
        switch (input.status) {
          case 'pending':
            nextState = 'awaiting_approval';
            break;
          case 'requires_action':
            nextState = 'requires_action';
            break;
          case 'approved':
            nextState = 'approved_ready';
            break;
          default: {
            const unknown: never = input.status;
            throw new Error(`Unexpected authorization status ${String(unknown)}`);
          }
        }
      }

      await this.db.run(
        `UPDATE ${TABLE}
         SET state = ?,
             external_request_id = ?,
             approval_url = COALESCE(?, approval_url),
             next_action_json = COALESCE(?, next_action_json),
             expires_at = COALESCE(?, expires_at),
             authority_id = COALESCE(?, authority_id),
             abort_reason = ?,
             updated_at = ?
         WHERE id = ? AND state = 'creating'`,
        nextState,
        input.externalRequestId,
        input.approvalUrl ?? null,
        input.nextActionJson ?? null,
        input.expiresAt ?? null,
        nextState === 'approved_ready' ? (input.authorityId ?? null) : null,
        abortReason,
        timestamp,
        intentId,
      );

      const updated = await this.get(intentId);
      return updated ? { ok: true, intent: updated } : { ok: false, reason: 'not_creating' };
    });
  }

  async attachStatusCard(
    intentId: string,
    approvalId: string,
    statusCardJson?: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE}
       SET status_card_approval_id = ?,
           status_card_json = COALESCE(?, status_card_json),
           updated_at = ?
       WHERE id = ?`,
      approvalId,
      statusCardJson ?? null,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  async updateRequiresAction(
    intentId: string,
    nextActionJson: string,
    expiresAt?: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (
        !current ||
        (current.state !== 'awaiting_approval' && current.state !== 'requires_action') ||
        current.cancel_requested === 1 ||
        !(await isJobLive(this.db, current.job_id))
      ) {
        return undefined;
      }
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = 'requires_action',
             next_action_json = ?,
             expires_at = COALESCE(?, expires_at),
             updated_at = ?
         WHERE id = ? AND state IN ('awaiting_approval','requires_action') AND cancel_requested = 0`,
        nextActionJson,
        expiresAt ?? null,
        timestamp,
        intentId,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  async promoteApproved(intentId: string, input: PromoteApprovedInput = {}): Promise<PaymentIntentRow | undefined> {
    const timestamp = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (
        !current ||
        (current.state !== 'awaiting_approval' && current.state !== 'requires_action') ||
        current.cancel_requested === 1 ||
        !(await isJobLive(this.db, current.job_id))
      ) {
        return undefined;
      }
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = 'approved_ready',
             authority_id = COALESCE(?, authority_id),
             updated_at = ?
         WHERE id = ? AND state IN ('awaiting_approval','requires_action') AND cancel_requested = 0`,
        input.authorityId ?? null,
        timestamp,
        intentId,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  async bindAuthority(
    intentId: string,
    authorityId: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE}
       SET authority_id = ?, updated_at = ?
       WHERE id = ? AND state = 'approved_ready'`,
      authorityId,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  async markTerminalFromProvider(
    intentId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (!current || (current.state !== 'awaiting_approval' && current.state !== 'requires_action')) {
        return undefined;
      }
      await revokeLinkedAuthorityInTx(this.db, current);
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = 'aborted', abort_reason = ?, updated_at = ?
         WHERE id = ? AND state IN ('awaiting_approval','requires_action')`,
        reason,
        timestamp,
        intentId,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  async claimIssuing(intentId: string, now: Date = new Date()): Promise<PaymentIntentRow | undefined> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (
        !current ||
        current.state !== 'approved_ready' ||
        current.cancel_requested === 1 ||
        !(await isJobLive(this.db, current.job_id))
      ) {
        return undefined;
      }
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = 'issuing', updated_at = ?
         WHERE id = ? AND state = 'approved_ready' AND cancel_requested = 0`,
        timestamp,
        intentId,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  async recordExternalRequestIdInIssuing(
    intentId: string,
    externalRequestId: string,
    expiresAt?: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE}
       SET external_request_id = ?,
           expires_at = COALESCE(?, expires_at),
           updated_at = ?
       WHERE id = ? AND state = 'issuing'`,
      externalRequestId,
      expiresAt ?? null,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  /** Marks `issuing -> committing` inside an outer DB transaction; returns false if cancelled or not `issuing`. */
  async markCommittingInTx(intentId: string, now: Date = new Date()): Promise<boolean> {
    const current = await this.get(intentId);
    if (
      !current ||
      current.state !== 'issuing' ||
      current.cancel_requested === 1 ||
      !(await isJobLive(this.db, current.job_id))
    ) {
      return false;
    }
    const result = await this.db.run(
      `UPDATE ${TABLE}
       SET state = 'committing', updated_at = ?
       WHERE id = ? AND state = 'issuing' AND cancel_requested = 0`,
      now.toISOString(),
      intentId,
    );
    return result.changes > 0;
  }

  async markCommitting(intentId: string, now: Date = new Date()): Promise<PaymentIntentRow | undefined> {
    return this.db.transaction(async () => {
      return (await this.markCommittingInTx(intentId, now)) ? this.get(intentId) : undefined;
    });
  }

  async markCommitted(intentId: string, now: Date = new Date()): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE} SET state = 'committed', updated_at = ? WHERE id = ? AND state = 'committing'`,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  async markUnconfirmed(intentId: string, now: Date = new Date()): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE} SET state = 'unconfirmed', updated_at = ? WHERE id = ? AND state = 'committing'`,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  async reconcileUnconfirmed(
    intentId: string,
    outcome: 'placed' | 'not_placed',
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (!current || current.state !== 'unconfirmed') return undefined;
      const nextState: PaymentIntentState =
        outcome === 'placed' ? 'committed' : current.external_request_id !== null ? 'revoking' : 'aborted';
      const abortReason = outcome === 'not_placed' ? 'reconciled_not_placed' : null;
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = ?, abort_reason = COALESCE(?, abort_reason), updated_at = ?
         WHERE id = ? AND state = 'unconfirmed'`,
        nextState,
        abortReason,
        timestamp,
        intentId,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  async abortToRevokingOrAborted(
    intentId: string,
    expectedStates: readonly PaymentIntentState[],
    reason: string,
    options: AbortIntentOptions = {},
  ): Promise<PaymentIntentRow | undefined> {
    if (expectedStates.length === 0) return undefined;
    const timestamp = (options.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const current = await this.get(intentId);
      if (!current || !expectedStates.includes(current.state)) return undefined;
      const externalId = options.externalRequestId ?? current.external_request_id;
      const nextState: PaymentIntentState = options.forceRevoking || externalId !== null ? 'revoking' : 'aborted';
      await revokeLinkedAuthorityInTx(this.db, current);
      const placeholders = expectedStates.map(() => '?').join(',');
      const result = await this.db.run(
        `UPDATE ${TABLE}
         SET state = ?,
             external_request_id = COALESCE(?, external_request_id),
             abort_reason = ?,
             updated_at = ?
         WHERE id = ? AND state IN (${placeholders})`,
        nextState,
        options.externalRequestId ?? null,
        reason,
        timestamp,
        intentId,
        ...expectedStates,
      );
      return result.changes ? this.get(intentId) : undefined;
    });
  }

  /**
   * Cancels only the payment intent (leaving the browser job live). In-flight intents record `cancel_requested = 1`
   * so their worker routes cleanly to `revoking`/`aborted` at the next boundary; waiting/ready intents transition
   * immediately and atomically revoke any linked live `SpendingAuthority`.
   */
  async requestIntentCancel(
    intentId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow | undefined> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => this.requestIntentCancelInTx(intentId, reason, timestamp));
  }

  async requestIntentCancelInTx(
    intentId: string,
    reason: string,
    timestamp: string = new Date().toISOString(),
  ): Promise<PaymentIntentRow | undefined> {
    const current = await this.get(intentId);
    if (!current) return undefined;
    if (current.state === 'creating' || current.state === 'issuing' || current.state === 'committing') {
      await this.db.run(
        `UPDATE ${TABLE}
         SET cancel_requested = 1, abort_reason = COALESCE(abort_reason, ?), updated_at = ?
         WHERE id = ? AND state IN ('creating','issuing','committing')`,
        reason,
        timestamp,
        intentId,
      );
      return this.get(intentId);
    }
    if (
      current.state === 'awaiting_approval' ||
      current.state === 'requires_action' ||
      current.state === 'approved_ready'
    ) {
      await revokeLinkedAuthorityInTx(this.db, current);
      const nextState: PaymentIntentState = current.external_request_id !== null ? 'revoking' : 'aborted';
      await this.db.run(
        `UPDATE ${TABLE}
         SET state = ?, cancel_requested = 1, abort_reason = ?, updated_at = ?
         WHERE id = ? AND state IN ('awaiting_approval','requires_action','approved_ready')`,
        nextState,
        reason,
        timestamp,
        intentId,
      );
      return this.get(intentId);
    }
    return undefined;
  }

  async cancelActiveIntentsForProvider(
    providerId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<PaymentIntentRow[]> {
    const timestamp = now.toISOString();
    return this.db.transaction(async () => {
      const active = await this.db.all<PaymentIntentRow>(
        `SELECT * FROM ${TABLE}
         WHERE provider_id = ? AND state IN (${ACTIVE_STATES_SQL})
         ORDER BY created_at ASC, id ASC`,
        providerId,
      );
      const updated: PaymentIntentRow[] = [];
      for (const row of active) {
        const next = await this.requestIntentCancelInTx(row.id, reason, timestamp);
        if (next) updated.push(next);
      }
      return updated;
    });
  }

  async cancelActiveIntentsForJobInTx(
    jobId: string,
    reason: string,
    timestamp: string = new Date().toISOString(),
  ): Promise<{ readonly hasInFlight: boolean; readonly intents: readonly PaymentIntentRow[] }> {
    const active = await this.db.all<PaymentIntentRow>(
      `SELECT * FROM ${TABLE}
       WHERE job_id = ? AND state IN (${ACTIVE_STATES_SQL})
       ORDER BY created_at ASC, id ASC`,
      jobId,
    );
    const updated: PaymentIntentRow[] = [];
    let hasInFlight = false;
    for (const row of active) {
      const next = await this.requestIntentCancelInTx(row.id, reason, timestamp);
      if (next) {
        updated.push(next);
        if (next.state === 'creating' || next.state === 'issuing' || next.state === 'committing') {
          hasInFlight = true;
        }
      }
    }
    return { hasInFlight, intents: updated };
  }

  async completeRevocation(intentId: string, now: Date = new Date()): Promise<PaymentIntentRow | undefined> {
    const result = await this.db.run(
      `UPDATE ${TABLE} SET state = 'aborted', updated_at = ? WHERE id = ? AND state = 'revoking'`,
      now.toISOString(),
      intentId,
    );
    return result.changes ? this.get(intentId) : undefined;
  }

  async markNotified(intentId: string, now: Date = new Date()): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE ${TABLE} SET notified_at = ? WHERE id = ? AND notified_at IS NULL`,
      now.toISOString(),
      intentId,
    );
    return result.changes > 0;
  }
}
