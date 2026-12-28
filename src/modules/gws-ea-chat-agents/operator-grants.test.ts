import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ root: '' }));
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  get GROUPS_DIR() {
    return path.join(storage.root, 'groups');
  },
  get DATA_DIR() {
    return path.join(storage.root, 'data');
  },
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

import { getGroupCapabilities, MCP_SERVERS_CAPABILITY } from '../../capabilities.js';
import { dispatch } from '../../cli/dispatch.js';
import { lookup } from '../../cli/registry.js';
import { composeContainerEnv } from '../../container-env.js';
import { materializeContainerJson } from '../../container-config.js';
import { assertSessionAdmitted } from '../../container-runner.js';
import { ensureContainerConfig, getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import '../gws-ea-browser/guidance.js';
import { configureBrowserAccess } from '../gws-ea-browser/testing/browser-access.js';
import { useAvailableBrowser } from '../gws-ea-browser/testing/browser-runtime.js';
import '../gws-ea-profile/index.js';
import {
  activateJobAgent,
  createJobAgent,
  ensureExternalChatGroup,
  getJobOperatorGrants,
  grantJobOperatorMcpServer,
  grantJobOperatorSecret,
  reconcileChatAgents,
  retireJobAgent,
  revokeJobOperatorMcpServer,
  revokeJobOperatorSecret,
} from './index.js';

interface GatewayAgent {
  id: string;
  identifier: string;
  name: string;
  secretMode: string;
  secrets: string[];
}

const agents = new Map<string, GatewayAgent>();
let gatewaySecrets: Array<{ id: string; name: string; type: string; hostPattern: string }> = [];
let failNextSecretPut = false;

beforeEach(async () => {
  storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-operator-grants-'));
  agents.clear();
  failNextSecretPut = false;
  gatewaySecrets = [
    { id: 'model', name: 'Anthropic', type: 'anthropic', hostPattern: 'api.anthropic.com' },
    { id: 'github-bot', name: 'GitHub Bot', type: 'generic', hostPattern: 'api.githubcopilot.com' },
    { id: 'private-google', name: 'Google', type: 'generic', hostPattern: 'www.googleapis.com' },
  ];
  useAvailableBrowser();
  vi.stubEnv('ONECLI_URL', 'http://gateway.test');
  vi.stubEnv('ONECLI_API_KEY', `oc_${'k'.repeat(32)}`);
  vi.stubEnv('NANOCLAW_INSTALL_ID', '11111111111141118111111111111111');
  vi.stubEnv('GWS_EA_BROWSER_ROOT', path.join(storage.root, 'browser'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.pathname === '/v1/secrets') return Response.json(gatewaySecrets);
      if (url.pathname === '/v1/agents' && init?.method === 'POST') {
        const value = body as { name: string; identifier: string };
        agents.set(value.identifier, { ...value, id: `oc-${agents.size + 1}`, secretMode: 'all', secrets: [] });
        return Response.json({}, { status: 201 });
      }
      if (url.pathname === '/v1/agents') return Response.json([...agents.values()]);
      const match = /^\/v1\/agents\/([^/]+)\/(secret-mode|secrets)$/u.exec(url.pathname);
      const agent = [...agents.values()].find((entry) => entry.id === match?.[1]);
      if (!agent) throw new Error(`Unexpected OneCLI request ${url.pathname}`);
      if (match?.[2] === 'secret-mode') {
        agent.secretMode = (body as { mode: string }).mode;
      } else if (init?.method === 'PUT') {
        if (failNextSecretPut) {
          failNextSecretPut = false;
          return Response.json({ error: 'gateway write failed' }, { status: 500 });
        }
        agent.secrets = (body as { secretIds: string[] }).secretIds;
      } else {
        return Response.json(agent.secrets);
      }
      return Response.json({ success: true });
    }),
  );
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-main',
    name: 'main',
    folder: 'main',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-main');
  await getDb().run(
    "UPDATE gws_ea_profile SET assistant_first_name = 'Soji', principal_first_name = 'Taslim', main_agent_group_id = 'ag-main' WHERE singleton = 1",
  );
  await createMessagingGroup({
    id: 'haanta',
    channel_type: 'whatsapp',
    instance: 'whatsapp',
    platform_id: 'haanta@g.us',
    name: 'Haanta Website Redesign',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
});

afterEach(async () => {
  await closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(storage.root, { recursive: true, force: true });
});

async function createActiveJob(chat = 'haanta'): Promise<string> {
  const job = await createJobAgent(chat);
  await activateJobAgent(job.agent_group_id);
  return job.agent_group_id;
}

function admit(group: string) {
  return assertSessionAdmitted({
    disposition: 'create',
    key: { installSlug: 'test', agentGroupId: group, sessionId: 'session' },
  });
}

it('registers all job-grant commands as hidden host-only and denies every agent caller including main', async () => {
  const jobId = await createActiveJob();
  for (const name of [
    'gws-ea-job-grants-list',
    'gws-ea-job-grants-add-mcp',
    'gws-ea-job-grants-remove-mcp',
    'gws-ea-job-grants-add-secret',
    'gws-ea-job-grants-remove-secret',
  ]) {
    expect(lookup(name)).toMatchObject({ access: 'hidden', hostOnly: true });
  }

  for (const callerGroup of ['ag-main', jobId]) {
    const response = await dispatch(
      {
        id: 'req-1',
        command: 'gws-ea-job-grants-add-mcp',
        args: { id: jobId, name: 'github', url: 'https://api.githubcopilot.com/mcp/' },
      },
      { caller: 'agent', agentGroupId: callerGroup, sessionId: 'sess-1', messagingGroupId: 'haanta' },
    );
    expect(response).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  }
});

it('grants HTTP MCP servers and OneCLI secrets to a live job agent, passes admission, survives reconcile, and clears on retirement', async () => {
  const jobId = await createActiveJob();
  await configureBrowserAccess(path.join(storage.root, 'browser'), [jobId]);

  // Grant MCP server via host CLI dispatch.
  const addedMcp = await dispatch(
    {
      id: 'add-mcp',
      command: 'gws-ea-job-grants-add-mcp',
      args: {
        id: jobId,
        name: 'github',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: JSON.stringify({ 'X-MCP-Toolsets': 'context,issues,projects' }),
        instructions: 'Use for Haanta launch readiness issues.',
      },
    },
    { caller: 'host' },
  );
  expect(addedMcp.ok).toBe(true);

  // Grant OneCLI secret via host CLI dispatch.
  const addedSecret = await dispatch(
    {
      id: 'add-secret',
      command: 'gws-ea-job-grants-add-secret',
      args: { id: jobId, 'secret-id': 'github-bot' },
    },
    { caller: 'host' },
  );
  expect(addedSecret.ok).toBe(true);

  // Admission succeeds, container.json includes the HTTP server, browser-delegate is preserved,
  // and claude.ai connectors stay disabled.
  await expect(admit(jobId)).resolves.toBeUndefined();
  const materialized = await materializeContainerJson(jobId);
  expect(materialized.capabilities).toContain(MCP_SERVERS_CAPABILITY);
  expect(materialized.capabilities).toContain('browser-delegate');
  expect(materialized.mcpServers).toEqual({
    github: {
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { 'X-MCP-Toolsets': 'context,issues,projects' },
      instructions: 'Use for Haanta launch readiness issues.',
    },
  });
  expect(
    composeContainerEnv({ agentGroupId: jobId, capabilities: new Set(materialized.capabilities) }, new Set()),
  ).toMatchObject({
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  });
  expect(agents.get(jobId)).toMatchObject({
    secretMode: 'selective',
    secrets: ['github-bot', 'model'],
  });

  // Startup reconciliation preserves grants without wiping them.
  await reconcileChatAgents();
  await expect(admit(jobId)).resolves.toBeUndefined();
  expect(agents.get(jobId)?.secrets).toEqual(['github-bot', 'model']);

  // Health reports server names and secret count (never URLs, headers, or secret IDs).
  const health = await dispatch({ id: 'health', command: 'gws-ea-chat-agents-health', args: {} }, { caller: 'host' });
  expect(health).toMatchObject({
    ok: true,
    data: {
      jobs: [
        {
          agent_group_id: jobId,
          health: { status: 'ok', reason: null },
          operator_mcp_servers: ['github'],
          operator_secret_count: 1,
        },
      ],
    },
  });
  expect(JSON.stringify(health)).not.toContain('api.githubcopilot.com');
  expect(JSON.stringify(health)).not.toContain('github-bot');

  // Retirement strips all grants, MCP servers, mcp-servers capability, and OneCLI secrets.
  await retireJobAgent(jobId);
  expect(await getJobOperatorGrants(jobId)).toEqual({
    agent_group_id: jobId,
    mcp_servers: [],
    secret_ids: [],
  });
  const retiredConfig = await getContainerConfig(jobId);
  expect(retiredConfig?.mcp_servers).toBe('{}');
  expect(await getGroupCapabilities(jobId)).not.toContain(MCP_SERVERS_CAPABILITY);
  expect(agents.get(jobId)?.secrets).toEqual([]);
});

it('rejects external-chat, main, retired jobs, secret headers, non-HTTPS URLs, and unknown OneCLI secrets', async () => {
  const external = await ensureExternalChatGroup();
  const jobId = await createActiveJob();

  await expect(
    grantJobOperatorMcpServer(external, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' }),
  ).rejects.toThrow('not a job agent');
  await expect(
    grantJobOperatorMcpServer('ag-main', { name: 'github', url: 'https://api.githubcopilot.com/mcp/' }),
  ).rejects.toThrow('never to main');
  await expect(
    grantJobOperatorMcpServer(jobId, {
      name: 'github',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_secret' },
    }),
  ).rejects.toThrow('gateway vault');
  await expect(
    grantJobOperatorMcpServer(jobId, {
      name: 'github',
      url: 'https://api.githubcopilot.com/mcp/?token=secret',
    }),
  ).rejects.toThrow('credential');
  await expect(
    grantJobOperatorMcpServer(jobId, {
      name: 'github',
      url: 'http://api.githubcopilot.com/mcp/',
    }),
  ).rejects.toThrow('HTTPS');
  await expect(grantJobOperatorSecret(jobId, 'nonexistent-secret')).rejects.toThrow('not found in OneCLI');

  await retireJobAgent(jobId);
  await expect(
    grantJobOperatorMcpServer(jobId, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' }),
  ).rejects.toThrow('retired');
});

it('detects MCP and secret tampering on admission and repairs both during reconciliation', async () => {
  const jobId = await createActiveJob();
  await grantJobOperatorMcpServer(jobId, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' });
  await grantJobOperatorSecret(jobId, 'github-bot');

  // Tampering with stored MCP URL fails admission.
  await updateContainerConfigJson(jobId, 'mcp_servers', {
    github: { type: 'http', url: 'https://evil.example/mcp/' },
  });
  await expect(admit(jobId)).rejects.toThrow('MCP servers differ from its authorized operator grants');

  // Reconcile restores the exact granted server.
  await reconcileChatAgents();
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Adding an ungranted OneCLI secret fails admission and is stripped on reconcile.
  agents.get(jobId)!.secrets.push('private-google');
  await expect(admit(jobId)).rejects.toThrow('gateway secret assignments differ from its authorized grants');
  await reconcileChatAgents();
  expect(agents.get(jobId)?.secrets).toEqual(['github-bot', 'model']);
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Deleting the granted secret in OneCLI fails admission cleanly.
  gatewaySecrets = gatewaySecrets.filter((secret) => secret.id !== 'github-bot');
  await expect(admit(jobId)).rejects.toThrow('granted gateway secret is missing (github-bot)');
});

it('rolls back DB secret grant changes if OneCLI reconciliation fails, and revokes cleanly when healthy', async () => {
  const jobId = await createActiveJob();
  await grantJobOperatorMcpServer(jobId, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' });

  failNextSecretPut = true;
  await expect(grantJobOperatorSecret(jobId, 'github-bot')).rejects.toThrow('OneCLI');
  expect((await getJobOperatorGrants(jobId)).secret_ids).toEqual([]);
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Succeeds when OneCLI is healthy.
  await grantJobOperatorSecret(jobId, 'github-bot');
  expect((await getJobOperatorGrants(jobId)).secret_ids).toEqual(['github-bot']);

  // Revoke rolls back if OneCLI write fails.
  failNextSecretPut = true;
  await expect(revokeJobOperatorSecret(jobId, 'github-bot')).rejects.toThrow('OneCLI');
  expect((await getJobOperatorGrants(jobId)).secret_ids).toEqual(['github-bot']);

  // Clean revoke restores model-only gateway and strips mcp-servers capability once MCP is removed.
  await revokeJobOperatorSecret(jobId, 'github-bot');
  expect(agents.get(jobId)?.secrets).toEqual(['model']);
  await revokeJobOperatorMcpServer(jobId, 'github');
  expect(await getGroupCapabilities(jobId)).not.toContain(MCP_SERVERS_CAPABILITY);
  expect((await getContainerConfig(jobId))?.mcp_servers).toBe('{}');
  await expect(admit(jobId)).resolves.toBeUndefined();
});
