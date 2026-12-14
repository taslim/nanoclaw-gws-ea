import { getDb } from '../../db/connection.js';
import { registerDestinationAdmissionPolicy, registerWiringAdmissionPolicy } from '../../db/wiring-admission.js';
import type { AgentDestination } from '../../types.js';
import { registerA2aRoutePolicy } from '../agent-to-agent/agent-route.js';
import { getBrowserAgentGroupId, getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { browserAvailability, browserUnavailableMessage } from './availability.js';

/**
 * Both `browser` and `browser-judge` are sealed host-managed groups:
 * - `browser` accepts errands exclusively via typed `start_browser_errand` / `manage_browser_errand`
 *   and reports exclusively via `errand_report` (zero raw unmandated A2A routes).
 * - `browser-judge` accepts only host-internal alignment verification requests (zero A2A/channel routes).
 */
export async function browserDestinationViolation(row: AgentDestination): Promise<string | undefined> {
  if (!(await getDb().hasTable('gws_ea_profile'))) return undefined;
  const judge = await getBrowserJudgeAgentGroupId();
  if (judge !== null && (row.agent_group_id === judge || (row.target_type === 'agent' && row.target_id === judge))) {
    return 'browser-judge may not have any agent or channel destinations';
  }
  const browser = await getBrowserAgentGroupId();
  if (
    browser !== null &&
    (row.agent_group_id === browser || (row.target_type === 'agent' && row.target_id === browser))
  ) {
    /** to: main, delegator */
    return 'browser uses typed start_browser_errand delegation rather than raw agent-to-agent destinations';
  }
  return undefined;
}

registerDestinationAdmissionPolicy('gws-ea-browser:separation', ({ proposed }) =>
  browserDestinationViolation(proposed),
);

registerWiringAdmissionPolicy('gws-ea-browser:errands-only', async ({ proposed }) => {
  if (!(await getDb().hasTable('gws_ea_profile'))) return;
  if (proposed.agent_group_id === (await getBrowserAgentGroupId()))
    throw new Error('browser takes work only in a delegated errand, without a channel wiring');
  if (proposed.agent_group_id === (await getBrowserJudgeAgentGroupId()))
    throw new Error('browser-judge is host-only and cannot carry a channel wiring');
});

registerA2aRoutePolicy('gws-ea-browser-judge:no-a2a', async ({ session, targetAgentGroupId }) => {
  if (!(await getDb().hasTable('gws_ea_profile'))) return undefined;
  const judge = await getBrowserJudgeAgentGroupId();
  if (judge !== null && (session.agent_group_id === judge || targetAgentGroupId === judge)) {
    return 'browser-judge accepts only host-internal alignment verification requests';
  }
  return undefined;
});

registerA2aRoutePolicy('gws-ea-browser:typed-delegation-only', async ({ session, targetAgentGroupId }) => {
  if (!(await getDb().hasTable('gws_ea_profile'))) return undefined;
  const browser = await getBrowserAgentGroupId();
  if (browser === null) return undefined;
  if (targetAgentGroupId === browser) {
    /** to: main, delegator */
    return 'Use start_browser_errand or manage_browser_errand to delegate to browser.';
  }
  if (session.agent_group_id === browser) {
    /** to: browser */
    return 'Use errand_report to report back to the delegating agent.';
  }
  return undefined;
});

/** Keep availability guard if anything probes browser routes while Chrome is missing. */
registerA2aRoutePolicy('gws-ea-browser:availability', async ({ targetAgentGroupId }) => {
  if (!(await getDb().hasTable('gws_ea_profile')) || targetAgentGroupId !== (await getBrowserAgentGroupId()))
    return undefined;
  const availability = await browserAvailability();
  return availability.available ? undefined : browserUnavailableMessage(availability.reason);
});
