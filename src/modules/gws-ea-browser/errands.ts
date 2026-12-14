import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { isRecord } from '../../gws-ea/validation.js';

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
  readonly reconciliation_required: number;
  readonly judge_in_flight: number;
  readonly input_draining: number;
  readonly effect_state: BrowserEffectState;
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
}

export type ValidationErrorCode =
  | 'invalid_mandate'
  | 'forbidden_identity_context'
  | 'forbidden_spend_mode'
  | 'forbidden_owner'
  | 'immutable_identity_context'
  | 'not_found'
  | 'errand_terminal';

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
  readonly mandate: BrowserErrandMandate;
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

export interface AdmitRequest {
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly actor: AdmitActor;
  readonly effect: AdmitEffect;
  readonly confirmedByPrincipal?: boolean;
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
      readonly reason: AdmitDenialReason;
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
const PRINCIPAL_HOLD_CONTROLLERS = new Set<BrowserErrandController>([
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

function isMandateTightened(previous: BrowserErrandMandate, next: BrowserErrandMandate): boolean {
  if (isSpendTightened(previous.spend, next.spend)) return true;
  const nextEffects = new Set<BrowserActionEffect>(next.effects);
  if (previous.effects.some((effect) => !nextEffects.has(effect))) return true;
  return isTimeBoundsNarrowed(previous.timeBounds, next.timeBounds);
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

async function releaseWaitingErrandsForProfile(
  db: DbDriver,
  context: PersistentIdentityContext | null,
  at: string,
): Promise<string[]> {
  if (context === null) return [];
  const waiting = await db.all<{ id: string }>(
    `SELECT id FROM gws_ea_browser_errands
     WHERE identity_context = ? AND waiting_for_profile = 1 AND controller NOT IN ('completed','cancelled')
     ORDER BY updated_at ASC, id ASC`,
    context,
  );
  if (waiting.length === 0) return [];
  await db.run(
    'UPDATE gws_ea_browser_errands SET waiting_for_profile = 0, updated_at = ? WHERE identity_context = ? AND waiting_for_profile = 1',
    at,
    context,
  );
  return waiting.map((row) => row.id);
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
  errandId: string,
  abortReason: string,
  at: string,
): Promise<string[]> {
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN (${PRE_PRESS_PAYMENT_INTENT_STATES_SQL})`,
    errandId,
  );
  if (rows.length > 0) {
    await db.run(
      `UPDATE gws_ea_browser_payment_intents
       SET state = 'revoking', cancel_requested = 1, abort_reason = ?, updated_at = ?
       WHERE job_id = ? AND state IN (${PRE_PRESS_PAYMENT_INTENT_STATES_SQL})`,
      abortReason,
      at,
      errandId,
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

  listActiveErrands(limit = 50): Promise<BrowserErrandRow[]> {
    return this.db.all<BrowserErrandRow>(
      "SELECT * FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') ORDER BY updated_at DESC, id DESC LIMIT ?",
      limit,
    );
  }

  listRecentCompletedErrands(limit = 20): Promise<BrowserErrandRow[]> {
    return this.db.all<BrowserErrandRow>(
      "SELECT * FROM gws_ea_browser_errands WHERE controller IN ('completed', 'cancelled') ORDER BY updated_at DESC, id DESC LIMIT ?",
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

  getOpenDecision(errandId: string): Promise<BrowserDecisionRow | undefined> {
    return this.db.get<BrowserDecisionRow>(
      "SELECT * FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' LIMIT 1",
      errandId,
    );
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
    bumpEpoch: boolean,
    now: Date,
  ): Promise<TransitionResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== from) return { ok: false, reason: 'invalid_state' };
      const nextEpoch = bumpEpoch ? errand.control_epoch + 1 : expectedEpoch;
      await this.db.run(
        'UPDATE gws_ea_browser_errands SET controller = ?, control_epoch = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = ?',
        to,
        nextEpoch,
        at,
        errand.id,
        expectedEpoch,
        from,
      );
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

  async admit(request: AdmitRequest): Promise<AdmitResult> {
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
        errand.effect_state === 'unknown' &&
        (request.actor === 'payment_commit' || UNKNOWN_BLOCKED_EFFECTS.has(request.effect))
      ) {
        return { admitted: false, reason: 'effect_outcome_unknown' };
      }
      if (
        mandate.spend.mode === 'none' &&
        (request.actor === 'payment_commit' || SPEND_LOCKED_EFFECTS.has(request.effect))
      ) {
        return { admitted: false, reason: 'spend_forbidden' };
      }
      if (request.effect !== 'observe' && request.effect !== 'wake' && !mandate.effects.includes(request.effect)) {
        return { admitted: false, reason: 'effect_forbidden' };
      }
      if (
        errand.identity_context === 'principal' &&
        request.actor === 'agent' &&
        PRINCIPAL_COMMIT_EFFECTS.has(request.effect) &&
        request.confirmedByPrincipal !== true
      ) {
        return { admitted: false, reason: 'principal_confirmation_required' };
      }
      return { admitted: true, errand, mandate };
    });
  }

  async openDecision(input: OpenDecisionInput): Promise<OpenDecisionResult> {
    const at = (input.now ?? new Date()).toISOString();
    const id = input.id ?? `dec-${randomUUID()}`;
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'agent') return { ok: false, reason: 'invalid_state' };
      if (await this.getOpenDecision(input.errandId)) return { ok: false, reason: 'decision_already_open' };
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
        input.binding ? JSON.stringify(input.binding) : null,
        input.expiresAt ?? null,
        at,
      );
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'awaiting_decision', updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'agent'",
        at,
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
    const at = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== input.expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'awaiting_decision') return { ok: false, reason: 'invalid_state' };
      const decision = await this.db.get<BrowserDecisionRow>(
        "SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND errand_id = ? AND status = 'open'",
        input.decisionId,
        errand.id,
      );
      if (!decision || decision.control_epoch !== input.expectedEpoch) {
        return { ok: false, reason: 'decision_not_open' };
      }
      await this.db.run(
        "UPDATE gws_ea_browser_decisions SET status = 'answered', answer_json = ?, decided_at = ? WHERE id = ? AND status = 'open'",
        JSON.stringify(input.answer),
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

  async markInputDrained(errandId: string, now: Date = new Date()): Promise<void> {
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
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'principal_claiming') return { ok: false, reason: 'invalid_state' };
      const returnTo: ClaimReturnController = errand.claim_return_to ?? 'agent';
      if (returnTo === 'reconciling' && errand.judge_in_flight === 1) return { ok: false, reason: 'judge_in_flight' };
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = ?, claim_return_to = NULL, input_draining = 0, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal_claiming'",
        returnTo,
        at,
        errand.id,
        expectedEpoch,
      );
      if (returnTo === 'awaiting_decision') {
        await this.db.run(
          "UPDATE gws_ea_browser_decisions SET control_epoch = ? WHERE errand_id = ? AND status = 'open'",
          expectedEpoch,
          errand.id,
        );
      }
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
        const states = options.scopedPostPress3ds ? PRE_PRESS_PAYMENT_INTENT_STATES_SQL : ALL_ACTIVE_PAYMENT_STATES_SQL;
        const activeIntent = await this.db.get<{ id: string }>(
          `SELECT id FROM gws_ea_browser_payment_intents WHERE job_id = ? AND state IN (${states}) LIMIT 1`,
          errand.id,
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
          "UPDATE gws_ea_browser_errands SET controller = 'principal', claim_return_to = NULL, private_mode = 1, principal_profile_lease = ?, hold_expires_at = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal_claiming'",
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
      const nextEffect: BrowserEffectState =
        options.possibleSubmission && errand.effect_state === 'none' ? 'unknown' : errand.effect_state;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET principal_touched = 1, effect_state = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal'",
        nextEffect,
        at,
        errand.id,
        expectedEpoch,
      );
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
      false,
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
      false,
      now,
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
      true,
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
      false,
      now,
    );
  }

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
      true,
      now,
    );
  }

  async markInterruptedOnCrash(now: Date = new Date()): Promise<string[]> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const affected = await this.db.all<Pick<BrowserErrandRow, 'id' | 'control_epoch' | 'principal_profile_lease'>>(
        "SELECT id, control_epoch, principal_profile_lease FROM gws_ea_browser_errands WHERE controller IN ('principal_claiming','principal','principal_frozen','principal_paused')",
      );
      if (affected.length === 0) return [];
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'principal_interrupted', claim_return_to = NULL, private_mode = 0, judge_in_flight = 0, input_draining = 0, principal_profile_lease = NULL, updated_at = ? WHERE controller IN ('principal_claiming','principal','principal_frozen','principal_paused')",
        at,
      );
      for (const row of affected) {
        await appendEvent(this.db, row.id, row.control_epoch, 'takeover_interrupted', 'host', {}, at);
        await releaseWaitingErrandsForProfile(this.db, row.principal_profile_lease, at);
      }
      return affected.map((row) => row.id);
    });
  }

  async handbackContinue(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.controller !== 'principal') return { ok: false, reason: 'invalid_state' };
      const nextEpoch = errand.control_epoch + 1;
      const needsReconcile = errand.principal_touched === 1;
      const nextController: BrowserErrandController = needsReconcile ? 'reconciling' : 'agent';
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = ?, control_epoch = ?, private_mode = 0, reconciliation_required = ?, principal_profile_lease = NULL, hold_expires_at = NULL, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'principal'",
        nextController,
        nextEpoch,
        needsReconcile ? 1 : 0,
        at,
        errand.id,
        expectedEpoch,
      );
      const releasedWaitingErrandIds = await releaseWaitingErrandsForProfile(
        this.db,
        errand.principal_profile_lease,
        at,
      );
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'takeover_handed_back',
        'principal',
        { next_controller: nextController, effect_state: errand.effect_state },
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
          "UPDATE gws_ea_browser_errands SET controller = 'completed', principal_touched = 0, reconciliation_required = 0, effect_state = 'confirmed', effect_proof_json = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND controller = 'reconciling'",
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
      if (errand.effect_state !== 'confirmed') {
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET effect_state = 'unknown', updated_at = ? WHERE id = ? AND effect_state <> 'confirmed'",
          at,
          errand.id,
        );
      }
      await appendEvent(
        this.db,
        errand.id,
        errand.control_epoch,
        'effect_marked_unknown',
        'host',
        { reason, ...details },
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

  async listAnsweredJudgeConfirmDecisions(errandId: string): Promise<BrowserDecisionRow[]> {
    return this.db.all<BrowserDecisionRow>(
      "SELECT * FROM gws_ea_browser_decisions WHERE errand_id = ? AND kind = 'judge_confirm' AND status = 'answered' AND binding_json IS NOT NULL ORDER BY decided_at DESC, created_at DESC LIMIT 10",
      errandId,
    );
  }

  async consumeAnsweredJudgeConfirmDecision(decisionId: string, now: Date = new Date()): Promise<boolean> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const row = await this.db.get<BrowserDecisionRow>(
        "SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND kind = 'judge_confirm' AND status = 'answered'",
        decisionId,
      );
      if (!row) return false;
      let answer: Record<string, unknown> = {};
      if (row.answer_json) {
        try {
          const parsed: unknown = JSON.parse(row.answer_json);
          if (isRecord(parsed)) answer = { ...parsed };
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      if (typeof answer.consumed_at === 'string') return false;
      const updated = await this.db.run(
        "UPDATE gws_ea_browser_decisions SET status = 'superseded', answer_json = ? WHERE id = ? AND status = 'answered'",
        JSON.stringify({ ...answer, consumed_at: at }),
        decisionId,
      );
      return updated.changes > 0;
    });
  }

  async recordIndependentEffectProof(
    errandId: string,
    proof: Record<string, unknown>,
    now: Date = new Date(),
  ): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      const openUnknown = await this.db.get<{ id: string }>(
        "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' AND kind = 'unknown_disposition' LIMIT 1",
        errand.id,
      );
      if (openUnknown) {
        await this.db.run(
          "UPDATE gws_ea_browser_decisions SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'open'",
          at,
          openUnknown.id,
        );
      }
      const nextController: BrowserErrandController =
        openUnknown && errand.controller === 'awaiting_decision' ? 'agent' : errand.controller;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET effect_state = 'confirmed', effect_proof_json = ?, controller = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(proof),
        nextController,
        at,
        errand.id,
      );
      await appendEvent(this.db, errand.id, errand.control_epoch, 'effect_confirmed_independently', 'host', proof, at);
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'recordIndependentEffectProof'),
        releasedWaitingErrandIds: [],
      };
    });
  }

  async disposeUnknownEffect(
    errandId: string,
    expectedEpoch: number,
    disposition: 'did_not_submit' | 'already_submitted',
    now: Date = new Date(),
    proof?: Record<string, unknown>,
  ): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (TERMINAL_CONTROLLERS.has(errand.controller)) return { ok: false, reason: 'invalid_state' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (errand.effect_state !== 'unknown') return { ok: false, reason: 'invalid_state' };
      let releasedWaitingErrandIds: string[] = [];
      let eventEpoch = expectedEpoch;
      if (disposition === 'did_not_submit') {
        const openUnknown = await this.db.get<{ id: string }>(
          "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' AND kind = 'unknown_disposition' LIMIT 1",
          errand.id,
        );
        if (openUnknown) {
          await this.db.run(
            "UPDATE gws_ea_browser_decisions SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'open'",
            at,
            openUnknown.id,
          );
        }
        const nextController: BrowserErrandController =
          openUnknown && errand.controller === 'awaiting_decision' ? 'agent' : errand.controller;
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET effect_state = 'none', controller = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND effect_state = 'unknown'",
          nextController,
          at,
          errand.id,
          expectedEpoch,
        );
      } else {
        const nextEpoch = expectedEpoch + 1;
        eventEpoch = nextEpoch;
        await closeOpenDecisions(this.db, errand.id, 'superseded', at);
        await this.db.run(
          "UPDATE gws_ea_browser_errands SET effect_state = 'confirmed', effect_proof_json = ?, controller = 'completed', control_epoch = ?, private_mode = 0, principal_touched = 0, reconciliation_required = 0, principal_profile_lease = NULL, waiting_for_profile = 0, hold_expires_at = NULL, updated_at = ? WHERE id = ? AND control_epoch = ? AND effect_state = 'unknown'",
          JSON.stringify(proof ?? { source: 'principal_disposition', at }),
          nextEpoch,
          at,
          errand.id,
          expectedEpoch,
        );
        releasedWaitingErrandIds = await releaseWaitingErrandsForProfile(this.db, errand.principal_profile_lease, at);
      }
      await appendEvent(this.db, errand.id, eventEpoch, 'unknown_effect_disposed', 'principal', { disposition }, at);
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'disposeUnknownEffect'),
        releasedWaitingErrandIds,
      };
    });
  }

  async handbackFinished(errandId: string, expectedEpoch: number, now: Date = new Date()): Promise<HandbackResult> {
    const at = now.toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(errandId);
      if (!errand) return { ok: false, reason: 'not_found' };
      if (errand.control_epoch !== expectedEpoch) return { ok: false, reason: 'stale_epoch' };
      if (!PRINCIPAL_HOLD_CONTROLLERS.has(errand.controller)) return { ok: false, reason: 'invalid_state' };
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'completed', private_mode = 0, principal_touched = 0, reconciliation_required = 0, principal_profile_lease = NULL, hold_expires_at = NULL, updated_at = ? WHERE id = ? AND control_epoch = ?",
        at,
        errand.id,
        expectedEpoch,
      );
      const releasedWaitingErrandIds = await releaseWaitingErrandsForProfile(
        this.db,
        errand.principal_profile_lease,
        at,
      );
      await appendEvent(this.db, errand.id, expectedEpoch, 'principal_finished', 'principal', {}, at);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'handbackFinished'), releasedWaitingErrandIds };
    });
  }

  async amendMandate(input: AmendMandateInput): Promise<AmendMandateResult> {
    const validated = validateBrowserErrandMandate(input.mandate);
    if (!validated.ok) return { ok: false, code: 'invalid_mandate', message: validated.message };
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
      const privilege = validateDelegatorPrivilege({
        isMainDelegator: input.isMainDelegator || input.isPrincipal === true,
        identityContext: errand.identity_context,
        spend: validated.normalized.spend,
      });
      if (!privilege.ok) return privilege;

      const previousMandate = parseErrandMandate(errand.mandate_json);
      const tightened = isMandateTightened(previousMandate, validated.normalized);
      const nextRevision = errand.mandate_revision + 1;
      await this.db.run(
        'UPDATE gws_ea_browser_errands SET mandate_json = ?, mandate_revision = ?, title = COALESCE(?, title), goal = COALESCE(?, goal), updated_at = ? WHERE id = ?',
        JSON.stringify(validated.normalized),
        nextRevision,
        input.title?.trim() || null,
        input.goal?.trim() || null,
        at,
        errand.id,
      );

      let revokedIntentIds: string[] = [];
      let supersededDecisionIds: string[] = [];
      const cancelledWatchIds: string[] = [];
      if (tightened) {
        revokedIntentIds = await revokePrePressIntents(this.db, errand.id, 'mandate_narrowed', at);
        supersededDecisionIds = await closeOpenDecisions(this.db, errand.id, 'superseded', at);
        if (supersededDecisionIds.length > 0 && errand.controller === 'awaiting_decision') {
          await this.db.run(
            "UPDATE gws_ea_browser_errands SET controller = 'agent', updated_at = ? WHERE id = ?",
            at,
            errand.id,
          );
        }
        if (await this.db.hasTable('gws_ea_browser_watches')) {
          const activeWatches = await this.db.all<{ id: string; bounds_json: string; on_match?: string }>(
            "SELECT * FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('awaiting_principal','armed','checking','triggered','preparing')",
            errand.id,
          );
          for (const row of activeWatches) {
            if (!shouldCancelWatchForMandate(row, validated.normalized)) continue;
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
      if (errand.controller === 'completed') {
        await this.db.run(
          'UPDATE gws_ea_browser_errands SET latest_report_json = ?, latest_facts_json = COALESCE(?, latest_facts_json), updated_at = ? WHERE id = ?',
          input.reportJson,
          input.factsJson ?? null,
          at,
          errand.id,
        );
        return { ok: true, errand: (await this.getErrand(errand.id)) ?? errand, releasedWaitingErrandIds: [] };
      }
      if (errand.controller !== 'agent') return { ok: false, reason: 'invalid_state' };
      const nextEpoch = errand.control_epoch + 1;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'completed', control_epoch = ?, claim_return_to = NULL, private_mode = 0, judge_in_flight = 0, input_draining = 0, principal_profile_lease = NULL, waiting_for_profile = 0, hold_expires_at = NULL, latest_report_json = ?, latest_facts_json = COALESCE(?, latest_facts_json), updated_at = ? WHERE id = ? AND controller = 'agent'",
        nextEpoch,
        input.reportJson,
        input.factsJson ?? null,
        at,
        errand.id,
      );
      await closeOpenDecisions(this.db, errand.id, 'withdrawn', at);
      const releasedWaitingErrandIds = await releaseWaitingErrandsForProfile(
        this.db,
        errand.principal_profile_lease,
        at,
      );
      await appendEvent(this.db, errand.id, nextEpoch, 'errand_completed', 'agent', {}, at);
      return { ok: true, errand: await this.mustGetErrand(errand.id, 'completeErrand'), releasedWaitingErrandIds };
    });
  }

  async cancelErrand(input: {
    readonly errandId: string;
    readonly callerAgentGroupId: string;
    readonly isPrincipal?: boolean;
    readonly now?: Date;
  }): Promise<
    | {
        readonly ok: true;
        readonly errand: BrowserErrandRow;
        readonly releasedWaitingErrandIds: readonly string[];
        readonly revokedIntentIds: readonly string[];
      }
    | { readonly ok: false; readonly code: ValidationErrorCode; readonly message: string }
  > {
    const at = (input.now ?? new Date()).toISOString();
    return this.db.transaction(async () => {
      const errand = await this.getErrand(input.errandId);
      if (!errand) return { ok: false, code: 'not_found', message: 'Browser errand not found' };
      if (!input.isPrincipal && errand.source_agent_group_id !== input.callerAgentGroupId) {
        return { ok: false, code: 'forbidden_owner', message: 'Caller does not own this browser errand' };
      }
      if (TERMINAL_CONTROLLERS.has(errand.controller)) {
        return { ok: true, errand, releasedWaitingErrandIds: [], revokedIntentIds: [] };
      }
      const nextEpoch = errand.control_epoch + 1;
      await this.db.run(
        "UPDATE gws_ea_browser_errands SET controller = 'cancelled', control_epoch = ?, claim_return_to = NULL, private_mode = 0, judge_in_flight = 0, input_draining = 0, principal_profile_lease = NULL, waiting_for_profile = 0, hold_expires_at = NULL, updated_at = ? WHERE id = ?",
        nextEpoch,
        at,
        errand.id,
      );
      await closeOpenDecisions(this.db, errand.id, 'withdrawn', at);
      const revokedIntentIds = await revokePrePressIntents(this.db, errand.id, 'errand_cancelled', at);
      const releasedWaitingErrandIds = await releaseWaitingErrandsForProfile(
        this.db,
        errand.principal_profile_lease,
        at,
      );
      await appendEvent(
        this.db,
        errand.id,
        nextEpoch,
        'errand_cancelled',
        input.isPrincipal ? 'principal' : input.callerAgentGroupId,
        { revoked_intent_ids: revokedIntentIds },
        at,
      );
      return {
        ok: true,
        errand: await this.mustGetErrand(errand.id, 'cancelErrand'),
        releasedWaitingErrandIds,
        revokedIntentIds,
      };
    });
  }
}
