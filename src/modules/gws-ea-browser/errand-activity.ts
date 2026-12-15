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

const CURRENT_WATCH_STATES = [
  'armed',
  'awaiting_principal',
  'checking',
  'triggered',
  'preparing',
  'booking',
  'blocked',
  'outcome_unknown',
] as const satisfies readonly WatchStatus[];
export const CURRENT_WATCH_SQL = CURRENT_WATCH_STATES.map((s) => `'${s}'`).join(',');
const PENDING_REQUEST = `EXISTS (SELECT 1 FROM gws_ea_browser_requests r WHERE r.job_id = e.id
  AND (r.answered_at IS NULL OR (r.answer_json IS NOT NULL AND r.delivered_at IS NULL)))`;
const PENDING_DECISION = `EXISTS (SELECT 1 FROM gws_ea_browser_decisions d WHERE d.errand_id = e.id
  AND d.status IN ('answered','expired') AND d.wake_delivered_at IS NULL)`;
const PENDING_PAYMENT = `EXISTS (SELECT 1 FROM gws_ea_browser_payment_intents p WHERE p.job_id = e.id
  AND p.state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL},'revoking','unconfirmed'))`;
const PENDING_WATCH = `EXISTS (SELECT 1 FROM gws_ea_browser_watches w WHERE w.job_id = e.id
  AND w.status IN (${CURRENT_WATCH_SQL}))`;

// Used at candidate selection and again under the close transaction. Retain pending deliveries
// even if a terminal transition has already torn down the last tab.
export const CAN_RETIRE_ERRAND_SQL = `e.controller IN ('agent','completed','cancelled')
  AND e.principal_profile_lease IS NULL AND e.waiting_for_profile = 0 AND e.judge_in_flight = 0
  AND e.input_draining = 0 AND e.effect_state <> 'unknown' AND e.reconciliation_required = 0
  AND e.pending_handback_epoch IS NULL
  AND NOT EXISTS (SELECT 1 FROM gws_ea_browser_decisions d WHERE d.errand_id = e.id AND d.status = 'open')
  AND NOT EXISTS (SELECT 1 FROM gws_ea_browser_site_leases l WHERE l.job_id = e.id)
  AND NOT ${PENDING_REQUEST} AND NOT ${PENDING_DECISION} AND NOT ${PENDING_PAYMENT} AND NOT ${PENDING_WATCH}`;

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

function classify(row: ActivityRow, live: boolean): ErrandActivity {
  if (row.controller === 'completed' || row.controller === 'cancelled') return { kind: 'history' };
  if (row.decision_id || row.controller === 'awaiting_decision') {
    return { kind: 'attention', label: 'Decision needed', expiresAt: row.decision_expires_at };
  }
  const expiresAt = row.hold_expires_at;
  switch (row.controller) {
    case 'principal_interrupted':
      return { kind: 'attention', label: 'Interrupted', expiresAt: null };
    case 'principal_frozen':
      return { kind: 'attention', label: 'Control paused', expiresAt };
    case 'principal_paused':
      return { kind: 'attention', label: 'Paused', expiresAt };
    case 'principal':
      return { kind: 'attention', label: 'In your control', expiresAt };
    case 'principal_claiming':
      return { kind: 'attention', label: 'Takeover requested', expiresAt };
  }
  if (live) return { kind: 'live' };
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

export async function readErrandActivity(
  db: DbDriver,
  hasLiveTab: (id: string) => boolean,
  options: { id?: string; includeTerminal?: boolean } = {},
) {
  // Only project the fields the lists use. Reports, goals, tabs and prompts can be large and private.
  const where = options.id
    ? 'WHERE e.id = ?'
    : options.includeTerminal
      ? ''
      : "WHERE e.controller NOT IN ('completed','cancelled')";
  const rows = await db.all<ActivityRow>(
    `SELECT e.id, e.browser_session_id, e.title, e.identity_context, e.current_url, e.hold_expires_at,
       e.controller, e.updated_at, e.pending_handback_epoch, e.effect_state, e.reconciliation_required,
       e.principal_profile_lease, e.waiting_for_profile, e.judge_in_flight, e.input_draining,
       d.id AS decision_id, d.expires_at AS decision_expires_at,
       ${PENDING_REQUEST} AS pending_request, ${PENDING_DECISION} AS pending_decision,
       ${PENDING_PAYMENT} AS pending_payment, ${PENDING_WATCH} AS pending_watch
     FROM gws_ea_browser_errands e
     LEFT JOIN gws_ea_browser_decisions d ON d.errand_id = e.id AND d.status = 'open'
     ${where} ORDER BY e.updated_at DESC, e.id DESC`,
    ...(options.id ? [options.id] : []),
  );
  return rows.map((row) => ({ errand: row, activity: classify(row, hasLiveTab(row.id)) }));
}
