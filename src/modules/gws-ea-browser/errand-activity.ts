import { isContainerRunning } from '../../container-runner.js';
import type { DbDriver } from '../../db/driver.js';
import type { BrowserErrandRow } from './errands.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';
import type { WatchStatus } from './watch-state.js';

/** The browser has independent tab, worker and durable errand lifetimes. A stored URL is never a live tab. */
export type ErrandActivity =
  | { kind: 'attention'; label: string; expiresAt: string | null }
  | { kind: 'live' }
  | { kind: 'pending'; label: string }
  | { kind: 'watch' }
  | { kind: 'history' };

export const CANCELLABLE_WATCH_STATES: ReadonlySet<WatchStatus> = new Set<WatchStatus>([
  'armed',
  'awaiting_principal',
  'checking',
  'triggered',
  'preparing',
  'blocked',
]);
const CURRENT_WATCH_STATES = [...CANCELLABLE_WATCH_STATES, 'booking', 'outcome_unknown'] satisfies WatchStatus[];
export const CURRENT_WATCH_SQL = CURRENT_WATCH_STATES.map((s) => `'${s}'`).join(',');
const PENDING_REQUEST = `EXISTS (SELECT 1 FROM gws_ea_browser_requests r WHERE r.job_id = e.id
  AND (r.answered_at IS NULL OR (r.answer_json IS NOT NULL AND r.delivered_at IS NULL)))`;
const PENDING_DECISION = `EXISTS (SELECT 1 FROM gws_ea_browser_decisions d WHERE d.errand_id = e.id
  AND d.status IN ('answered','expired') AND d.wake_delivered_at IS NULL)`;
const PENDING_PAYMENT = `EXISTS (SELECT 1 FROM gws_ea_browser_payment_intents p WHERE p.job_id = e.id
  AND p.state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL},'revoking','unconfirmed'))`;
const PENDING_WATCH = `EXISTS (SELECT 1 FROM gws_ea_browser_watches w WHERE w.job_id = e.id
  AND w.status IN (${CURRENT_WATCH_SQL}))`;

export const CAN_RETIRE_ERRAND_SQL = `e.controller IN ('agent','completed','cancelled')
  AND e.principal_profile_lease IS NULL AND e.waiting_for_profile = 0 AND e.judge_in_flight = 0
  AND e.input_draining = 0 AND e.effect_state <> 'unknown'
  AND (e.reconciliation_required = 0 OR e.controller IN ('completed','cancelled'))
  AND e.pending_handback_epoch IS NULL
  AND NOT EXISTS (SELECT 1 FROM gws_ea_browser_decisions d WHERE d.errand_id = e.id AND d.status = 'open')
  AND NOT EXISTS (SELECT 1 FROM gws_ea_browser_site_leases l WHERE l.job_id = e.id)
  AND NOT ${PENDING_REQUEST} AND NOT ${PENDING_DECISION} AND NOT ${PENDING_PAYMENT} AND NOT ${PENDING_WATCH}`;

/** A worker can exit between the committed transfer and delivery of its wake. */
export function needsErrandPage(
  errand: Pick<BrowserErrandRow, 'controller' | 'hold_expires_at' | 'pending_handback_epoch' | 'input_draining'>,
  now = Date.now(),
): boolean {
  if (errand.input_draining || errand.pending_handback_epoch !== null) return true;
  switch (errand.controller) {
    case 'principal':
    case 'principal_claiming':
    case 'awaiting_decision':
      return true;
    case 'principal_frozen':
    case 'principal_paused':
      return !errand.hold_expires_at || Date.parse(errand.hold_expires_at) > now;
    case 'agent':
    case 'principal_interrupted':
    case 'reconciling':
    case 'cancelled':
    case 'completed':
      return false;
  }
}

type ActivityRow = Pick<
  BrowserErrandRow,
  | 'id'
  | 'browser_session_id'
  | 'controller'
  | 'title'
  | 'identity_context'
  | 'hold_expires_at'
  | 'updated_at'
  | 'current_url'
  | 'pending_handback_epoch'
  | 'effect_state'
  | 'reconciliation_required'
  | 'principal_profile_lease'
  | 'waiting_for_profile'
  | 'judge_in_flight'
  | 'input_draining'
> & {
  decision_id: string | null;
  decision_expires_at: string | null;
  pending_request: number;
  pending_decision: number;
  pending_payment: number;
  pending_watch: number;
};

const attentionLabels = new Map<BrowserErrandRow['controller'], string>([
  ['principal_interrupted', 'Interrupted'],
  ['principal_frozen', 'Control paused'],
  ['principal_paused', 'Paused'],
  ['principal', 'In your control'],
  ['principal_claiming', 'Takeover requested'],
]);

