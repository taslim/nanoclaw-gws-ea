import type { LeanBrowserOutcome } from './actions.js';
import type { AdmitDenialReason } from './errands.js';
import type { BrowserStopCause } from './operational-codes.js';

export interface AdmissionStop {
  readonly reason: Exclude<LeanBrowserOutcome, 'completed'>;
  readonly cause?: BrowserStopCause;
  readonly detail: string;
}

/** What the browser agent is told when an errand may not act, for an action and for a payment alike. */
export function admissionStop(reason: AdmitDenialReason, controller?: string): AdmissionStop {
  switch (reason) {
    case 'waiting_for_profile':
      return { reason: 'waiting_for_profile', detail: 'Another errand currently holds this profile.' };
    case 'not_agent_controlled':
    case 'not_principal_controlled':
      return {
        reason: 'needs_principal',
        cause: 'not_agent_controlled',
        detail: controller ? `Errand is currently controlled by ${controller}.` : 'Errand is not under agent control.',
      };
    case 'principal_confirmation_required':
      return {
        reason: 'needs_principal',
        cause: 'principal_confirmation_required',
        detail: 'Principal confirmation is required before committing in principal context.',
      };
    case 'effect_outcome_unknown':
      return {
        reason: 'needs_principal',
        cause: 'effect_outcome_unknown',
        detail:
          'An earlier submission may already have gone through. Observe and open the order history to find out, then settle that attempt before submitting anything else.',
      };
    case 'reconciliation_required':
      return {
        reason: 'blocked_policy',
        cause: 'reconciliation_required',
        detail: 'Observe the page after takeover and call exit_reconciliation before mutating.',
      };
    case 'spend_forbidden':
      return {
        reason: 'blocked_policy',
        cause: 'spend_forbidden',
        detail: 'This errand forbids spending. Report what it needs so its delegator can allow it.',
      };
    case 'effect_forbidden':
      return {
        reason: 'blocked_policy',
        cause: 'effect_forbidden',
        detail: 'This errand does not allow that effect. Report what it needs so its delegator can allow it.',
      };
    case 'errand_terminal':
      return { reason: 'blocked_policy', cause: 'errand_terminal', detail: 'Errand has already ended.' };
    case 'stale_epoch':
      return { reason: 'transient_error', cause: 'stale_epoch', detail: 'Errand control epoch changed.' };
    case 'not_found':
      return { reason: 'transient_error', detail: 'Browser errand record was not found.' };
    default: {
      const unreachable: never = reason;
      return { reason: 'transient_error', detail: String(unreachable) };
    }
  }
}
