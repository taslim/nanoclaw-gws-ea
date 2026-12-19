import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { PendingApproval } from '../../types.js';

export type BrowserIdentityContext = 'guest' | 'assistant' | 'principal';
export type PersistentIdentityContext = 'assistant' | 'principal';

export const BROWSER_ACTION_EFFECTS = [
  'navigate',
  'fill',
  'choose',
  'accept_terms',
  'submit_unpaid',
  'guarantee',
  'book',
  'send',
  'pay_via_pay_tool',
] as const;

export type BrowserActionEffect = (typeof BROWSER_ACTION_EFFECTS)[number];

export type BrowserSpendMandate =
  | { readonly mode: 'none' }
  | { readonly mode: 'confirm_all' }
  | { readonly mode: 'up_to'; readonly currency: string; readonly maxMinor: number };

export interface BrowserTimeBounds {
  readonly startIso?: string;
  readonly endIso?: string;
  readonly timezone?: string;
}

export interface BrowserErrandMandate {
  readonly spend: BrowserSpendMandate;
  readonly effects: readonly BrowserActionEffect[];
  readonly timeBounds?: BrowserTimeBounds;
}

export type BrowserErrandController =
  | 'agent'
  | 'awaiting_decision'
  | 'principal_claiming'
  | 'principal'
  | 'principal_frozen'
  | 'principal_paused'
  | 'principal_interrupted'
  | 'reconciling'
  | 'completed'
  | 'cancelled';

export type ClaimReturnController = 'agent' | 'awaiting_decision' | 'reconciling';
export type BrowserEffectState = 'none' | 'unknown' | 'confirmed';
export type BrowserDecisionKind = 'decide' | 'judge_confirm' | 'takeover_prompt' | 'unknown_disposition';
export type BrowserDecisionStatus = 'open' | 'answered' | 'superseded' | 'withdrawn' | 'expired';

