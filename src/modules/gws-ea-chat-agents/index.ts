import '../capabilities/index.js';
import '../gws-ea-profile/index.js';
import path from 'node:path';
import { registerProtectedGroupPolicy } from '../../cli/guard.js';
import { register } from '../../cli/registry.js';
import { TIMEZONE } from '../../config.js';
import { failedUnlessGatewayClosed, registerSessionAdmissionPolicy } from '../../container-runner.js';
import { registerDeliveryAction } from '../../delivery.js';
import { getDb } from '../../db/connection.js';
import { registerMigration } from '../../db/migrations/index.js';
import { getSession } from '../../db/sessions.js';
import { GwsEaError } from '../../gws-ea/types.js';
import { onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import { retriedWork } from '../../retried-work.js';
import { registerRequiredProjectDocSection } from '../../project-doc-sections.js';
import { resolveTimezone } from '../../timezone.js';
import { getExternalChatAgentGroupId, getGwsEaProfile } from '../gws-ea-profile/db.js';
import { registerGuidance } from '../gws-ea-profile/guidance.js';
import { escapeMarkdownInline } from '../gws-ea-profile/markdown.js';
import { chatAgentDrift } from './drift.js';
import { ensureExternalChatGroup, reconcileChatShape } from './external-chat.js';
import { retiredChatGatewayDrift } from './gateway.js';
import { safeErrorMessage } from '../../gws-ea/redact.js';
import { getJobAgent, listJobAgents } from './jobs.js';
import { chatAgentsMigration } from './migration.js';
import { jobOperatorGrantsMigration } from './operator-grants-migration.js';
import {
  listJobOperatorMcpGrants,
  listJobOperatorSecretIds,
  listJobsNeedingGatewayRepair,
  markJobGatewayRepairNeeded,
  reconcileJobGateway,
} from './operator-grants.js';
import { retireJobAgent } from './retire.js';
import { JOB_DOCUMENT_ACTIONS } from './docs.js';
import { JOB_SHEET_ACTIONS } from './sheets.js';
import { JOB_SLIDES_ACTIONS } from './slides.js';
import { jobDocumentsMigration, jobFilesMigration } from './docs-migration.js';
import { JOB_FORM_ACTIONS } from './forms.js';
import { getChat } from '../gws-ea-chats/db.js';

export { ensureExternalChatGroup } from './external-chat.js';
export {
  createJobAgent,
  activateJobAgent,
  getJobAgent,
  getJobAgentForChat,
  listJobAgents,
  type JobAgent,
} from './jobs.js';
export { retireJobAgent } from './retire.js';
export {
  getJobOperatorGrants,
  grantJobOperatorMcpServer,
  grantJobOperatorSecret,
  listJobOperatorMcpGrants,
  listJobOperatorSecretIds,
  reconcileJobGateway,
  revokeAllJobOperatorSecrets,
  revokeJobOperatorMcpServer,
  revokeJobOperatorSecret,
  type GrantJobMcpInput,
  type JobOperatorGrants,
  type JobOperatorMcpGrant,
} from './operator-grants.js';
export {
  EXTERNAL_CHAT_CAPABILITIES,
  JOB_CHAT_CAPABILITIES,
  CHAT_TOOLS_CAPABILITY,
  JOB_DOCUMENTS_CAPABILITY,
} from './shape.js';

registerMigration(chatAgentsMigration);
registerMigration(jobDocumentsMigration);
registerMigration(jobFilesMigration);
registerMigration(jobOperatorGrantsMigration);
for (const [action, handler, guard] of [
  ...JOB_DOCUMENT_ACTIONS,
  ...JOB_SHEET_ACTIONS,
  ...JOB_FORM_ACTIONS,
  ...JOB_SLIDES_ACTIONS,
])
  registerDeliveryAction(action, handler, guard);

async function kind(group: string): Promise<'external-chat' | 'job' | undefined> {
  if (group === (await getExternalChatAgentGroupId())) return 'external-chat';
  return (await getJobAgent(group)) ? 'job' : undefined;
}

const gatewaySync = retriedWork('Job agent gateway grants not synced');

async function syncOneJobGateway(agentGroupId: string): Promise<void> {
  try {
    await reconcileJobGateway(agentGroupId);
    gatewaySync.over(agentGroupId);
    // eslint-disable-next-line no-catch-all/no-catch-all -- isolate one job's gateway failure so peer jobs and host startup continue; admission stays closed until synced.
  } catch (error) {
    await markJobGatewayRepairNeeded(agentGroupId);
    failedUnlessGatewayClosed(gatewaySync, agentGroupId, { agentGroupId, error });
  }
}

export async function reconcilePendingJobGateways(): Promise<void> {
  for (const agentGroupId of await listJobsNeedingGatewayRepair()) {
    await syncOneJobGateway(agentGroupId);
  }
}

export async function reconcileChatAgents(): Promise<void> {
  const external = await ensureExternalChatGroup();
  await reconcileChatShape(external, 'external-chat');
  await resumeRetiringJobAgents();
  for (const job of await listJobAgents()) {
    if (job.state === 'retired' || job.state === 'retiring') continue;
    await reconcileChatShape(job.agent_group_id, 'job');
    if (job.state === 'creating' && (await getChat(job.messaging_group_id))?.state === 'moving') continue;
    await syncOneJobGateway(job.agent_group_id);
  }
}

const retirement = retriedWork('Job agent not retired');

/** Each chat lifecycle sweep re-runs this, so a retirement or gateway repair that failed resumes. */
export async function resumeRetiringJobAgents(): Promise<void> {
  for (const job of await listJobAgents()) {
    if (job.state === 'retired') continue;
    const chat = await getChat(job.messaging_group_id);
    const unserved =
      chat &&
      (chat.state === 'detached' ||
        chat.state === 'declined' ||
        (job.state === 'active'
          ? chat.serving_agent_group_id !== job.agent_group_id
          : job.state === 'creating' && chat.state !== 'moving'));
    if (job.state !== 'retiring' && !unserved) continue;
    try {
      await retireJobAgent(job.agent_group_id);
      retirement.over(job.agent_group_id);
      gatewaySync.over(job.agent_group_id);
      // eslint-disable-next-line no-catch-all/no-catch-all -- retiring jobs retain their pending state; one failed cleanup must not starve its peers.
    } catch (error) {
      if (error instanceof GwsEaError && error.code === 'instance_busy')
        log.info('Job retirement waits for the current instance operation', { agentGroupId: job.agent_group_id });
      else failedUnlessGatewayClosed(retirement, job.agent_group_id, { agentGroupId: job.agent_group_id, error });
    }
  }
  await reconcilePendingJobGateways();
}

// As with external-email, creating the chat agents needs no published main: a new
// assistant's host starts before main exists, and publishing main names them.
// Chat admission waits for the bound principal separately (`decideJoin`).
onHostStart(async () => {
  if (!(await getDb().hasTable('gws_ea_profile'))) return;
  await reconcileChatAgents();
});

registerProtectedGroupPolicy('gws-ea-chat-agents:host-owned', async (group) =>
  (await kind(group)) ? 'chat agents are configured only by the host' : undefined,
);

export async function chatAgentHealth(group: string, sessionProvider?: string | null): Promise<string[]> {
  const type = await kind(group);
  if (!type) return [];
  const job = type === 'job' ? await getJobAgent(group) : undefined;
  const state = job && job.state !== 'active' ? [`its job-agent state is ${job.state}`] : [];
  return [...state, ...(await chatAgentDrift(group, type, sessionProvider))];
}

registerSessionAdmissionPolicy('gws-ea-chat-agents:authorized-shape', async ({ key }) => {
  const session = await getSession(key.sessionId);
  const problems = await chatAgentHealth(key.agentGroupId, session?.agent_provider);
  if (problems.length > 0) throw new Error(`Chat agent may not start: ${problems.join('; ')}`);
});

registerRequiredProjectDocSection('gws-ea-chat-agents:principal', async (group) => {
  if (!(await kind(group.id))) return undefined;
  const profile = await getGwsEaProfile();
  const principal =
    profile.principal_display_name === null ? 'the principal' : escapeMarkdownInline(profile.principal_display_name);
  const pronouns = profile.principal_pronouns === null ? '' : ` (${escapeMarkdownInline(profile.principal_pronouns)})`;
  return {
    name: 'Principal',
    body: `You work for ${principal}${pronouns}, whose home time zone is ${resolveTimezone(profile.principal_timezone ?? TIMEZONE)}.`,
  };
});
for (const [type, file] of [
  ['external-chat', 'external-chat.guidance.md'],
  ['job', 'job.guidance.md'],
] as const)
  registerGuidance(`gws-ea-chat-agents:${type}-guidance`, {
    agent: type,
    heading: type === 'job' ? 'Job Chat' : 'External Chat',
    file: path.join('src', 'modules', 'gws-ea-chat-agents', file),
    receives: async (group) => (await kind(group)) === type,
  });

register({
  name: 'gws-ea-chat-agents-health',
  description: 'Read the host-owned chat agent identities and lifecycle states.',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    if (Object.keys(raw).length > 0) throw new Error('Chat agent health takes no arguments');
    return undefined;
  },
  async handler() {
    const external = await getExternalChatAgentGroupId();
    const health = async (group: string, retired = false) => {
      try {
        const problems = retired ? await retiredChatGatewayDrift(group) : await chatAgentHealth(group);
        return {
          status: problems.length ? ('degraded' as const) : ('ok' as const),
          reason: problems.length ? problems.join('; ') : null,
        };
        // eslint-disable-next-line no-catch-all/no-catch-all -- Each unavailable observation belongs to this group, not the whole report.
      } catch (error) {
        return { status: 'unknown' as const, reason: safeErrorMessage(error) };
      }
    };
    return {
      external_chat: {
        agent_group_id: external,
        ...(external
          ? await health(external)
          : { status: 'degraded' as const, reason: 'External-chat has not been created.' }),
      },
      jobs: await Promise.all(
        (await listJobAgents()).map(async (job) => {
          try {
            const [jobHealth, mcpGrants, secretIds] = await Promise.all([
              health(job.agent_group_id, job.state === 'retired'),
              job.state === 'retired' ? Promise.resolve([]) : listJobOperatorMcpGrants(job.agent_group_id),
              job.state === 'retired' ? Promise.resolve([]) : listJobOperatorSecretIds(job.agent_group_id),
            ]);
            return {
              ...job,
              health: jobHealth,
              operator_mcp_servers: mcpGrants.map((grant) => grant.server_name),
              operator_secret_count: secretIds.length,
            };
            // eslint-disable-next-line no-catch-all/no-catch-all -- Each unavailable observation belongs to this job, not the whole report.
          } catch (error) {
            return {
              ...job,
              health: { status: 'unknown' as const, reason: safeErrorMessage(error) },
              operator_mcp_servers: [] as string[],
              operator_secret_count: 0,
            };
          }
        }),
      ),
    };
  },
});
