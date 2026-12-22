/** What makes something worth an operator's attention. The numbers come from replaying 69 days of four assistants' logs. */

export const PASS_SECONDS = 300;
/** A pass that hangs would hold back every later one. */
export const PASS_DEADLINE_MS = (PASS_SECONDS - 60) * 1000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A warning opens once it was seen in this many of the last passes. */
export const WARNING_PASSES = { seen: 6, of: 12 } as const;
export const REFUSALS = { count: 3, withinMs: DAY_MS } as const;
/** Passes in a row that must agree before a health check's word is taken. */
export const HEALTH_PASSES = 2;
/**
 * The host itself says these, so there is no failed look to doubt, and a brief one is usually over before a pass
 * sees it. Waiting for a second pass would only tell the operator of a real outage later.
 */
export const OPENS_AT_ONCE: ReadonlySet<string> = new Set(['gateway_down']);
/** How long a problem stays quiet before it counts as over: less once another release runs. */
export const QUIET_MS = { sameRelease: 7 * DAY_MS, otherRelease: DAY_MS } as const;
export const WORSE = { windowMs: HOUR_MS, entries: 20, times: 10 } as const;

/** Claims the host's own record contradicts. One is enough. */
export const CLAIM_CODES: ReadonlySet<string> = new Set(['claimed_email_not_sent', 'handoff_unsettled']);

/** The agent reads these and corrects itself, or they are the design at work. */
export const ORDINARY_CODES: ReadonlySet<string> = new Set([
  // Corrected by the agent.
  'invalid-args',
  'unknown-command',
  'invalid_request',
  'stale_ref',
  'stale_epoch',
  'stale_attempt',
  'input_draining',
  'region_required',
  'region_too_large',
  'region_unmarkable',
  'code_field_needed',
  // Waiting on a person, or on something already under way.
  'approval-pending',
  'awaiting_principal',
  'awaiting_external_approval',
  'consent_required',
  'needs_principal',
  'requires_action',
  'in_progress',
  'waiting_for_profile',
  'waiting_on_earlier',
  'takeover_active',
  // The host kept a line it is meant to keep.
  'account_security',
  'already_pressed',
  'blocked_address',
  'blocked_policy',
  'card_field',
  'consent_control',
  'no_authority',
  'not_disclosed',
  'off_site_redirect',
  'origin_mismatch',
  'personal_data',
  'purchase_blocked',
  'purchase_control',
  'read_only',
  'secret_field',
  'sign_in_wall',
  'speaks_as_principal',
  'spend_forbidden',
  'unapproved_commit',
  // A person decided, or time did.
  'cancelled',
  'declined',
  'disconnect',
  'disconnected',
  'expired',
  'rejected',
  'stop_used',
  'superseded',
  'watch_spent',
  'withdrawn',
  // An ordinary ending, said as a reason.
  'normal',
]);

/** The only statuses of an answered call that mean it failed. */
export const FAILED_STATUSES: ReadonlySet<string> = new Set([
  'auth_refused',
  'browser_unavailable',
  'card_file_invalid',
  'card_file_unwritable',
  'checkpoint_failed',
  'error',
  'facts_incomplete',
  'failed',
  'nothing_arrived',
  'outcome_unknown',
  'provider_error',
  'unconfirmed',
  'unexpected_answer',
  'vault_unavailable',
  'web_unavailable',
]);