export interface BrowserErrandRow {
  readonly id: string;
  readonly thread_id: string;
  readonly browser_session_id: string | null;
  readonly source_agent_group_id: string;
  readonly matter_id: string | null;
  readonly title: string;
  readonly goal: string;
  readonly identity_context: BrowserIdentityContext;
  readonly mandate_json: string;
  readonly mandate_revision: number;
  readonly controller: BrowserErrandController;
  readonly claim_return_to: ClaimReturnController | null;
  readonly control_epoch: number;
  readonly private_mode: number;
  readonly principal_touched: number;
  readonly principal_touch_id: string | null;
  readonly pending_handback_epoch: number | null;
  readonly latest_confirmation_id: string | null;
  readonly reconciliation_required: number;
  readonly judge_in_flight: number;
  readonly input_draining: number;
  readonly effect_state: BrowserEffectState;
  readonly effect_attempt_id: string | null;
  readonly effect_proof_json: string | null;
  readonly principal_profile_lease: PersistentIdentityContext | null;
  readonly waiting_for_profile: number;
  readonly hold_expires_at: string | null;
  readonly current_url: string | null;
  readonly open_tabs_json: string;
  readonly latest_report_json: string | null;
  readonly latest_facts_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Only a possible submission from this grant can be disclaimed during handback. */
export function currentPrincipalTouch(errand: BrowserErrandRow): string | null {
  return errand.effect_state === 'unknown' && errand.principal_touch_id === errand.effect_attempt_id
    ? errand.effect_attempt_id
    : null;
}

export interface BrowserErrandEventRow {
  readonly id: string;
  readonly errand_id: string;
  readonly control_epoch: number;
  readonly kind: string;
  readonly actor: string;
  readonly payload_json: string;
  readonly created_at: string;
}

export interface BrowserDecisionRow {
  readonly id: string;
  readonly errand_id: string;
  readonly control_epoch: number;
  readonly mandate_revision: number;
  readonly kind: BrowserDecisionKind;
  readonly status: BrowserDecisionStatus;
  readonly approval_id: string | null;
  readonly prompt_json: string;
  readonly binding_json: string | null;
  readonly answer_json: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly wake_delivered_at: string | null;
}

const APPROVED_DECISION_CHOICES = new Set([
  'approve',
  'approved',
  'confirm',
  'confirmed',
  'allow',
  'allowed',
  'yes',
  'accept',
  'accepted',
  'proceed',
]);

export function approvedDecisionAnswer(answerJson: string | null): Record<string, unknown> | undefined {
  if (!answerJson) return undefined;
  try {
    const parsed: unknown = JSON.parse(answerJson);
    if (!isRecord(parsed) || typeof parsed.consumed_at === 'string') return undefined;
    if (typeof parsed.customText === 'string' && parsed.customText.trim().length > 0) return undefined;
    if (typeof parsed.choice !== 'string') return undefined;
    return APPROVED_DECISION_CHOICES.has(parsed.choice.trim().toLowerCase()) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// Older confirmations stored a deadline only inside the one-use grant. Neither
// an absent row deadline nor a later one can extend that grant's lifetime.
export function decisionDeadline(
  row: Pick<BrowserDecisionRow, 'kind' | 'binding_json' | 'expires_at' | 'created_at'>,
): string | null {
  if (row.kind !== 'judge_confirm' || row.binding_json === null) return row.expires_at;
  const invalidDeadline = row.expires_at !== null && row.expires_at < row.created_at ? row.expires_at : row.created_at;
  let binding: unknown;
  try {
    binding = JSON.parse(row.binding_json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return invalidDeadline;
  }
  const bound = isRecord(binding) && typeof binding.expires_at === 'string' ? Date.parse(binding.expires_at) : NaN;
  const deadline = row.expires_at === null ? bound : Math.min(bound, Date.parse(row.expires_at));
  return Number.isFinite(deadline) ? new Date(deadline).toISOString() : invalidDeadline;
}

export function decisionExpired(row: BrowserDecisionRow, nowMs: number): boolean {
  const deadline = decisionDeadline(row);
  return deadline !== null && !(Date.parse(deadline) > nowMs);
}

export type ValidationErrorCode =
  | 'invalid_mandate'
  | 'forbidden_identity_context'
  | 'forbidden_spend_mode'
  | 'forbidden_owner'
  | 'immutable_identity_context'
  | 'not_found'
  | 'errand_terminal';

export type CancelErrandErrorCode = ValidationErrorCode | 'stale_epoch' | 'invalid_state';

export type RecordIndependentEffectProofResult =
  | {
      readonly ok: true;
      readonly errand: BrowserErrandRow;
      readonly withdrawnSettleApprovals?: readonly PendingApproval[];
    }
  | { readonly ok: false; readonly reason: 'not_found' | 'stale_epoch' | 'stale_attempt' | 'invalid_state' };

export type DisposeUnknownEffectResult =
  | {
      readonly ok: true;
      readonly errand: BrowserErrandRow;
      readonly releasedWaitingErrandIds: readonly string[];
      readonly withdrawnSettleApprovals?: readonly PendingApproval[];
    }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' | 'stale_epoch' | 'stale_attempt' };

export interface CreateErrandInput {
  readonly id?: string;
  readonly threadId: string;
  readonly browserSessionId?: string | null;
  readonly sourceAgentGroupId: string;
  readonly isMainDelegator: boolean;
  readonly matterId?: string | null;
  readonly title: string;
  readonly goal: string;
  readonly identityContext: BrowserIdentityContext;
  readonly mandate: BrowserErrandMandate;
  readonly now?: Date;
}

export type CreateErrandResult =
  | { readonly ok: true; readonly errand: BrowserErrandRow }
  | { readonly ok: false; readonly code: ValidationErrorCode; readonly message: string };

export interface AmendMandateInput {
  readonly errandId: string;
  readonly callerAgentGroupId: string;
  readonly isMainDelegator: boolean;
  readonly isPrincipal?: boolean;
  readonly requestedIdentityContext?: BrowserIdentityContext;
  readonly mandate?: BrowserErrandMandate;
  readonly goal?: string;
  readonly title?: string;
  readonly now?: Date;
}

export type AmendMandateResult =
  | {
      readonly ok: true;
      readonly errand: BrowserErrandRow;
      readonly revokedIntentIds: readonly string[];
      readonly supersededDecisionIds: readonly string[];
      readonly cancelledWatchIds: readonly string[];
    }
  | { readonly ok: false; readonly code: ValidationErrorCode; readonly message: string };

export type AdmitActor = 'agent' | 'watch' | 'principal' | 'payment_commit';
export type AdmitEffect = BrowserActionEffect | 'observe' | 'wake';

/** `changed` sent nothing. `uncertain` may have. */
export type InputOutcome = 'activated' | 'changed' | 'uncertain';

export interface ApprovedInputRequest {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly mandateRevision: number;
  readonly decisionId: string;
  readonly effect: BrowserActionEffect;
}

// The host owns the live dispatch. A restart drops only this exclusion,
// leaving the durable unknown attempt available for explicit settlement.
const dispatchingInputs = new Set<string>();

export interface AdmitRequest {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly actor: AdmitActor;
  readonly effect: AdmitEffect;
  readonly confirmedByPrincipal?: boolean;
  /** Opening an address submits nothing, so it may look for an earlier submission's outcome. */
  readonly opensAddress?: boolean;
}

export type AdmitDenialReason =
  | 'not_found'
  | 'errand_terminal'
  | 'stale_epoch'
  | 'not_agent_controlled'
  | 'not_principal_controlled'
  | 'reconciliation_required'
  | 'waiting_for_profile'
  | 'effect_outcome_unknown'
  | 'spend_forbidden'
  | 'effect_forbidden'
  | 'principal_confirmation_required';

export type AdmitResult =
  | { readonly admitted: true; readonly errand: BrowserErrandRow; readonly mandate: BrowserErrandMandate }
  | {
      readonly admitted: false;
      readonly reason: 'principal_confirmation_required';
      readonly errand: BrowserErrandRow;
      readonly mandate: BrowserErrandMandate;
      readonly controller: BrowserErrandController;
    }
  | {
      readonly admitted: false;
      readonly reason: Exclude<AdmitDenialReason, 'principal_confirmation_required'>;
      readonly currentEpoch?: number;
      readonly controller?: BrowserErrandController;
      readonly leaseHolderErrandId?: string;
    };

export type TransitionResult =
  | { readonly ok: true; readonly errand: BrowserErrandRow }
  | {
      readonly ok: false;
      readonly reason:
        | 'not_found'
        | 'invalid_state'
        | 'stale_epoch'
        | 'judge_in_flight'
        | 'input_draining'
        | 'active_pre_press_payment'
        | 'profile_leased_by_other';
      readonly intentId?: string;
      readonly leaseHolderErrandId?: string;
    };

export type HandbackResult =
  | { readonly ok: true; readonly errand: BrowserErrandRow; readonly releasedWaitingErrandIds: readonly string[] }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' | 'stale_epoch' };

export interface OpenDecisionInput {
  readonly id?: string;
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly expectedMandateRevision?: number;
  readonly kind: BrowserDecisionKind;
  readonly approvalId?: string | null;
  readonly prompt: Record<string, unknown>;
  readonly binding?: Record<string, unknown> | null;
  readonly expiresAt?: string | null;
  readonly now?: Date;
}

export type OpenDecisionResult =
  | { readonly ok: true; readonly errand: BrowserErrandRow; readonly decision: BrowserDecisionRow }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' | 'stale_epoch' | 'decision_already_open' };

export interface AnswerDecisionInput {
  readonly errandId: string;
  readonly decisionId: string;
  readonly expectedEpoch: number;
  readonly answer: Record<string, unknown>;
  readonly now?: Date;
}

export type AnswerDecisionResult =
  | { readonly ok: true; readonly errand: BrowserErrandRow; readonly decision: BrowserDecisionRow }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' | 'stale_epoch' | 'decision_not_open' };

export type ReconciliationOutcome =
  | { readonly kind: 'confirmed'; readonly proof: Record<string, unknown> }
  | { readonly kind: 'no_confirmation_visible' };

export interface ConfirmPrincipalControlOptions {
  readonly scopedPostPress3ds?: boolean;
  readonly holdTtlMs?: number;
  readonly now?: Date;
}

const DEFAULT_HOLD_TTL_MS = 2 * 60 * 60 * 1000;
const ISO_CURRENCY = /^[A-Z]{3}$/u;
const VALID_EFFECTS = new Set<string>(BROWSER_ACTION_EFFECTS);
const SPEND_LOCKED_EFFECTS = new Set<AdmitEffect>(['pay_via_pay_tool', 'submit_unpaid', 'guarantee', 'accept_terms']);
const UNKNOWN_BLOCKED_EFFECTS = new Set<AdmitEffect>([
  'pay_via_pay_tool',
  'book',
  'guarantee',
  'submit_unpaid',
  'send',
  'accept_terms',
]);
const PRINCIPAL_COMMIT_EFFECTS = new Set<AdmitEffect>(['book', 'submit_unpaid', 'guarantee', 'send']);
export const PRE_PRESS_PAYMENT_INTENT_STATES = [
  'creating',
  'awaiting_approval',
  'requires_action',
  'approved_ready',
  'issuing',
] as const;
export const REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES = [...PRE_PRESS_PAYMENT_INTENT_STATES, 'revoking'] as const;
export const PRE_PRESS_PAYMENT_INTENT_STATES_SQL = PRE_PRESS_PAYMENT_INTENT_STATES.map((state) => `'${state}'`).join(
  ',',
);
export const REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES_SQL = REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES.map(
  (state) => `'${state}'`,
).join(',');
export const REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATE_SET: ReadonlySet<string> = new Set(
  REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES,
);
const ALL_ACTIVE_PAYMENT_STATES_SQL = `${PRE_PRESS_PAYMENT_INTENT_STATES_SQL},'committing'`;
const TERMINAL_CONTROLLERS = new Set<BrowserErrandController>(['completed', 'cancelled']);
const CLAIMABLE_CONTROLLERS = new Set<ClaimReturnController>(['agent', 'awaiting_decision', 'reconciling']);
export const PRINCIPAL_HOLD_CONTROLLERS: ReadonlySet<BrowserErrandController> = new Set<BrowserErrandController>([
  'principal',
  'principal_frozen',
  'principal_paused',
  'principal_interrupted',
]);

export function hasCancelRequested(latestFactsJson: string | null): boolean {
  if (!latestFactsJson) return false;
  try {
    const parsed: unknown = JSON.parse(latestFactsJson);
    return isRecord(parsed) && parsed.cancel_requested === true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function hasErrandCredentialFilled(latestFactsJson: string | null): boolean {
  if (!latestFactsJson) return false;
  try {
    const parsed: unknown = JSON.parse(latestFactsJson);
    return isRecord(parsed) && parsed.credential_filled === true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/**
 * Merges incoming report facts with existing errand facts while keeping
 * host-owned lifecycle flags (`cancel_requested`, `credential_filled`)
 * strictly host-controlled (stripped from incoming facts and preserved
 * only when already set on the existing row).
 */
export function mergeErrandFactsJson(
  existingFactsJson: string | null,
  incomingFactsJson: string | null | undefined,
): string | null {
  if (incomingFactsJson == null) return existingFactsJson;
  const keepCancelRequested = hasCancelRequested(existingFactsJson);
  const keepCredentialFilled = hasErrandCredentialFilled(existingFactsJson);
  try {
    const parsed: unknown = JSON.parse(incomingFactsJson);
    if (!isRecord(parsed)) return existingFactsJson;
    const merged: Record<string, unknown> = { ...parsed };
    delete merged.cancel_requested;
    delete merged.credential_filled;
    if (keepCancelRequested) merged.cancel_requested = true;
    if (keepCredentialFilled) merged.credential_filled = true;
    return JSON.stringify(merged);
  } catch (error) {
    if (error instanceof SyntaxError) return existingFactsJson;
    throw error;
  }
}

export function isPersistentIdentityContext(context: BrowserIdentityContext): context is PersistentIdentityContext {
  return context === 'assistant' || context === 'principal';
}

export function validateBrowserErrandMandate(
  mandate: BrowserErrandMandate,
): { readonly ok: true; readonly normalized: BrowserErrandMandate } | { readonly ok: false; readonly message: string } {
  const { spend, effects, timeBounds } = mandate;
  let normalizedSpend: BrowserSpendMandate;
  switch (spend.mode) {
    case 'none':
    case 'confirm_all':
      normalizedSpend = { mode: spend.mode };
      break;
    case 'up_to':
      if (!ISO_CURRENCY.test(spend.currency)) {
        return { ok: false, message: 'Spend cap currency must be a 3-letter uppercase ISO code' };
      }
      if (!Number.isInteger(spend.maxMinor) || spend.maxMinor < 0) {
        return { ok: false, message: 'Spend cap maxMinor must be a non-negative integer' };
      }
      normalizedSpend = { mode: 'up_to', currency: spend.currency, maxMinor: spend.maxMinor };
      break;
    default: {
      const unreachable: never = spend;
      return { ok: false, message: `Unsupported spend mode: ${String(unreachable)}` };
    }
  }
  if (!Array.isArray(effects) || effects.length === 0) {
    return { ok: false, message: 'Mandate effects must declare at least one allowed action effect' };
  }
  const dedupedEffects: BrowserActionEffect[] = [];
  const seen = new Set<string>();
  for (const effect of effects) {
    if (!VALID_EFFECTS.has(effect)) {
      return { ok: false, message: `Unknown browser action effect: ${String(effect)}` };
    }
    if (!seen.has(effect)) {
      seen.add(effect);
      dedupedEffects.push(effect);
    }
  }
  return {
    ok: true,
    normalized: timeBounds
      ? { spend: normalizedSpend, effects: dedupedEffects, timeBounds }
      : { spend: normalizedSpend, effects: dedupedEffects },
  };
}

export function validateDelegatorPrivilege(input: {
  readonly isMainDelegator: boolean;
  readonly identityContext: BrowserIdentityContext;
  readonly spend: BrowserSpendMandate;
}): { readonly ok: true } | { readonly ok: false; readonly code: ValidationErrorCode; readonly message: string } {
  if (input.isMainDelegator) return { ok: true };
  if (input.identityContext === 'principal') {
    return {
      ok: false,
      code: 'forbidden_identity_context',
      message: 'Non-main browser delegates cannot start or amend errands in principal context',
    };
  }
  if (input.spend.mode === 'up_to') {
    return {
      ok: false,
      code: 'forbidden_spend_mode',
      message: 'Non-main browser delegates cannot request autonomous up_to spending mandates',
    };
  }
  return { ok: true };
}

export function parseErrandMandate(raw: string): BrowserErrandMandate {
  return JSON.parse(raw) as BrowserErrandMandate;
}

function isSpendTightened(previous: BrowserSpendMandate, next: BrowserSpendMandate): boolean {
  if (next.mode === 'none') return previous.mode !== 'none';
  if (next.mode === 'confirm_all') return previous.mode === 'up_to';
  return previous.mode === 'up_to' && (next.currency !== previous.currency || next.maxMinor < previous.maxMinor);
}

function isTimeBoundsNarrowed(
  previous: BrowserErrandMandate['timeBounds'],
  next: BrowserErrandMandate['timeBounds'],
): boolean {
  if (!next) return false;
  if (!previous) return Boolean(next.startIso || next.endIso);
  if (next.startIso) {
    if (!previous.startIso || Date.parse(next.startIso) > Date.parse(previous.startIso)) return true;
  }
  if (next.endIso) {
    if (!previous.endIso || Date.parse(next.endIso) < Date.parse(previous.endIso)) return true;
  }
  return false;
}

async function appendEvent(
  db: DbDriver,
  errandId: string,
  controlEpoch: number,
  kind: string,
  actor: string,
  payload: Record<string, unknown>,
  at: string,
): Promise<void> {
  await db.run(
    'INSERT INTO gws_ea_browser_errand_events (id, errand_id, control_epoch, kind, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    `ev-${randomUUID()}`,
    errandId,
    controlEpoch,
    kind,
    actor,
    JSON.stringify(payload),
    at,
  );
}

export interface DecisionWakeCursor {
  readonly decidedAt: string | null;
  readonly id: string;
}

export interface ErrandSweepCursor {
  readonly updatedAt: string;
  readonly id: string;
}

export interface ExpiredDecisionResult {
  readonly errand: BrowserErrandRow;
  readonly decision: BrowserDecisionRow;
}

export async function resolveErrandJobIds(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
): Promise<readonly string[]> {
  const ids = new Set<string>([errand.id, errand.thread_id]);
  if (await db.hasTable('gws_ea_browser_jobs')) {
    const job = await db.get<{ id: string }>(
      'SELECT id FROM gws_ea_browser_jobs WHERE id = ? OR thread_id = ? LIMIT 1',
      errand.id,
      errand.thread_id,
    );
    if (job) ids.add(job.id);
  }
  return [...ids];
}

async function hasUnresolvedWatchClaim(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_watch_claims'))) return false;
  const jobIds = await resolveErrandJobIds(db, errand);
  const placeholders = jobIds.map(() => '?').join(', ');
  const row = await db.get<{ watch_id: string }>(
    `SELECT watch_id FROM gws_ea_browser_watch_claims
     WHERE errand_id IN (${placeholders}) AND state IN ('committing', 'unknown')
     LIMIT 1`,
    ...jobIds,
  );
  return row !== undefined;
}

async function hasUnknownOutcomePaymentIntent(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return false;
  const jobIds = await resolveErrandJobIds(db, errand);
  const placeholders = jobIds.map(() => '?').join(', ');
  const row = await db.get<{ id: string }>(
    `SELECT id FROM gws_ea_browser_payment_intents
     WHERE job_id IN (${placeholders}) AND state IN ('committing', 'unconfirmed')
     LIMIT 1`,
    ...jobIds,
  );
  return row !== undefined;
}

async function hasUnresolvedPaymentIntent(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
  scope: 'unresolved' | 'all_active' = 'unresolved',
): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return false;
  const jobIds = await resolveErrandJobIds(db, errand);
  const placeholders = jobIds.map(() => '?').join(', ');
  const states = scope === 'all_active' ? REVOCABLE_PRE_PRESS_PAYMENT_INTENT_STATES_SQL : "'revoking'";
  const row = await db.get<{ id: string }>(
    `SELECT id FROM gws_ea_browser_payment_intents
     WHERE job_id IN (${placeholders}) AND state IN ('committing', 'unconfirmed', ${states})
     LIMIT 1`,
    ...jobIds,
  );
  return row !== undefined;
}

async function settleUnknownWatchClaimInTx(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
  nextState: 'available' | 'booked',
  at: string,
  match: { readonly attemptId?: string | null; readonly watchId?: string | null },
): Promise<void> {
  if (!(await db.hasTable('gws_ea_browser_watch_claims'))) return;
  const attemptId = match.attemptId?.trim() || undefined;
  const watchId = match.watchId?.trim() || undefined;
  if (!attemptId && !watchId) return;
  const jobIds = await resolveErrandJobIds(db, errand);
  const placeholders = jobIds.map(() => '?').join(', ');
  const matchClauses: string[] = [];
  const matchParams: unknown[] = [];
  if (attemptId) {
    matchClauses.push('attempt_id = ?');
    matchParams.push(attemptId);
  }
  if (watchId) {
    matchClauses.push('watch_id = ?');
    matchParams.push(watchId);
  }
  await db.run(
    `UPDATE gws_ea_browser_watch_claims
     SET state = ?, updated_at = ?
     WHERE errand_id IN (${placeholders}) AND state = 'unknown' AND (${matchClauses.join(' AND ')})`,
    nextState,
    at,
    ...jobIds,
    ...matchParams,
  );
}

async function findWaitingErrandsForProfile(
  db: DbDriver,
  context: PersistentIdentityContext | null,
  at: string,
): Promise<string[]> {
  if (context === null) return [];
  // Clear stale waiting flags on already-terminal errands while preserving active waiters until wake delivery is acknowledged.
  await db.run(
    `UPDATE gws_ea_browser_errands
     SET waiting_for_profile = 0, updated_at = ?
     WHERE identity_context = ? AND waiting_for_profile = 1
       AND controller IN ('completed','cancelled')`,
    at,
    context,
  );
  const waiting = await db.all<{ id: string }>(
    `SELECT id FROM gws_ea_browser_errands
     WHERE identity_context = ? AND waiting_for_profile = 1 AND controller NOT IN ('completed','cancelled')
     ORDER BY updated_at ASC, id ASC`,
    context,
  );
  return waiting.map((row) => row.id);
}

const SETTLE_HOLD_APPROVAL_ACTION_NAME = 'browser_settle_hold';

async function detachSettleHoldApprovalsInTx(
  db: DbDriver,
  errandId: string,
  options?: { readonly excludeAttemptId?: string },
): Promise<PendingApproval[]> {
  if (!(await db.hasTable('pending_approvals'))) return [];
  const rows = await db.all<PendingApproval>(
    "SELECT * FROM pending_approvals WHERE action = ? AND status = 'pending'",
    SETTLE_HOLD_APPROVAL_ACTION_NAME,
  );
  const detached: PendingApproval[] = [];
  for (const row of rows) {
    let matches = false;
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (isRecord(parsed) && parsed.errandId === errandId) {
        matches =
          options?.excludeAttemptId === undefined ||
          typeof parsed.effectAttemptId !== 'string' ||
          parsed.effectAttemptId !== options.excludeAttemptId;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!matches) continue;
    const deleted = await db.run(
      "DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'pending'",
      row.approval_id,
    );
    if (deleted.changes > 0) detached.push(row);
  }
  return detached;
}

async function closeOpenDecisions(
  db: DbDriver,
  errandId: string,
  status: 'superseded' | 'withdrawn',
  at: string,
): Promise<string[]> {
  const open = await db.all<{ id: string }>(
    "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open'",
    errandId,
  );
  if (open.length > 0) {
    await db.run(
      "UPDATE gws_ea_browser_decisions SET status = ?, decided_at = ? WHERE errand_id = ? AND status = 'open'",
      status,
      at,
      errandId,
    );
  }
  return open.map((row) => row.id);
}

async function revokePrePressIntents(
  db: DbDriver,
  jobIds: readonly string[],
  abortReason: string,
  at: string,
): Promise<string[]> {
  if (jobIds.length === 0 || !(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  const placeholders = jobIds.map(() => '?').join(', ');
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM gws_ea_browser_payment_intents WHERE job_id IN (${placeholders}) AND state IN (${PRE_PRESS_PAYMENT_INTENT_STATES_SQL})`,
    ...jobIds,
  );
  if (rows.length > 0) {
    await db.run(
      `UPDATE gws_ea_browser_payment_intents
       SET state = 'revoking', cancel_requested = 1, abort_reason = ?, updated_at = ?
       WHERE job_id IN (${placeholders}) AND state IN (${PRE_PRESS_PAYMENT_INTENT_STATES_SQL})`,
      abortReason,
      at,
      ...jobIds,
    );
  }
  return rows.map((row) => row.id);
}

function shouldCancelWatchForMandate(
  row: { bounds_json: string; on_match?: string },
  nextMandate: BrowserErrandMandate,
): boolean {
  if (row.on_match === 'wake_to_confirm') return false;
  if (!nextMandate.effects.includes('book') && !nextMandate.effects.includes('pay_via_pay_tool')) return true;
  const nextSpend = nextMandate.spend;
  if (nextSpend.mode === 'none') return true;
  let maxTotalMinor = 0;
  let watchCurrency = '';
  try {
    const parsed = JSON.parse(row.bounds_json) as { financial?: { maxTotalMinor?: number; currency?: string } };
    maxTotalMinor = parsed.financial?.maxTotalMinor ?? 0;
    watchCurrency = (parsed.financial?.currency ?? '').toUpperCase();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (maxTotalMinor <= 0) return !nextMandate.effects.includes('book');
  if (!nextMandate.effects.includes('pay_via_pay_tool')) return true;
  if (nextSpend.mode === 'confirm_all') return true;
  return watchCurrency !== nextSpend.currency.toUpperCase() || maxTotalMinor > nextSpend.maxMinor;
}

export class ErrandControlCoordinator {
  constructor(readonly db: DbDriver = getDb()) {}

  isDispatchingInput(attemptId: string | null): boolean {
    return attemptId !== null && dispatchingInputs.has(attemptId);
  }

  getErrand(id: string): Promise<BrowserErrandRow | undefined> {
    return this.db.get<BrowserErrandRow>('SELECT * FROM gws_ea_browser_errands WHERE id = ?', id);
  }

  getErrandByThread(threadId: string): Promise<BrowserErrandRow | undefined> {
    return this.db.get<BrowserErrandRow>('SELECT * FROM gws_ea_browser_errands WHERE thread_id = ?', threadId);
  }

  listErrands(limit = 50): Promise<BrowserErrandRow[]> {
    return this.db.all<BrowserErrandRow>(
      'SELECT * FROM gws_ea_browser_errands ORDER BY updated_at DESC, id DESC LIMIT ?',
      limit,
    );
  }

  listExpiredPrincipalHolds(now: Date = new Date()): Promise<BrowserErrandRow[]> {
    return this.db.all<BrowserErrandRow>(
      `SELECT * FROM gws_ea_browser_errands
       WHERE controller IN ('principal_frozen', 'principal_paused') AND hold_expires_at IS NOT NULL AND hold_expires_at <= ?`,
      now.toISOString(),
    );
  }

  listPendingTerminalTeardowns(limit = 50, after?: ErrandSweepCursor): Promise<BrowserErrandRow[]> {
    if (after) {
      return this.db.all<BrowserErrandRow>(
        `SELECT * FROM gws_ea_browser_errands
         WHERE controller IN ('completed', 'cancelled') AND input_draining = 1
           AND (updated_at > ? OR (updated_at = ? AND id > ?))
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`,
        after.updatedAt,
        after.updatedAt,
        after.id,
        limit,
      );
    }
    return this.db.all<BrowserErrandRow>(
      `SELECT * FROM gws_ea_browser_errands
       WHERE controller IN ('completed', 'cancelled') AND input_draining = 1
       ORDER BY updated_at ASC, id ASC
       LIMIT ?`,
      limit,
    );
  }

  /** Lists non-terminal errands still marked waiting_for_profile whose profile currently has no active lease holder. */
  listUnblockedProfileWaiters(limit = 50, after?: ErrandSweepCursor): Promise<BrowserErrandRow[]> {
    if (after) {
      return this.db.all<BrowserErrandRow>(
        `SELECT e.* FROM gws_ea_browser_errands AS e
         WHERE e.waiting_for_profile = 1
           AND e.controller NOT IN ('completed', 'cancelled')
           AND NOT EXISTS (
             SELECT 1 FROM gws_ea_browser_errands AS holder
             WHERE holder.principal_profile_lease = e.identity_context
               AND holder.id <> e.id
           )
           AND (e.updated_at > ? OR (e.updated_at = ? AND e.id > ?))
         ORDER BY e.updated_at ASC, e.id ASC
         LIMIT ?`,
        after.updatedAt,
        after.updatedAt,
        after.id,
        limit,
      );
    }
    return this.db.all<BrowserErrandRow>(
      `SELECT e.* FROM gws_ea_browser_errands AS e
       WHERE e.waiting_for_profile = 1
         AND e.controller NOT IN ('completed', 'cancelled')
         AND NOT EXISTS (
           SELECT 1 FROM gws_ea_browser_errands AS holder
           WHERE holder.principal_profile_lease = e.identity_context
             AND holder.id <> e.id
         )
       ORDER BY e.updated_at ASC, e.id ASC
       LIMIT ?`,
      limit,
    );
  }

  /** Clears waiting_for_profile after wake delivery succeeds, preserving the flag if another errand has re-leased the profile. */
  async acknowledgeProfileWaitersWoken(errandIds: readonly string[], now: Date = new Date()): Promise<void> {
    if (errandIds.length === 0) return;
    const uniqueIds = [...new Set(errandIds)];
    const placeholders = uniqueIds.map(() => '?').join(', ');
    await this.db.run(
      `UPDATE gws_ea_browser_errands
       SET waiting_for_profile = 0, updated_at = ?
       WHERE id IN (${placeholders})
         AND waiting_for_profile = 1
         AND NOT EXISTS (
           SELECT 1 FROM gws_ea_browser_errands AS holder
           WHERE holder.principal_profile_lease = gws_ea_browser_errands.identity_context
             AND holder.id <> gws_ea_browser_errands.id
         )`,
      now.toISOString(),
      ...uniqueIds,
    );
  }

  async updateErrandLocation(
    errandId: string,
    input: { readonly currentUrl?: string | null; readonly openTabsJson?: string; readonly now?: Date },
  ): Promise<void> {
    const sets = ['updated_at = ?'];
    const params: unknown[] = [(input.now ?? new Date()).toISOString()];
    if (input.currentUrl !== undefined) {
      sets.push('current_url = ?');
      params.push(input.currentUrl);
    }
    if (input.openTabsJson !== undefined) {
      sets.push('open_tabs_json = ?');
      params.push(input.openTabsJson);
    }
    params.push(errandId);
    await this.db.run(`UPDATE gws_ea_browser_errands SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }

  listEvents(errandId: string): Promise<BrowserErrandEventRow[]> {
    return this.db.all<BrowserErrandEventRow>(
      'SELECT * FROM gws_ea_browser_errand_events WHERE errand_id = ? ORDER BY created_at ASC, id ASC',
      errandId,
    );
  }

  getDecision(decisionId: string): Promise<BrowserDecisionRow | undefined> {
    return this.db.get<BrowserDecisionRow>('SELECT * FROM gws_ea_browser_decisions WHERE id = ?', decisionId);
  }

  getOpenDecision(errandId: string): Promise<BrowserDecisionRow | undefined> {
    return this.db.get<BrowserDecisionRow>(
      "SELECT * FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' LIMIT 1",
      errandId,
    );
  }

  async markDecisionWakeDelivered(decisionId: string, now: Date = new Date()): Promise<void> {
    await this.db.run(
      `UPDATE gws_ea_browser_decisions
       SET wake_delivered_at = ?
       WHERE id = ? AND status IN ('answered', 'expired') AND wake_delivered_at IS NULL`,
      now.toISOString(),
      decisionId,
    );
  }

  listUndeliveredAnsweredDecisions(limit = 50, after?: DecisionWakeCursor): Promise<BrowserDecisionRow[]> {
    if (after) {
      const afterDecidedAt = after.decidedAt ?? '';
      return this.db.all<BrowserDecisionRow>(
        `SELECT * FROM gws_ea_browser_decisions
         WHERE status = 'answered' AND wake_delivered_at IS NULL
           AND (COALESCE(decided_at, '') > ? OR (COALESCE(decided_at, '') = ? AND id > ?))
         ORDER BY COALESCE(decided_at, '') ASC, id ASC
         LIMIT ?`,
        afterDecidedAt,
        afterDecidedAt,
        after.id,
        limit,
      );
    }
    return this.db.all<BrowserDecisionRow>(
      `SELECT * FROM gws_ea_browser_decisions
       WHERE status = 'answered' AND wake_delivered_at IS NULL
       ORDER BY COALESCE(decided_at, '') ASC, id ASC
       LIMIT ?`,
      limit,
    );
  }

  listUndeliveredDecisionWakes(limit = 50, after?: DecisionWakeCursor): Promise<BrowserDecisionRow[]> {
    if (after) {
      const afterDecidedAt = after.decidedAt ?? '';
      return this.db.all<BrowserDecisionRow>(
        `SELECT * FROM gws_ea_browser_decisions
         WHERE status IN ('answered', 'expired') AND wake_delivered_at IS NULL
           AND (COALESCE(decided_at, '') > ? OR (COALESCE(decided_at, '') = ? AND id > ?))
         ORDER BY COALESCE(decided_at, '') ASC, id ASC
         LIMIT ?`,
        afterDecidedAt,
        afterDecidedAt,
        after.id,
        limit,
      );
    }
    return this.db.all<BrowserDecisionRow>(
      `SELECT * FROM gws_ea_browser_decisions
       WHERE status IN ('answered', 'expired') AND wake_delivered_at IS NULL
       ORDER BY COALESCE(decided_at, '') ASC, id ASC
       LIMIT ?`,
      limit,
    );
  }

  async expireOpenDecisions(now: Date = new Date()): Promise<ExpiredDecisionResult[]> {
    const nowMs = now.getTime();
    const at = now.toISOString();
    const candidates = await this.db.all<
      Pick<BrowserDecisionRow, 'id' | 'kind' | 'binding_json' | 'expires_at' | 'created_at'>
    >(
      `SELECT id, kind, binding_json, expires_at, created_at FROM gws_ea_browser_decisions
       WHERE status = 'open' AND (expires_at IS NOT NULL OR kind = 'judge_confirm')
       ORDER BY created_at ASC, id ASC`,
    );
    const expired: ExpiredDecisionResult[] = [];
    for (const candidate of candidates) {
      const deadline = decisionDeadline(candidate);
      if (deadline === null) continue;
      if (deadline !== candidate.expires_at) {
        await this.db.run(
          "UPDATE gws_ea_browser_decisions SET expires_at = ? WHERE id = ? AND status = 'open'",
          deadline,
          candidate.id,
        );
      }
      if (Date.parse(deadline) > nowMs) continue;
      const result = await this.expireSingleOpenDecision(candidate.id, nowMs, at, true);
      if (result) expired.push(result);
    }
    return expired;
  }

  async expireDecisionByApprovalId(
    approvalId: string,
    now: Date = new Date(),
  ): Promise<ExpiredDecisionResult | undefined> {
    const decision = await this.db.get<BrowserDecisionRow>(
      "SELECT * FROM gws_ea_browser_decisions WHERE approval_id = ? AND status = 'open' LIMIT 1",
      approvalId,
    );
    if (!decision) return undefined;
    return this.expireSingleOpenDecision(decision.id, now.getTime(), now.toISOString(), false);
  }

  private expireSingleOpenDecision(
    decisionId: string,
    nowMs: number,
    at: string,
    requireDeadlinePassed: boolean,
  ): Promise<ExpiredDecisionResult | undefined> {
    return this.db.transaction(async () => {
      const decision = await this.db.get<BrowserDecisionRow>(
        "SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND status = 'open'",
        decisionId,
      );
      if (!decision) return undefined;
      if (requireDeadlinePassed && !decisionExpired(decision, nowMs)) {
        return undefined;
      }
      const errand = await this.getErrand(decision.errand_id);
      if (!errand) return undefined;

      const updatedDecisionRow = await this.db.run(
        `UPDATE gws_ea_browser_decisions
         SET status = 'expired', decided_at = ?, wake_delivered_at = NULL
         WHERE id = ? AND status = 'open'`,
        at,
        decision.id,
      );
      if (updatedDecisionRow.changes === 0) return undefined;

      if (errand.controller === 'awaiting_decision') {
        await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET controller = 'agent', updated_at = ?
           WHERE id = ? AND controller = 'awaiting_decision'`,
          at,
          errand.id,
        );
      } else if (errand.controller === 'principal_claiming' && errand.claim_return_to === 'awaiting_decision') {
        await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET claim_return_to = 'agent', updated_at = ?
           WHERE id = ? AND controller = 'principal_claiming' AND claim_return_to = 'awaiting_decision'`,
          at,
          errand.id,
        );
      }

      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'decision_expired',
        'host',
        { decision_id: decision.id },
        at,
      );

      const updatedErrand = await this.getErrand(errand.id);
      const updatedDecision = await this.getDecision(decision.id);
      if (!updatedErrand || !updatedDecision) return undefined;
      return { errand: updatedErrand, decision: updatedDecision };
    });
  }

  private async mustGetErrand(id: string, op: string): Promise<BrowserErrandRow> {
    const row = await this.getErrand(id);
    if (!row) throw new Error(`Errand ${id} missing after ${op}`);
    return row;
  }

  private simpleTransition(
    errandId: string,
    expectedEpoch: number,
    from: BrowserErrandController,
    to: BrowserErrandController,
    eventKind: string,
    actor: string,
    now: Date,
    requireUnexpiredHold = false,
  ): Promise<TransitionResult> {
    const nowMs = now.getTime();
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== from) return { ok: false, reason: 'invalid_state' };
      if (requireUnexpiredHold && errand.hold_expires_at !== null && !(Date.parse(errand.hold_expires_at) > nowMs)) {
        return { ok: false, reason: 'invalid_state' };
      }
      const nextEpoch = expectedEpoch + 1;
      const changed = await this.db.run(
        'UPDATE gws_ea_browser_errands SET controller = ?, control_epoch = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = ?',
        to,
        nextEpoch,
        at,
        errand.id,
        expectedEpoch,
        from,
      );
      if (changed.changes !== 1) return { ok: false, reason: 'stale_epoch' };
      await appendEvent(this.db, errand.id, nextEpoch, eventKind, actor, {}, at);
      return { ok: true, errand: await this.mustGetErrand(errand.id, eventKind) };
    });
  }

  async createErrand(input: CreateErrandInput): Promise<CreateErrandResult> {
    const validated = validateBrowserErrandMandate(input.mandate);
    if (!validated.ok) return { ok: false, code: 'invalid_mandate', message: validated.message };
    const privilege = validateDelegatorPrivilege({
      isMainDelegator: input.isMainDelegator,
      identityContext: input.identityContext,
      spend: validated.normalized.spend,
    });
    if (!privilege.ok) return privilege;
    const title = input.title.trim();
    const goal = input.goal.trim();
    if (!title || !goal) {
      return { ok: false, code: 'invalid_mandate', message: 'Errand title and goal must be non-empty' };
    }
    const id = input.id ?? `errand-${randomUUID()}`;
    const at = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO gws_ea_browser_errands (id, thread_id, browser_session_id, source_agent_group_id, matter_id, title, goal, identity_context, mandate_json, mandate_revision, controller, control_epoch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'agent', 1, ?, ?)`,
        id,
        input.threadId,
        input.browserSessionId ?? null,
        input.sourceAgentGroupId,
        input.matterId ?? null,
        title,
        goal,
        input.identityContext,
        JSON.stringify(validated.normalized),
        at,
        at,
      );
      await appendEvent(
        this.db,
        id,
        1,
        'errand_created',
        input.sourceAgentGroupId,
        { identity_context: input.identityContext, spend_mode: validated.normalized.spend.mode },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(id, 'createErrand') };
    });
  }

  admit(request: AdmitRequest): Promise<AdmitResult> {
    return this.checkAdmission(request);
  }

  private checkAdmission(
    request: AdmitRequest,
    input?: { phase: 'reserving' } | { phase: 'dispatching'; attemptId: string },
  ): Promise<AdmitResult> {
    return this.db.transaction(async () => {
      const errand = await this.getErrand(request.errandId);
      if (!errand) return { admitted: false, reason: 'not_found' };
      if (TERMINAL_CONTROLLERS.has(errand.controller)) {
        return { admitted: false, reason: 'errand_terminal', controller: errand.controller };
      }
      if (errand.control_epoch !== request.expectedEpoch) {
        return { admitted: false, reason: 'stale_epoch', currentEpoch: errand.control_epoch };
      }
      const mandate = parseErrandMandate(errand.mandate_json);
      if (request.actor === 'principal') {
        return errand.controller === 'principal'
          ? { admitted: true, errand, mandate }
          : { admitted: false, reason: 'not_principal_controlled', controller: errand.controller };
      }
      if (errand.controller === 'reconciling') {
        return request.actor === 'agent' && request.effect === 'observe'
          ? { admitted: true, errand, mandate }
          : { admitted: false, reason: 'reconciliation_required', controller: errand.controller };
      }
      if (errand.controller !== 'agent') {
        return { admitted: false, reason: 'not_agent_controlled', controller: errand.controller };
      }
      if (errand.principal_touched === 1) {
        return { admitted: false, reason: 'reconciliation_required', controller: errand.controller };
      }
      if (isPersistentIdentityContext(errand.identity_context)) {
        const leaseHolder = await this.db.get<{ id: string }>(
          'SELECT id FROM gws_ea_browser_errands WHERE principal_profile_lease = ? AND id <> ? LIMIT 1',
          errand.identity_context,
          errand.id,
        );
        if (leaseHolder) {
          if (errand.waiting_for_profile === 0) {
            await this.db.run(
              'UPDATE gws_ea_browser_errands SET waiting_for_profile = 1, updated_at = ? WHERE id = ?',
              new Date().toISOString(),
              errand.id,
            );
          }
          return { admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: leaseHolder.id };
        }
      }
      if (
        input?.phase === 'dispatching' &&
        (errand.effect_state !== 'unknown' || errand.effect_attempt_id !== input.attemptId)
      ) {
        return { admitted: false, reason: 'effect_outcome_unknown' };
      }
      const unresolved = errand.effect_state === 'unknown' && input?.phase !== 'dispatching';
      if (
        unresolved &&
        request.actor === 'agent' &&
        request.effect !== 'observe' &&
        request.effect !== 'wake' &&
        request.opensAddress !== true
      ) {
        return { admitted: false, reason: 'effect_outcome_unknown' };
      }
      if (
        (request.actor === 'payment_commit' || UNKNOWN_BLOCKED_EFFECTS.has(request.effect)) &&
        (unresolved ||
          (await hasUnresolvedWatchClaim(this.db, errand)) ||
          (await hasUnknownOutcomePaymentIntent(this.db, errand)))
      ) {
        return { admitted: false, reason: 'effect_outcome_unknown' };
      }
      if (
        mandate.spend.mode === 'none' &&
        (request.actor === 'payment_commit' || SPEND_LOCKED_EFFECTS.has(request.effect))
      ) {
        return { admitted: false, reason: 'spend_forbidden' };
      }
      // Spend mode alone decides whether an errand may pay, and the principal approves each payment.
      if (
        request.effect !== 'observe' &&
        request.effect !== 'wake' &&
        request.effect !== 'pay_via_pay_tool' &&
        !mandate.effects.includes(request.effect)
      ) {
        return { admitted: false, reason: 'effect_forbidden' };
      }
      if (
        (input || request.actor === 'payment_commit' || UNKNOWN_BLOCKED_EFFECTS.has(request.effect)) &&
        (await hasUnresolvedPaymentIntent(this.db, errand, input ? 'all_active' : 'unresolved'))
      ) {
        return { admitted: false, reason: 'effect_outcome_unknown' };
      }
      if (
        errand.identity_context === 'principal' &&
        request.actor === 'agent' &&
        PRINCIPAL_COMMIT_EFFECTS.has(request.effect) &&
        request.confirmedByPrincipal !== true
      ) {
        return {
          admitted: false,
          reason: 'principal_confirmation_required',
          errand,
          mandate,
          controller: errand.controller,
        };
      }
      return { admitted: true, errand, mandate };
    });
  }

  async openDecision(input: OpenDecisionInput): Promise<OpenDecisionResult> {
    const at = (input.now ?? new Date()).toISOString();
    const id = input.id ?? `dec-${randomUUID()}`;
    const bindingJson = input.binding ? JSON.stringify(input.binding) : null;
    const deadline = decisionDeadline({
      kind: input.kind,
      binding_json: bindingJson,
      expires_at: input.expiresAt ?? null,
      created_at: at,
    });
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'agent') return { ok: false, reason: 'invalid_state' };
      if (input.expectedMandateRevision !== undefined && input.expectedMandateRevision !== errand.mandate_revision) {
        return { ok: false, reason: 'invalid_state' };
      }
      if (input.kind === 'judge_confirm' && errand.effect_state === 'unknown') {
        return { ok: false, reason: 'invalid_state' };
      }
      if (
        input.kind === 'judge_confirm' &&
        input.binding?.mandate_revision !== undefined &&
        input.binding.mandate_revision !== errand.mandate_revision
      )
        return { ok: false, reason: 'invalid_state' };
      if (await this.getOpenDecision(input.errandId)) return { ok: false, reason: 'decision_already_open' };
      const prior = input.kind === 'judge_confirm' ? await this.latestJudgeConfirmation(errand.id) : undefined;
      // A replacement (even a stop-only decision) permanently revokes the
      // prior grant. Keep denials and their undelivered notifications intact.
      if (prior?.status === 'answered' && approvedDecisionAnswer(prior.answer_json)) {
        await this.db.run(
          "UPDATE gws_ea_browser_decisions SET status = 'superseded' WHERE id = ? AND status = 'answered'",
          prior.id,
        );
      }
      await this.db.run(
        `INSERT INTO gws_ea_browser_decisions (id, errand_id, control_epoch, mandate_revision, kind, status, approval_id, prompt_json, binding_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
        id,
        errand.id,
        errand.control_epoch,
        errand.mandate_revision,
        input.kind,
        input.approvalId ?? null,
        JSON.stringify(input.prompt),
        bindingJson,
        deadline,
        at,
      );
      await this.db.run(
        `UPDATE gws_ea_browser_errands SET controller = 'awaiting_decision', updated_at = ?,
           latest_confirmation_id = COALESCE(?, latest_confirmation_id)
         WHERE id = ? AND control_epoch = ? AND controller = 'agent'`,
        at,
        input.kind === 'judge_confirm' ? id : null,
        errand.id,
        input.expectedEpoch,
      );
      await appendEvent(this.db, errand.id, errand.control_epoch, 'decision_opened', 'host', { decision_id: id }, at);
      const decision = await this.db.get<BrowserDecisionRow>('SELECT * FROM gws_ea_browser_decisions WHERE id = ?', id);
      if (!decision) throw new Error(`Decision ${id} was not readable`);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'openDecision'), decision };
    });
  }

  async answerDecision(input: AnswerDecisionInput): Promise<AnswerDecisionResult> {
    const answerJson = JSON.stringify(input.answer);
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };

      if (errand.controller === 'agent') {
        const replayed = await this.db.get<BrowserDecisionRow>(
          'SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND errand_id = ?',
          input.decisionId,
          errand.id,
        );
        if (
          replayed &&
          replayed.status === 'answered' &&
          replayed.wake_delivered_at === null &&
          replayed.control_epoch === input.expectedEpoch &&
          replayed.answer_json === answerJson
        ) {
          return { ok: true, errand, decision: replayed };
        }
        return { ok: false, reason: 'invalid_state' };
      }

      if (errand.controller !== 'awaiting_decision') return { ok: false, reason: 'invalid_state' };
      const decision = await this.db.get<BrowserDecisionRow>(
        "SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND errand_id = ? AND status = 'open'",
        input.decisionId,
        errand.id,
      );
      if (!decision || decision.control_epoch !== input.expectedEpoch) {
        return { ok: false, reason: 'decision_not_open' };
      }
      const now = input.now ?? new Date();
      const at = now.toISOString();
      if (decisionExpired(decision, now.getTime())) {
        await this.expireSingleOpenDecision(decision.id, now.getTime(), at, true);
        return { ok: false, reason: 'decision_not_open' };
      }

      await this.db.run(
        `UPDATE gws_ea_browser_decisions
         SET status = 'answered', answer_json = ?, decided_at = ?, wake_delivered_at = NULL
         WHERE id = ? AND status = 'open'`,
        answerJson,
        at,
        decision.id,
      );
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'agent', updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'awaiting_decision'",
        at,
        errand.id,
        input.expectedEpoch,
      );
      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'decision_answered',
        'principal',
        { decision_id: decision.id },
        at,
      );
      const updatedDecision = await this.db.get<BrowserDecisionRow>(
        'SELECT * FROM gws_ea_browser_decisions WHERE id = ?',
        decision.id,
      );
      if (!updatedDecision) throw new Error(`Answered decision ${decision.id} was not readable`);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'answerDecision'), decision: updatedDecision };
    });
  }

  async markJudgeInFlight(errandId: string, inFlight: boolean, now: Date = new Date()): Promise<void> {
    await this.db.run(
      'UPDATE gws_ea_browser_errands SET judge_in_flight = ?, updated_at = ? WHERE id = ?',
      inFlight ? 1 : 0,
      now.toISOString(),
      errandId,
    );
  }

  async markInputDrained(errandId: string, now: Date = new Date(), expectedEpoch?: number): Promise<void> {
    if (expectedEpoch !== undefined) {
      await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET input_draining = 0, updated_at = ?
         WHERE id = ? AND control_epoch = ? AND controller = 'principal_claiming'`,
        now.toISOString(),
        errandId,
        expectedEpoch,
      );
      return;
    }
    await this.db.run(
      'UPDATE gws_ea_browser_errands SET input_draining = 0, updated_at = ? WHERE id = ?',
      now.toISOString(),
      errandId,
    );
  }

  async requestTakeControl(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<TransitionResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (!CLAIMABLE_CONTROLLERS.has(errand.controller as ClaimReturnController)) {
        return { ok: false, reason: 'invalid_state' };
      }
      if (isPersistentIdentityContext(errand.identity_context)) {
        const otherHolder = await this.db.get<{ id: string }>(
          `SELECT id FROM gws_ea_browser_errands
           WHERE principal_profile_lease = ? AND id <> ? LIMIT 1`,
          errand.identity_context,
          errand.id,
        );
        if (otherHolder) {
          return { ok: false, reason: 'profile_leased_by_other', leaseHolderErrandId: otherHolder.id };
        }
      }
      const nextEpoch = errand.control_epoch + 1;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'principal_claiming', claim_return_to = ?, control_epoch = ?, input_draining = 1, updated_at = ? WHERE id = ? AND control_epoch = ?",
        errand.controller,
        nextEpoch,
        at,
        errand.id,
        expectedEpoch,
      );
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'takeover_claiming',
        'principal',
        { return_to: errand.controller },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'requestTakeControl') };
    });
  }

  async abortPrincipalClaim(
    errandId: string,
    expectedEpoch: number,
    reason: string,
    now: Date = new Date(),
  ): Promise<TransitionResult> {
    const nowMs = now.getTime();
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'principal_claiming') return { ok: false, reason: 'invalid_state' };

      let returnTo: ClaimReturnController = errand.claim_return_to ?? 'agent';
      if (returnTo === 'reconciling' && errand.judge_in_flight === 1) {
        return { ok: false, reason: 'judge_in_flight' };
      }
      let openDecisionToRebind: BrowserDecisionRow | undefined;
      if (returnTo === 'awaiting_decision') {
        const openDecision = await this.getOpenDecision(errand.id);
        if (!openDecision) {
          returnTo = 'agent';
        } else if (decisionExpired(openDecision, nowMs)) {
          await this.expireSingleOpenDecision(openDecision.id, nowMs, at, true);
          returnTo = 'agent';
        } else {
          openDecisionToRebind = openDecision;
        }
      }

      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = ?, claim_return_to = NULL, input_draining = 0, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal_claiming'",
        returnTo,
        at,
        errand.id,
        expectedEpoch,
      );
      if (openDecisionToRebind !== undefined) {
        await this.db.run(
          `UPDATE gws_ea_browser_decisions
           SET control_epoch = ?
           WHERE id = ? AND status = 'open'`,
          expectedEpoch,
          openDecisionToRebind.id,
        );
      }
      await this.db.run(
        `UPDATE gws_ea_browser_decisions
         SET control_epoch = ?
         WHERE errand_id = ? AND status IN ('answered', 'expired') AND wake_delivered_at IS NULL AND control_epoch < ?`,
        expectedEpoch,
        errand.id,
        expectedEpoch,
      );
      await appendEvent(
        this.db,
        errand.id,
        expectedEpoch,
        'takeover_claim_aborted',
        'principal',
        { reason, returned_to: returnTo },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'abortPrincipalClaim') };
    });
  }

  async confirmPrincipalControl(
    errandId: string,
    expectedEpoch: number,
    options: ConfirmPrincipalControlOptions = {},
  ): Promise<TransitionResult> {
    const now = options.now ?? new Date();
    const at = now.toISOString();
    const holdExpiresAt = new Date(now.getTime() + (options.holdTtlMs ?? DEFAULT_HOLD_TTL_MS)).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'principal_claiming') return { ok: false, reason: 'invalid_state' };
      if (errand.judge_in_flight === 1) return { ok: false, reason: 'judge_in_flight' };
      if (errand.input_draining === 1) return { ok: false, reason: 'input_draining' };
      if (await this.db.hasTable('gws_ea_browser_payment_intents')) {
        const blockedStates = options.scopedPostPress3ds
          ? PRE_PRESS_PAYMENT_INTENT_STATES_SQL
          : ALL_ACTIVE_PAYMENT_STATES_SQL;
        const jobIds = await resolveErrandJobIds(this.db, errand);
        const jobPlaceholders = jobIds.map(() => '?').join(', ');
        const activeIntent = await this.db.get<{ id: string }>(
          `SELECT id FROM gws_ea_browser_payment_intents
           WHERE job_id IN (${jobPlaceholders}) AND state IN (${blockedStates}) LIMIT 1`,
          ...jobIds,
        );
        if (activeIntent) return { ok: false, reason: 'active_pre_press_payment', intentId: activeIntent.id };
      }
      const lease: PersistentIdentityContext | null = isPersistentIdentityContext(errand.identity_context)
        ? errand.identity_context
        : null;
      if (lease !== null) {
        const other = await this.db.get<{ id: string }>(
          'SELECT id FROM gws_ea_browser_errands WHERE principal_profile_lease = ? AND id <> ? LIMIT 1',
          lease,
          errand.id,
        );
        if (other) return { ok: false, reason: 'profile_leased_by_other', leaseHolderErrandId: other.id };
      }
      try {
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET controller = 'principal', claim_return_to = NULL, principal_touch_id = NULL, private_mode = 1, principal_profile_lease = ?, hold_expires_at = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal_claiming'",
          lease,
          holdExpiresAt,
          at,
          errand.id,
          expectedEpoch,
        );
      } catch (error) {
        if (isUniqueViolation(error) && lease !== null) {
          const other = await this.db.get<{ id: string }>(
            'SELECT id FROM gws_ea_browser_errands WHERE principal_profile_lease = ? LIMIT 1',
            lease,
          );
          return { ok: false, reason: 'profile_leased_by_other', leaseHolderErrandId: other?.id };
        }
        throw error;
      }
      await closeOpenDecisions(this.db, errand.id, 'superseded', at);
      await appendEvent(
        this.db,
        errand.id,
        expectedEpoch,
        'takeover_granted',
        'principal',
        { scoped_post_press_3ds: options.scopedPostPress3ds === true, profile_lease: lease },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'confirmPrincipalControl') };
    });
  }

  async recordPrincipalInteraction(
    errandId: string,
    expectedEpoch: number,
    options: { readonly possibleSubmission: boolean; readonly now?: Date },
  ): Promise<TransitionResult> {
    const at = (options.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'principal') return { ok: false, reason: 'invalid_state' };
      if (options.possibleSubmission && (errand.effect_state !== 'unknown' || currentPrincipalTouch(errand) !== null)) {
        const nextAttemptId = `eff-${randomUUID()}`;
        const update = await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET principal_touched = 1,
               principal_touch_id = ?,
               effect_state = 'unknown',
               effect_attempt_id = ?,
               effect_proof_json = NULL,
               updated_at = ?
           WHERE id = ? AND control_epoch = ? AND controller = 'principal'`,
          nextAttemptId,
          nextAttemptId,
          at,
          errand.id,
          expectedEpoch,
        );
        if (update.changes === 0) return { ok: false, reason: 'stale_epoch' };
        await detachSettleHoldApprovalsInTx(this.db, errand.id, { excludeAttemptId: nextAttemptId });
        await appendEvent(
          this.db,
          errand.id,
          expectedEpoch,
          'principal_possible_submission',
          'principal',
          { prior_effect_state: errand.effect_state, effect_attempt_id: nextAttemptId },
          at,
        );
      } else {
        const update = await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET principal_touched = 1, updated_at = ?
           WHERE id = ? AND control_epoch = ? AND controller = 'principal'`,
          at,
          errand.id,
          expectedEpoch,
        );
        if (update.changes === 0) return { ok: false, reason: 'stale_epoch' };
      }
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'recordPrincipalInteraction') };
    });
  }

  pausePrincipalControl(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<TransitionResult> {
    return this.simpleTransition(
      errandId,
      expectedEpoch,
      'principal',
      'principal_paused',
      'takeover_paused',
      'principal',
      now,
    );
  }

  resumeFromPause(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<TransitionResult> {
    return this.simpleTransition(
      errandId,
      expectedEpoch,
      'principal_paused',
      'principal',
      'takeover_resumed_from_pause',
      'principal',
      now,
      true,
    );
  }

  freezeOnDisconnect(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<TransitionResult> {
    return this.simpleTransition(
      errandId,
      expectedEpoch,
      'principal',
      'principal_frozen',
      'takeover_frozen_disconnect',
      'host',
      now,
    );
  }

  resumeFromFreeze(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<TransitionResult> {
    return this.simpleTransition(
      errandId,
      expectedEpoch,
      'principal_frozen',
      'principal',
      'takeover_resumed_from_freeze',
      'principal',
      now,
      true,
    );
  }

  /** Transfers active single-writer principal control to another principal device by rotating control_epoch. */
  rotatePrincipalDeviceEpoch(
    errandId: string,
    expectedEpoch: number,
    now: Date = new Date(),
  ): Promise<TransitionResult> {
    return this.simpleTransition(
      errandId,
      expectedEpoch,
      'principal',
      'principal',
      'takeover_device_claimed',
      'principal',
      now,
    );
  }

  /** The host has verified the last target is gone. Never replay the last command or URL. */
  async interruptLostTab(errandId: string, expectedEpoch: number, now: Date): Promise<HandbackResult> {
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      const at = now.toISOString();
      const updated = await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET controller = 'principal_interrupted', private_mode = 0, control_epoch = control_epoch + 1,
             hold_expires_at = NULL, principal_profile_lease = NULL, input_draining = 0, updated_at = ?
         WHERE id = ? AND control_epoch = ? AND controller IN ('principal', 'principal_paused', 'principal_frozen')`,
        at,
        errand.id,
        expectedEpoch,
      );
      if (!updated.changes) return { ok: false, reason: 'invalid_state' };
      await appendEvent(
        this.db,
        errand.id,
        expectedEpoch + 1,
        'takeover_interrupted',
        'host',
        { reason: 'target_closed' },
        at,
      );
      const releasedWaitingErrandIds = await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'interruptLostTab'), releasedWaitingErrandIds };
    });
  }

  /** Crash/startup recovery: transitions live principal sessions to principal_interrupted without waking agent. */
  async markInterruptedOnCrash(now: Date = new Date()): Promise<string[]> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const affected = await this.db.all<Pick<BrowserErrandRow, 'id' | 'control_epoch' | 'principal_profile_lease'>>(
        "SELECT id, control_epoch, principal_profile_lease FROM gws_ea_browser_errands WHERE controller IN ('principal_claiming','principal','principal_frozen','principal_paused')",
      );
      // A takeover begun from awaiting_decision no longer owns that decision after
      // a crash. Also repair already interrupted holds left by an earlier restart.
      await this.db.run(
        `UPDATE gws_ea_browser_decisions SET status = 'superseded', decided_at = ?
         WHERE status = 'open' AND errand_id IN (
           SELECT id FROM gws_ea_browser_errands
           WHERE controller IN ('principal_claiming','principal','principal_frozen','principal_paused','principal_interrupted')
         )`,
        at,
      );
      if (affected.length === 0) return [];
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'principal_interrupted', control_epoch = control_epoch + 1, claim_return_to = NULL, private_mode = 0, judge_in_flight = 0, input_draining = 0, principal_profile_lease = NULL, hold_expires_at = NULL, updated_at = ? WHERE controller IN ('principal_claiming','principal','principal_frozen','principal_paused')",
        at,
      );
      for (const row of affected) {
        await appendEvent(
          this.db,
          row.id,
          row.control_epoch + 1,
          'takeover_interrupted',
          'host',
          { reason: 'host_restart' },
          at,
        );
        await findWaitingErrandsForProfile(this.db, row.principal_profile_lease, at);
      }
      return affected.map((row) => row.id);
    });
  }

  async handbackContinue(
    errandId: string,
    expectedEpoch: number,
    now: Date = new Date(),
    options?: { readonly possibleSubmission?: boolean; readonly touchId?: string },
  ): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (!PRINCIPAL_HOLD_CONTROLLERS.has(errand.controller)) return { ok: false, reason: 'invalid_state' };
      const possibleSubmission = options?.possibleSubmission === true;
      if (options?.touchId !== undefined && currentPrincipalTouch(errand) !== options.touchId) {
        return { ok: false, reason: 'stale_epoch' };
      }
      const clearPrincipalTouchUnknown =
        options?.possibleSubmission === false &&
        options.touchId !== undefined &&
        !(await hasUnknownOutcomePaymentIntent(this.db, errand)) &&
        !(await hasUnresolvedWatchClaim(this.db, errand));

      const nextEpoch = errand.control_epoch + 1;
      const nextPrincipalTouched = possibleSubmission ? 1 : errand.principal_touched;
      const needsReconcile =
        nextPrincipalTouched === 1 ||
        errand.controller === 'principal_interrupted' ||
        errand.effect_state === 'unknown';
      const nextController: BrowserErrandController = needsReconcile ? 'reconciling' : 'agent';
      const nextEffectState: BrowserEffectState = possibleSubmission
        ? 'unknown'
        : clearPrincipalTouchUnknown
          ? 'none'
          : errand.effect_state;
      const nextEffectAttemptId: string | null =
        possibleSubmission && errand.effect_state !== 'unknown'
          ? `eff-${randomUUID()}`
          : clearPrincipalTouchUnknown
            ? null
            : errand.effect_attempt_id;
      const nextEffectProofJson: string | null =
        possibleSubmission || clearPrincipalTouchUnknown ? null : errand.effect_proof_json;

      const update = await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET controller = ?,
             control_epoch = ?,
             private_mode = 0,
             pending_handback_epoch = ?,
             principal_touch_id = NULL,
             principal_touched = ?,
             reconciliation_required = ?,
             effect_state = ?,
             effect_attempt_id = ?,
             effect_proof_json = ?,
             principal_profile_lease = NULL,
             hold_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND control_epoch = ? AND controller = ?`,
        nextController,
        nextEpoch,
        nextEpoch,
        nextPrincipalTouched,
        needsReconcile ? 1 : 0,
        nextEffectState,
        nextEffectAttemptId,
        nextEffectProofJson,
        at,
        errand.id,
        expectedEpoch,
        errand.controller,
      );
      if (update.changes === 0) return { ok: false, reason: 'stale_epoch' };
      if (possibleSubmission && nextEffectAttemptId) {
        await detachSettleHoldApprovalsInTx(this.db, errand.id, { excludeAttemptId: nextEffectAttemptId });
      }
      const releasedWaitingErrandIds = await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'takeover_handed_back',
        'principal',
        {
          next_controller: nextController,
          submission_report: options?.possibleSubmission ?? null,
          touch_id: options?.touchId ?? null,
          effect_state: nextEffectState,
          ...(possibleSubmission
            ? { prior_effect_state: errand.effect_state, effect_attempt_id: nextEffectAttemptId }
            : {}),
          ...(clearPrincipalTouchUnknown
            ? { cleared_principal_touch_unknown: true, prior_effect_attempt_id: errand.effect_attempt_id }
            : {}),
        },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'handbackContinue'), releasedWaitingErrandIds };
    });
  }

  async exitReconciliation(
    errandId: string,
    expectedEpoch: number,
    outcome: ReconciliationOutcome,
    now: Date = new Date(),
  ): Promise<TransitionResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'reconciling') return { ok: false, reason: 'invalid_state' };
      if (outcome.kind === 'confirmed') {
        await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET controller = 'agent',
               principal_touched = 0,
               reconciliation_required = 0,
               waiting_for_profile = 0,
               effect_state = 'confirmed',
               effect_proof_json = ?,
               updated_at = ?
           WHERE id = ? AND control_epoch = ? AND controller = 'reconciling'`,
          JSON.stringify(outcome.proof),
          at,
          errand.id,
          expectedEpoch,
        );
      } else {
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET controller = 'agent', principal_touched = 0, reconciliation_required = 0, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'reconciling'",
          at,
          errand.id,
          expectedEpoch,
        );
      }
      await appendEvent(
        this.db,
        errand.id,
        expectedEpoch,
        'reconciliation_exited',
        'agent',
        { outcome: outcome.kind, effect_state: outcome.kind === 'confirmed' ? 'confirmed' : errand.effect_state },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'exitReconciliation') };
    });
  }

  async markEffectUnknown(
    errandId: string,
    reason: string,
    details: Record<string, unknown> = {},
    now: Date = new Date(),
  ): Promise<TransitionResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      let confirmedProof: Record<string, unknown> | undefined;
      if (errand.effect_state === 'confirmed' && errand.effect_proof_json) {
        try {
          const parsed: unknown = JSON.parse(errand.effect_proof_json);
          if (isRecord(parsed)) confirmedProof = parsed;
          // eslint-disable-next-line no-catch-all/no-catch-all -- malformed stored proof JSON falls back to unconfirmed
        } catch {
          confirmedProof = undefined;
        }
      }
      const detailIntentId =
        typeof details.intentId === 'string' && details.intentId.trim() ? details.intentId.trim() : undefined;
      const detailWatchId =
        typeof details.watchId === 'string' && details.watchId.trim() ? details.watchId.trim() : undefined;
      const detailAttemptId =
        typeof details.attemptId === 'string' && details.attemptId.trim() ? details.attemptId.trim() : undefined;
      const sameConfirmedSubmission =
        errand.effect_state === 'confirmed' &&
        confirmedProof !== undefined &&
        (detailIntentId !== undefined
          ? confirmedProof.intentId === detailIntentId
          : detailWatchId !== undefined &&
            confirmedProof.watchId === detailWatchId &&
            (detailAttemptId === undefined ||
              confirmedProof.attemptId === undefined ||
              confirmedProof.attemptId === detailAttemptId));
      let attemptId = errand.effect_attempt_id;
      // An interrupted native input has no separate payment row. Keep it
      // first until settled. disposeUnknownEffect then surfaces each pending
      // payment by id, even after a restart.
      const inputHold = detailIntentId && errand.effect_state === 'unknown' && attemptId?.startsWith('input-');
      if (!sameConfirmedSubmission && !inputHold) {
        attemptId = detailIntentId ?? detailAttemptId ?? `eff-${randomUUID()}`;
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET effect_state = 'unknown', effect_attempt_id = ?, effect_proof_json = NULL, updated_at = ? WHERE id = ?",
          attemptId,
          at,
          errand.id,
        );
        await detachSettleHoldApprovalsInTx(this.db, errand.id, { excludeAttemptId: attemptId });
      }
      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'effect_marked_unknown',
        'host',
        {
          reason,
          ...details,
          ...(attemptId ? { effect_attempt_id: attemptId } : {}),
          ...(!sameConfirmedSubmission && confirmedProof !== undefined
            ? { prior_confirmed_proof: confirmedProof }
            : {}),
        },
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'markEffectUnknown') };
    });
  }

  async recordWatchAlertEvent(
    errandId: string,
    controlEpoch: number,
    payload: Record<string, unknown>,
    now: Date = new Date(),
  ): Promise<void> {
    await appendEvent(
      this.db,
      errandId,
      controlEpoch,
      'watch_availability_alert',
      'system',
      payload,
      now.toISOString(),
    );
  }

  async markCredentialFilled(errandId: string, now: Date = new Date()): Promise<void> {
    const at = now.toISOString();
    await this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return;
      let facts: Record<string, unknown> = {};
      if (errand.latest_facts_json) {
        try {
          const parsed: unknown = JSON.parse(errand.latest_facts_json);
          if (isRecord(parsed)) facts = { ...parsed };
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      if (facts.credential_filled === true) return;
      facts.credential_filled = true;
      await this.db.run(
        'UPDATE gws_ea_browser_errands SET latest_facts_json = ?, updated_at = ? WHERE id = ?',
        JSON.stringify(facts),
        at,
        errandId,
      );
    });
  }

  async latestJudgeConfirmation(errandId: string): Promise<BrowserDecisionRow | undefined> {
    return this.db.get<BrowserDecisionRow>(
      `SELECT d.* FROM gws_ea_browser_errands e JOIN gws_ea_browser_decisions d
         ON d.errand_id = e.id AND d.id = e.latest_confirmation_id
       WHERE e.id = ? AND d.kind = 'judge_confirm'`,
      errandId,
    );
  }

  /** Revocation grants no authority. It must work even when an unrelated
   * effect or a takeover prevents the worker from redeeming this answer. */
  async retireJudgeConfirmation(decisionId: string): Promise<void> {
    await this.db.run(
      "UPDATE gws_ea_browser_decisions SET status = 'superseded' WHERE id = ? AND status = 'answered' AND kind = 'judge_confirm'",
      decisionId,
    );
  }

  async consumeAnsweredJudgeConfirmDecision(decisionId: string, now?: Date): Promise<boolean> {
    return this.db.transaction(async () => {
      const row = await this.db.get<BrowserDecisionRow>(
        `SELECT d.* FROM gws_ea_browser_decisions d JOIN gws_ea_browser_errands e ON e.id = d.errand_id
         WHERE d.id = ? AND d.kind = 'judge_confirm' AND d.status = 'answered' AND d.binding_json IS NOT NULL
           AND e.controller = 'agent' AND e.control_epoch = d.control_epoch AND e.mandate_revision = d.mandate_revision
           AND e.latest_confirmation_id = d.id AND e.effect_state <> 'unknown'`,
        decisionId,
      );
      if (!row) return false;
      const when = now ?? new Date();
      if (decisionExpired(row, when.getTime())) return false;
      const answer = approvedDecisionAnswer(row.answer_json);
      if (!answer) return false;
      const updated = await this.db.run(
        "UPDATE gws_ea_browser_decisions SET status = 'superseded', answer_json = ? WHERE id = ? AND status = 'answered'",
        JSON.stringify({ ...answer, consumed_at: when.toISOString() }),
        decisionId,
      );
      return updated.changes > 0;
    });
  }

  /** Consume the approval and reserve its possible effect in one commit.
   * No transaction spans Chrome I/O. A crash, partial press or missing receipt
   * leaves the hold in place, even if a fresh request asks for another card. */
  async runApprovedInput(
    input: ApprovedInputRequest,
    dispatch: (authorized: () => Promise<boolean>) => Promise<InputOutcome>,
  ): Promise<InputOutcome> {
    const request: AdmitRequest = {
      errandId: input.errandId,
      expectedEpoch: input.expectedEpoch,
      actor: 'agent',
      effect: input.effect,
      confirmedByPrincipal: true,
    };
    const admission = async (owner?: string) => {
      const result = await this.checkAdmission(
        request,
        owner ? { phase: 'dispatching', attemptId: owner } : { phase: 'reserving' },
      );
      return result.admitted &&
        result.errand.mandate_revision === input.mandateRevision &&
        result.errand.latest_confirmation_id === input.decisionId
        ? result.errand
        : undefined;
    };
    const attemptId = `input-${randomUUID()}`;
    dispatchingInputs.add(attemptId);
    try {
      const prior = await this.db.transaction(async () => {
        const errand = await admission();
        if (!errand || !(await this.consumeAnsweredJudgeConfirmDecision(input.decisionId))) return undefined;
        await this.markEffectUnknown(input.errandId, 'approved_input', { attemptId, decisionId: input.decisionId });
        return errand;
      });
      if (!prior) return 'changed';
      const outcome = await dispatch(
        async () => (await admission(attemptId)) !== undefined && dispatchingInputs.has(attemptId),
      );
      if (outcome === 'uncertain') return outcome;
      // A full input receipt proves delivery only. Restore the previous
      // evidence, never fabricate a booking confirmation or erase newer work.
      return await this.db.transaction(async () => {
        const at = new Date().toISOString();
        if (await hasUnresolvedPaymentIntent(this.db, prior)) return 'uncertain';
        const restored = await this.db.run(
          `UPDATE gws_ea_browser_errands
         SET effect_state = ?, effect_attempt_id = ?, effect_proof_json = ?, updated_at = ?
         WHERE id = ? AND effect_state = 'unknown' AND effect_attempt_id = ?
           AND control_epoch = ? AND controller = 'agent' AND principal_touched = 0`,
          prior.effect_state,
          prior.effect_attempt_id,
          prior.effect_proof_json,
          at,
          prior.id,
          attemptId,
          prior.control_epoch,
        );
        if (restored.changes !== 1) return 'uncertain';
        await appendEvent(
          this.db,
          prior.id,
          prior.control_epoch,
          'approved_input_finished',
          'host',
          { effect_attempt_id: attemptId, decision_id: input.decisionId, outcome },
          at,
        );
        return outcome;
      });
    } finally {
      dispatchingInputs.delete(attemptId);
    }
  }

  async recordIndependentEffectProof(
    errandId: string,
    proof: Record<string, unknown>,
    now: Date = new Date(),
    options?: {
      readonly expectedEpoch?: number;
      readonly expectedEffectAttemptId?: string;
      readonly expectedEffectAttemptIds?: readonly string[];
      readonly allowFromNone?: boolean;
    },
  ): Promise<RecordIndependentEffectProofResult> {
    const at = now.toISOString();
    const allowedAttemptIds =
      options?.expectedEffectAttemptIds !== undefined
        ? options.expectedEffectAttemptIds
        : options?.expectedEffectAttemptId !== undefined
          ? [options.expectedEffectAttemptId]
          : undefined;
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (this.isDispatchingInput(errand.effect_attempt_id)) {
        return { ok: false, reason: 'invalid_state' };
      }
      if (options?.expectedEpoch !== undefined && errand.control_epoch !== options.expectedEpoch) {
        return { ok: false, reason: 'stale_epoch' };
      }
      if (options?.allowFromNone === true) {
        if (errand.effect_state === 'none') {
          // Proof starting from 'none' is allowed without clearing any 'unknown' hold.
        } else if (errand.effect_state === 'unknown' && allowedAttemptIds !== undefined) {
          if (errand.effect_attempt_id === null || !allowedAttemptIds.includes(errand.effect_attempt_id)) {
            return { ok: false, reason: 'stale_attempt' };
          }
        } else {
          // Never allow an unfenced allowFromNone proof to clear a concurrent 'unknown' hold.
          return { ok: false, reason: 'invalid_state' };
        }
      } else {
        if (errand.effect_state !== 'unknown') return { ok: false, reason: 'invalid_state' };
        if (
          allowedAttemptIds !== undefined &&
          (errand.effect_attempt_id === null || !allowedAttemptIds.includes(errand.effect_attempt_id))
        ) {
          return { ok: false, reason: 'stale_attempt' };
        }
      }

      const openUnknown = await this.db.get<{ id: string }>(
        "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' AND kind = 'unknown_disposition' LIMIT 1",
        errand.id,
      );
      const nextController: BrowserErrandController =
        openUnknown && errand.controller === 'awaiting_decision' ? 'agent' : errand.controller;
      const whereClauses = ['id = ?', 'effect_state = ?'];
      const params: unknown[] = [JSON.stringify(proof), nextController, at, errand.id, errand.effect_state];
      if (options?.expectedEpoch !== undefined) {
        whereClauses.push('control_epoch = ?');
        params.push(options.expectedEpoch);
      }
      if (errand.effect_state === 'unknown' && allowedAttemptIds !== undefined && errand.effect_attempt_id !== null) {
        whereClauses.push('effect_attempt_id = ?');
        params.push(errand.effect_attempt_id);
      }

      const update = await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET effect_state = 'confirmed', effect_proof_json = ?, controller = ?, updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
        ...params,
      );
      if (update.changes === 0) return { ok: false, reason: 'invalid_state' };
      if (openUnknown) {
        await this.db.run(
          "UPDATE gws_ea_browser_decisions SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'open'",
          at,
          openUnknown.id,
        );
      }
      const proofIntentId =
        typeof proof.intentId === 'string' && proof.intentId.trim() ? proof.intentId.trim() : undefined;
      const proofAttemptId =
        typeof proof.attemptId === 'string' && proof.attemptId.trim() ? proof.attemptId.trim() : undefined;
      const proofWatchId = typeof proof.watchId === 'string' && proof.watchId.trim() ? proof.watchId.trim() : undefined;
      await settleUnknownWatchClaimInTx(this.db, errand, 'booked', at, {
        attemptId: proofIntentId ?? proofAttemptId ?? errand.effect_attempt_id,
        watchId: proofWatchId,
      });
      const withdrawnSettleApprovals = await detachSettleHoldApprovalsInTx(this.db, errand.id);
      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'effect_confirmed_independently',
        'host',
        { ...proof, ...(errand.effect_attempt_id ? { effect_attempt_id: errand.effect_attempt_id } : {}) },
        at,
      );
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'recordIndependentEffectProof'),
        withdrawnSettleApprovals,
      };
    });
  }

  async disposeUnknownEffect(
    errandId: string,
    expectedEpoch: number,
    disposition: 'did_not_submit' | 'already_submitted',
    now: Date = new Date(),
    proof?: Record<string, unknown>,
    options?: {
      readonly expectedAttemptId?: string;
      readonly capturedPaymentIntentIds?: readonly string[];
    },
  ): Promise<DisposeUnknownEffectResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (this.isDispatchingInput(errand.effect_attempt_id)) {
        return { ok: false, reason: 'invalid_state' };
      }
      if (TERMINAL_CONTROLLERS.has(errand.controller) && errand.effect_state !== 'unknown') {
        return { ok: false, reason: 'invalid_state' };
      }
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.effect_state !== 'unknown') return { ok: false, reason: 'invalid_state' };
      if (options?.expectedAttemptId !== undefined && errand.effect_attempt_id !== options.expectedAttemptId) {
        return { ok: false, reason: 'stale_attempt' };
      }
      let releasedWaitingErrandIds: string[] = [];
      let eventEpoch = expectedEpoch;
      const whereClauses = ['id = ?', 'control_epoch = ?', "effect_state = 'unknown'"];
      const whereParams: unknown[] = [errand.id, expectedEpoch];
      if (options?.expectedAttemptId !== undefined) {
        whereClauses.push('effect_attempt_id = ?');
        whereParams.push(options.expectedAttemptId);
      }
      let remainingUnconfirmedIntent: { id: string; site: string } | undefined;
      if (await this.db.hasTable('gws_ea_browser_payment_intents')) {
        const jobIds = await resolveErrandJobIds(this.db, errand);
        const placeholders = jobIds.map(() => '?').join(', ');
        remainingUnconfirmedIntent = await this.db.get<{ id: string; site: string }>(
          `SELECT id, site FROM gws_ea_browser_payment_intents
           WHERE job_id IN (${placeholders}) AND state = 'unconfirmed' AND id <> ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          ...jobIds,
          errand.effect_attempt_id ?? '',
        );
      }
      if (remainingUnconfirmedIntent) {
        // Keep the unknown barrier active and advance to the next unresolved attempt until every unconfirmed intent is settled.
        const nextController: BrowserErrandController =
          errand.controller === 'cancelled'
            ? 'cancelled'
            : errand.controller === 'agent'
              ? 'awaiting_decision'
              : errand.controller;
        const update = await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET effect_state = 'unknown',
               effect_attempt_id = ?,
               effect_proof_json = ?,
               reconciliation_required = 1,
               controller = ?,
               updated_at = ?
           WHERE ${whereClauses.join(' AND ')}`,
          remainingUnconfirmedIntent.id,
          disposition === 'already_submitted' ? JSON.stringify(proof ?? { source: 'principal_disposition', at }) : null,
          nextController,
          at,
          ...whereParams,
        );
        if (update.changes === 0) {
          return { ok: false, reason: options?.expectedAttemptId !== undefined ? 'stale_attempt' : 'invalid_state' };
        }
        await closeOpenDecisions(this.db, errand.id, 'superseded', at);
        if (nextController === 'awaiting_decision') {
          await this.db.run(
            `INSERT INTO gws_ea_browser_decisions
             (id, errand_id, control_epoch, mandate_revision, kind, status, prompt_json, created_at)
             VALUES (?, ?, ?, ?, 'unknown_disposition', 'open', ?, ?)`,
            `dec-unknown-${randomUUID()}`,
            errand.id,
            errand.control_epoch,
            errand.mandate_revision,
            JSON.stringify({
              title: 'Confirm previous purchase outcome',
              summary: `Another purchase attempt on ${remainingUnconfirmedIntent.site} is still unresolved. Confirm whether it completed before continuing.`,
              site: remainingUnconfirmedIntent.site,
              attempt_id: remainingUnconfirmedIntent.id,
              options: [
                { label: 'Already submitted', value: 'already_submitted' },
                { label: 'Did not submit', value: 'did_not_submit' },
              ],
            }),
            at,
          );
        }
      } else if (disposition === 'did_not_submit') {
        const openUnknown = await this.db.get<{ id: string }>(
          "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' AND kind = 'unknown_disposition' LIMIT 1",
          errand.id,
        );
        const nextController: BrowserErrandController =
          openUnknown && errand.controller === 'awaiting_decision' ? 'agent' : errand.controller;
        const update = await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET effect_state = 'none', effect_attempt_id = NULL, effect_proof_json = NULL, controller = ?, updated_at = ?
           WHERE ${whereClauses.join(' AND ')}`,
          nextController,
          at,
          ...whereParams,
        );
        if (update.changes === 0) {
          return { ok: false, reason: options?.expectedAttemptId !== undefined ? 'stale_attempt' : 'invalid_state' };
        }
        if (openUnknown) {
          await this.db.run(
            "UPDATE gws_ea_browser_decisions SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'open'",
            at,
            openUnknown.id,
          );
        }
      } else {
        const nextEpoch = expectedEpoch + 1;
        eventEpoch = nextEpoch;
        const nextController: BrowserErrandController = errand.controller === 'cancelled' ? 'cancelled' : 'completed';
        const keepLeaseForTeardown =
          errand.input_draining === 1 ||
          errand.principal_profile_lease !== null ||
          PRINCIPAL_HOLD_CONTROLLERS.has(errand.controller) ||
          errand.controller === 'principal_claiming';
        const nextProfileLease: PersistentIdentityContext | null = keepLeaseForTeardown
          ? errand.principal_profile_lease
          : null;
        const update = await this.db.run(
          `UPDATE gws_ea_browser_errands
           SET effect_state = 'confirmed',
               effect_proof_json = ?,
               controller = ?,
               control_epoch = ?,
               claim_return_to = NULL,
               private_mode = 0,
               judge_in_flight = 0,
               principal_touched = 0,
               reconciliation_required = 0,
               input_draining = ?,
               principal_profile_lease = ?,
               waiting_for_profile = 0,
               hold_expires_at = NULL,
               updated_at = ?
           WHERE ${whereClauses.join(' AND ')}`,
          JSON.stringify(proof ?? { source: 'principal_disposition', at }),
          nextController,
          nextEpoch,
          keepLeaseForTeardown ? 1 : 0,
          nextProfileLease,
          at,
          ...whereParams,
        );
        if (update.changes === 0) {
          return { ok: false, reason: options?.expectedAttemptId !== undefined ? 'stale_attempt' : 'invalid_state' };
        }
        await closeOpenDecisions(this.db, errand.id, 'superseded', at);
        releasedWaitingErrandIds = keepLeaseForTeardown
          ? []
          : await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      }
      await settleUnknownWatchClaimInTx(
        this.db,
        errand,
        disposition === 'did_not_submit' ? 'available' : 'booked',
        at,
        { attemptId: errand.effect_attempt_id },
      );
      const withdrawnSettleApprovals = await detachSettleHoldApprovalsInTx(this.db, errand.id);
      await appendEvent(
        this.db,
        errand.id,
        eventEpoch,
        'unknown_effect_disposed',
        'principal',
        {
          disposition,
          ...(errand.effect_attempt_id ? { effect_attempt_id: errand.effect_attempt_id } : {}),
          ...(typeof proof?.approval_id === 'string' ? { approval_id: proof.approval_id } : {}),
          ...(options?.capturedPaymentIntentIds !== undefined
            ? { reconcile_intent_ids: [...options.capturedPaymentIntentIds] }
            : {}),
          ...(releasedWaitingErrandIds.length > 0
            ? { released_waiting_errand_ids: [...releasedWaitingErrandIds] }
            : {}),
        },
        at,
      );
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'disposeUnknownEffect'),
        releasedWaitingErrandIds,
        withdrawnSettleApprovals,
      };
    });
  }

  async handbackFinished(
    errandId: string,
    expectedEpoch: number,
    now: Date = new Date(),
    options?: { readonly possibleSubmission?: boolean; readonly deferTeardown?: boolean },
  ): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (!PRINCIPAL_HOLD_CONTROLLERS.has(errand.controller)) return { ok: false, reason: 'invalid_state' };
      const nextEpoch = errand.control_epoch + 1;
      const markPossibleSubmission = options?.possibleSubmission === true;
      const deferTeardown = options?.deferTeardown === true;
      const nextEffectState: BrowserEffectState = markPossibleSubmission ? 'unknown' : errand.effect_state;
      const nextEffectAttemptId: string | null = markPossibleSubmission
        ? `eff-${randomUUID()}`
        : errand.effect_attempt_id;
      const nextEffectProofJson: string | null = markPossibleSubmission ? null : errand.effect_proof_json;
      const nextProfileLease: PersistentIdentityContext | null = deferTeardown ? errand.principal_profile_lease : null;

      const update = await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET controller = 'completed',
             control_epoch = ?,
             private_mode = 0,
             principal_touched = 0,
             reconciliation_required = 0,
             input_draining = ?,
             effect_state = ?,
             effect_attempt_id = ?,
             effect_proof_json = ?,
             principal_profile_lease = ?,
             waiting_for_profile = 0,
             hold_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND control_epoch = ? AND controller = ?`,
        nextEpoch,
        deferTeardown ? 1 : 0,
        nextEffectState,
        nextEffectAttemptId,
        nextEffectProofJson,
        nextProfileLease,
        at,
        errand.id,
        expectedEpoch,
        errand.controller,
      );
      if (update.changes === 0) return { ok: false, reason: 'stale_epoch' };
      if (markPossibleSubmission && nextEffectAttemptId) {
        await detachSettleHoldApprovalsInTx(this.db, errand.id, { excludeAttemptId: nextEffectAttemptId });
      }
      const releasedWaitingErrandIds = deferTeardown
        ? []
        : await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'principal_finished',
        'principal',
        markPossibleSubmission
          ? { prior_effect_state: errand.effect_state, effect_attempt_id: nextEffectAttemptId }
          : {},
        at,
      );
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'handbackFinished'), releasedWaitingErrandIds };
    });
  }

  /** Completes deferred terminal teardown after tabs are verified closed, releasing any retained profile lease. */
  async completeTerminalTeardown(errandId: string, now: Date = new Date()): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (!TERMINAL_CONTROLLERS.has(errand.controller)) return { ok: false, reason: 'invalid_state' };
      if (errand.input_draining === 0 && errand.principal_profile_lease === null) {
        return { ok: true, errand, releasedWaitingErrandIds: [] };
      }

      await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET input_draining = 0,
             principal_profile_lease = NULL,
             updated_at = ?
         WHERE id = ? AND controller IN ('completed', 'cancelled')`,
        at,
        errand.id,
      );
      const releasedWaitingErrandIds = await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      await appendEvent(this.db, errand.id, errand.control_epoch, 'terminal_teardown_completed', 'host', {}, at);
      const updated = await this.getErrand(errand.id);
      if (!updated) throw new Error(`Errand ${errand.id} missing after completeTerminalTeardown`);
      return { ok: true, errand: updated, releasedWaitingErrandIds };
    });
  }

  async amendMandate(input: AmendMandateInput): Promise<AmendMandateResult> {
    let validatedMandate: BrowserErrandMandate | undefined;
    if (input.mandate !== undefined) {
      const validated = validateBrowserErrandMandate(input.mandate);
      if (!validated.ok) return { ok: false, code: 'invalid_mandate', message: validated.message };
      validatedMandate = validated.normalized;
    }
    const at = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, code: 'not_found', message: 'Browser errand not found' };
      if (TERMINAL_CONTROLLERS.has(errand.controller)) {
        return { ok: false, code: 'errand_terminal', message: 'Cannot amend a completed or cancelled errand' };
      }
      if (!input.isPrincipal && errand.source_agent_group_id !== input.callerAgentGroupId) {
        return { ok: false, code: 'forbidden_owner', message: 'Caller does not own this browser errand' };
      }
      if (input.requestedIdentityContext !== undefined && input.requestedIdentityContext !== errand.identity_context) {
        return {
          ok: false,
          code: 'immutable_identity_context',
          message: 'Errand identity_context is immutable; start a new errand for a different browser context',
        };
      }

      const previousMandate = parseErrandMandate(errand.mandate_json);
      const effectiveMandate = validatedMandate ?? previousMandate;
      const privilege = validateDelegatorPrivilege({
        isMainDelegator: input.isMainDelegator || input.isPrincipal === true,
        identityContext: errand.identity_context,
        spend: effectiveMandate.spend,
      });
      if (!privilege.ok) return privilege;

      const spendTightened = isSpendTightened(previousMandate.spend, effectiveMandate.spend);
      const payToolDisallowed =
        previousMandate.effects.includes('pay_via_pay_tool') && !effectiveMandate.effects.includes('pay_via_pay_tool');
      const effectsNarrowed = previousMandate.effects.some((effect) => !effectiveMandate.effects.includes(effect));
      const timeBoundsNarrowed = isTimeBoundsNarrowed(previousMandate.timeBounds, effectiveMandate.timeBounds);
      const tightened = spendTightened || effectsNarrowed || timeBoundsNarrowed;
      const nextRevision = errand.mandate_revision + 1;
      await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET mandate_json = ?,
             mandate_revision = ?,
             title = COALESCE(?, title),
             goal = COALESCE(?, goal),
             updated_at = ?
         WHERE id = ?`,
        JSON.stringify(effectiveMandate),
        nextRevision,
        input.title?.trim() || null,
        input.goal?.trim() || null,
        at,
        errand.id,
      );

      let revokedIntentIds: string[] = [];
      let supersededDecisionIds: string[] = [];
      const cancelledWatchIds: string[] = [];
      const jobIds = await resolveErrandJobIds(this.db, errand);
      const jobPlaceholders = jobIds.map(() => '?').join(', ');

      if (spendTightened || payToolDisallowed || timeBoundsNarrowed) {
        revokedIntentIds = await revokePrePressIntents(this.db, jobIds, 'mandate_narrowed', at);
      }

      // A one-use confirmation names this exact revision, even when the
      // amendment broadens authority or only changes the goal.
      if (tightened || (await this.getOpenDecision(errand.id))?.kind === 'judge_confirm') {
        supersededDecisionIds = await closeOpenDecisions(this.db, errand.id, 'superseded', at);
        if (supersededDecisionIds.length > 0) {
          if (errand.controller === 'awaiting_decision') {
            await this.db.run(
              "UPDATE gws_ea_browser_errands SET controller = 'agent', updated_at = ? WHERE id = ?",
              at,
              errand.id,
            );
          } else if (errand.controller === 'principal_claiming' && errand.claim_return_to === 'awaiting_decision') {
            await this.db.run(
              "UPDATE gws_ea_browser_errands SET claim_return_to = 'agent', updated_at = ? WHERE id = ?",
              at,
              errand.id,
            );
          }
        }
      }
      if (tightened) {
        if (await this.db.hasTable('gws_ea_browser_watches')) {
          const activeWatches = await this.db.all<{ id: string; bounds_json: string; on_match?: string }>(
            `SELECT * FROM gws_ea_browser_watches WHERE job_id IN (${jobPlaceholders}) AND status IN ('awaiting_principal','armed','checking','triggered','preparing')`,
            ...jobIds,
          );
          for (const row of activeWatches) {
            if (!shouldCancelWatchForMandate(row, effectiveMandate)) continue;
            cancelledWatchIds.push(row.id);
            await this.db.run(
              "UPDATE gws_ea_browser_watches SET status = 'cancelled', pending_request_id = NULL, updated_at = ? WHERE id = ?",
              at,
              row.id,
            );
          }
        }
      }
      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'mandate_amended',
        input.isPrincipal ? 'principal' : input.callerAgentGroupId,
        {
          mandate_revision: nextRevision,
          tightened,
          spend_tightened: spendTightened,
          effects_narrowed: effectsNarrowed,
          pay_tool_disallowed: payToolDisallowed,
          revoked_intent_ids: revokedIntentIds,
          superseded_decision_ids: supersededDecisionIds,
          cancelled_watch_ids: cancelledWatchIds,
        },
        at,
      );
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'amendMandate'),
        revokedIntentIds,
        supersededDecisionIds,
        cancelledWatchIds,
      };
    });
  }

  async recordErrandReport(input: {
    readonly errandId: string;
    readonly reportJson: string;
    readonly factsJson?: string | null;
    readonly now?: Date;
  }): Promise<void> {
    const at = (input.now ?? new Date()).toISOString();
    await this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return;
      const mergedFactsJson = mergeErrandFactsJson(errand.latest_facts_json, input.factsJson);
      await this.db.run(
        'UPDATE gws_ea_browser_errands SET latest_report_json = ?, latest_facts_json = ?, updated_at = ? WHERE id = ?',
        input.reportJson,
        mergedFactsJson,
        at,
        errand.id,
      );
    });
  }

  async completeErrand(input: {
    readonly errandId: string;
    readonly reportJson: string;
    readonly factsJson?: string | null;
    readonly now?: Date;
  }): Promise<
    | { readonly ok: true; readonly errand: BrowserErrandRow; readonly releasedWaitingErrandIds: readonly string[] }
    | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' | 'effect_outcome_unknown' }
  > {
    const at = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.effect_state === 'unknown') return { ok: false, reason: 'effect_outcome_unknown' };
      if (await hasUnresolvedWatchClaim(this.db, errand)) return { ok: false, reason: 'effect_outcome_unknown' };
      if (await hasUnresolvedPaymentIntent(this.db, errand)) return { ok: false, reason: 'effect_outcome_unknown' };
      const mergedFactsJson = mergeErrandFactsJson(errand.latest_facts_json, input.factsJson);
      if (errand.controller === 'completed') {
        await this.db.run(
          'UPDATE gws_ea_browser_errands SET latest_report_json = ?, latest_facts_json = ?, updated_at = ? WHERE id = ?',
          input.reportJson,
          mergedFactsJson,
          at,
          errand.id,
        );
        return { ok: true, errand: (await this.getErrand(errand.id)) ?? errand, releasedWaitingErrandIds: [] };
      }
      if (errand.controller !== 'agent') return { ok: false, reason: 'invalid_state' };
      const nextEpoch = errand.control_epoch + 1;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'completed', control_epoch = ?, claim_return_to = NULL, private_mode = 0, judge_in_flight = 0, input_draining = 0, principal_profile_lease = NULL, waiting_for_profile = 0, hold_expires_at = NULL, latest_report_json = ?, latest_facts_json = ?, updated_at = ? WHERE id = ? AND controller = 'agent'",
        nextEpoch,
        input.reportJson,
        mergedFactsJson,
        at,
        errand.id,
      );
      await closeOpenDecisions(this.db, errand.id, 'withdrawn', at);
      const releasedWaitingErrandIds = await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      await appendEvent(this.db, errand.id, nextEpoch, 'errand_completed', 'agent', {}, at);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'completeErrand'), releasedWaitingErrandIds };
    });
  }

  async cancelErrand(input: {
    readonly errandId: string;
    readonly callerAgentGroupId: string;
    readonly isPrincipal?: boolean;
    readonly expectedEpoch?: number;
    readonly allowedControllers?: ReadonlySet<BrowserErrandController>;
    readonly requireExpiredHold?: boolean;
    readonly possibleSubmission?: boolean;
    readonly deferTeardown?: boolean;
    readonly now?: Date;
  }): Promise<
    | {
        readonly ok: true;
        readonly errand: BrowserErrandRow;
        readonly releasedWaitingErrandIds: readonly string[];
        readonly revokedIntentIds: readonly string[];
        readonly withdrawnSettleApprovals: readonly PendingApproval[];
      }
    | { readonly ok: false; readonly code: CancelErrandErrorCode; readonly message: string }
  > {
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, code: 'not_found', message: 'Browser errand not found' };
      if (!input.isPrincipal && errand.source_agent_group_id !== input.callerAgentGroupId) {
        return { ok: false, code: 'forbidden_owner', message: 'Caller does not own this browser errand' };
      }
      if (input.expectedEpoch !== undefined && errand.control_epoch !== input.expectedEpoch) {
        return { ok: false, code: 'stale_epoch', message: 'Browser errand control epoch is stale' };
      }
      if (input.allowedControllers !== undefined && !input.allowedControllers.has(errand.controller)) {
        return { ok: false, code: 'invalid_state', message: 'Browser errand is not in a cancellable state' };
      }
      if (input.requireExpiredHold) {
        if (errand.hold_expires_at === null || !(Date.parse(errand.hold_expires_at) <= nowMs)) {
          return { ok: false, code: 'invalid_state', message: 'Browser errand hold has not expired' };
        }
      }
      if (TERMINAL_CONTROLLERS.has(errand.controller)) {
        return {
          ok: true,
          errand,
          releasedWaitingErrandIds: [],
          revokedIntentIds: [],
          withdrawnSettleApprovals: [],
        };
      }
      const nextEpoch = errand.control_epoch + 1;
      const markPossibleSubmission = input.possibleSubmission === true && input.isPrincipal === true;
      const deferTeardown = input.deferTeardown === true;
      const nextEffectState: BrowserEffectState = markPossibleSubmission ? 'unknown' : errand.effect_state;
      const nextEffectAttemptId: string | null = markPossibleSubmission
        ? `eff-${randomUUID()}`
        : errand.effect_attempt_id;
      const nextEffectProofJson: string | null = markPossibleSubmission ? null : errand.effect_proof_json;
      const nextProfileLease: PersistentIdentityContext | null = deferTeardown ? errand.principal_profile_lease : null;

      const whereClauses = ['id = ?', 'control_epoch = ?', 'controller = ?'];
      const whereParams: unknown[] = [errand.id, errand.control_epoch, errand.controller];
      if (input.requireExpiredHold) {
        whereClauses.push('hold_expires_at IS NOT NULL', 'hold_expires_at <= ?');
        whereParams.push(at);
      }
      const update = await this.db.run(
        `UPDATE gws_ea_browser_errands
         SET controller = 'cancelled',
             control_epoch = ?,
             claim_return_to = NULL,
             private_mode = 0,
             judge_in_flight = 0,
             input_draining = ?,
             effect_state = ?,
             effect_attempt_id = ?,
             effect_proof_json = ?,
             principal_profile_lease = ?,
             waiting_for_profile = 0,
             hold_expires_at = NULL,
             updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
        nextEpoch,
        deferTeardown ? 1 : 0,
        nextEffectState,
        nextEffectAttemptId,
        nextEffectProofJson,
        nextProfileLease,
        at,
        ...whereParams,
      );
      if (update.changes === 0) {
        return { ok: false, code: 'stale_epoch', message: 'Browser errand state changed concurrently' };
      }
      await closeOpenDecisions(this.db, errand.id, 'withdrawn', at);
      const withdrawnSettleApprovals = await detachSettleHoldApprovalsInTx(this.db, errand.id);
      const jobIds = await resolveErrandJobIds(this.db, errand);
      const jobPlaceholders = jobIds.map(() => '?').join(', ');
      const revokedIntentIds = await revokePrePressIntents(this.db, jobIds, 'errand_cancelled', at);
      if (await this.db.hasTable('gws_ea_browser_jobs')) {
        await this.db.run(
          `UPDATE gws_ea_browser_jobs SET cancelled = 1, updated_at = ? WHERE id IN (${jobPlaceholders})`,
          at,
          ...jobIds,
        );
      }
      const releasedWaitingErrandIds = deferTeardown
        ? []
        : await findWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'errand_cancelled',
        input.isPrincipal ? 'principal' : input.callerAgentGroupId,
        {
          revoked_intent_ids: revokedIntentIds,
          ...(markPossibleSubmission
            ? { prior_effect_state: errand.effect_state, effect_attempt_id: nextEffectAttemptId }
            : {}),
        },
        at,
      );
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'cancelErrand'),
        releasedWaitingErrandIds,
        revokedIntentIds,
        withdrawnSettleApprovals,
      };
    });
  }
}
