import { getDb } from '../../db/connection.js';
import { registerDestinationAdmissionPolicy, registerWiringAdmissionPolicy } from '../../db/wiring-admission.js';
import type { AgentDestination } from '../../types.js';
import { registerA2aRoutePolicy } from '../agent-to-agent/agent-route.js';
import { getBrowserAgentGroupId, getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { errandSource, hasBrowserAccess } from './access.js';
import { browserAvailability, browserUnavailableMessage } from './availability.js';

/** Browser is a sealed tool agent; browser-judge is host-only with zero A2A or channel edges. */
export async function browserDestinationViolation(row: AgentDestination): Promise<string | undefined> {
  if (!(await getDb().hasTable('gws_ea_profile'))) return undefined;
  const judge = await getBrowserJudgeAgentGroupId();
  if (judge !== null && (row.agent_group_id === judge || (row.target_type === 'agent' && row.target_id === judge))) {
    return 'browser-judge may not have any agent or channel destinations';
  }
  const browser = await getBrowserAgentGroupId();
  if (browser === null) return undefined;
  if (row.agent_group_id === browser) {
    if (row.target_type === 'agent' && (await hasBrowserAccess(row.target_id))) return undefined;
    return 'browser may address only the agents with browser access';
  }
  if (row.target_type !== 'agent' || row.target_id !== browser) return undefined;
  if (!(await hasBrowserAccess(row.agent_group_id))) return 'only an agent with browser access may address browser';
  if (row.session_mode !== 'per-thread') return 'an agent must address browser through a per-thread destination';
  if (row.inbound_untrusted !== 1) return 'browser reports must be marked untrusted';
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

// Browser addresses every agent with browser access, but each errand answers only the agent that opened it.
registerA2aRoutePolicy('gws-ea-browser:errand-reports', async ({ session, targetAgentGroupId }) => {
  if (!(await getDb().hasTable('gws_ea_profile')) || session.agent_group_id !== (await getBrowserAgentGroupId()))
    return undefined;
  return session.messaging_group_id === null && errandSource(session.thread_id) === targetAgentGroupId
    ? undefined
    : 'An errand reports only to the agent that delegated it.';
});

/** Keep the named destination while Chrome is missing, but refuse before a sealed errand is created. */
registerA2aRoutePolicy('gws-ea-browser:availability', async ({ targetAgentGroupId }) => {
  if (!(await getDb().hasTable('gws_ea_profile')) || targetAgentGroupId !== (await getBrowserAgentGroupId()))
    return undefined;
  const availability = await browserAvailability();
  return availability.available ? undefined : browserUnavailableMessage(availability.reason);
});