function classify(row: ActivityRow, hasLiveTab: (id: string) => boolean): ErrandActivity {
  if (row.controller === 'completed' || row.controller === 'cancelled') return { kind: 'history' };
  if (row.decision_id || row.controller === 'awaiting_decision') {
    return { kind: 'attention', label: 'Decision needed', expiresAt: row.decision_expires_at };
  }
  const label = attentionLabels.get(row.controller);
  if (label)
    return {
      kind: 'attention',
      label,
      expiresAt: row.controller === 'principal_interrupted' ? null : row.hold_expires_at,
    };
  if (hasLiveTab(row.id)) return { kind: 'live' };
  if (row.pending_handback_epoch !== null || row.pending_decision)
    return { kind: 'pending', label: 'Notifying assistant' };
  if (row.effect_state === 'unknown') return { kind: 'pending', label: 'Outcome unconfirmed' };
  if (row.pending_payment) return { kind: 'pending', label: 'Payment pending' };
  if (row.waiting_for_profile) return { kind: 'pending', label: 'Waiting for the browser' };
  if (row.reconciliation_required || row.controller === 'reconciling')
    return { kind: 'pending', label: 'Checking changes' };
  if (row.pending_request || row.judge_in_flight || row.input_draining || row.principal_profile_lease) {
    return { kind: 'pending', label: 'Browser request pending' };
  }
  if (row.pending_watch) return { kind: 'watch' };
  if (row.browser_session_id && isContainerRunning(row.browser_session_id)) {
    return { kind: 'pending', label: 'Assistant working' };
  }
  return { kind: 'history' };
}

type ActivityQuery =
  | { kind: 'current' | 'attention' }
  | { kind: 'detail'; id: string }
  | { kind: 'history'; before?: Pick<ActivityRow, 'updated_at' | 'id'> };

const HISTORY_BATCH_SIZE = 50;
const NONTERMINAL = "e.controller NOT IN ('completed','cancelled')";

export async function readErrandActivity(
  db: DbDriver,
  hasLiveTab: (id: string) => boolean,
  query: ActivityQuery = { kind: 'current' },
) {
  let where = 'WHERE ' + NONTERMINAL;
  const parameters: string[] = [];
  switch (query.kind) {
    case 'detail':
      where = 'WHERE e.id = ?';
      parameters.push(query.id);
      break;
    case 'attention':
      where += ` AND (d.id IS NOT NULL OR e.controller IN ('awaiting_decision',${[...attentionLabels.keys()].map((s) => `'${s}'`).join(',')}))`;
      break;
    case 'history':
      where = query.before ? 'WHERE (e.updated_at, e.id) < (?, ?)' : '';
      if (query.before) parameters.push(query.before.updated_at, query.before.id);
      break;
    case 'current':
      break;
  }
  const pending = (check: string) =>
    query.kind === 'attention' ? '0' : `CASE WHEN ${NONTERMINAL} THEN ${check} ELSE 0 END`;
  const rows = await db.all<ActivityRow>(
    `SELECT e.id, e.browser_session_id, e.title, e.identity_context,
       CASE WHEN e.private_mode = 0 THEN e.current_url END AS current_url, e.hold_expires_at,
       e.controller, e.updated_at, e.pending_handback_epoch, e.effect_state, e.reconciliation_required,
       e.principal_profile_lease, e.waiting_for_profile, e.judge_in_flight, e.input_draining,
       d.id AS decision_id, d.expires_at AS decision_expires_at,
       ${pending(PENDING_REQUEST)} AS pending_request, ${pending(PENDING_DECISION)} AS pending_decision,
       ${pending(PENDING_PAYMENT)} AS pending_payment, ${pending(PENDING_WATCH)} AS pending_watch
     FROM gws_ea_browser_errands e
     LEFT JOIN gws_ea_browser_decisions d ON d.errand_id = e.id AND d.status = 'open'
     ${where} ORDER BY e.updated_at DESC, e.id DESC ${query.kind === 'history' ? 'LIMIT ' + HISTORY_BATCH_SIZE : ''}`,
    ...parameters,
  );
  return rows.map((row) => ({ errand: row, activity: classify(row, hasLiveTab) }));
}

export async function readErrandHistory(
  db: DbDriver,
  hasLiveTab: (id: string) => boolean,
  offset: number,
  limit: number,
) {
  let before: Pick<ActivityRow, 'updated_at' | 'id'> | undefined;
  const selected: ActivityRow[] = [];
  for (;;) {
    const batch = await readErrandActivity(db, hasLiveTab, { kind: 'history', before });
    for (const { errand, activity } of batch) {
      if (activity.kind !== 'history') continue;
      if (offset > 0) offset -= 1;
      else if (selected.length === limit) return { selected, hasOlder: true };
      else selected.push(errand);
    }
    if (batch.length < HISTORY_BATCH_SIZE) return { selected, hasOlder: false };
    before = batch[batch.length - 1].errand;
  }
}
