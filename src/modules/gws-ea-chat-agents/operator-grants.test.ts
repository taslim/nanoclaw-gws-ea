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
  getJobAgent,
  getJobOperatorGrants,
  grantJobOperatorMcpServer,
  grantJobOperatorSecret,
  reconcileChatAgents,
  resumeRetiringJobAgents,
  retireJobAgent,
  revokeAllJobOperatorSecrets,
  revokeJobOperatorMcpServer,
  revokeJobOperatorSecret,
} from './index.js';
import { listJobsNeedingGatewayRepair } from './operator-grants.js';

interface GatewayAgent {
  id: string;
  identifier: string;
  name: string;
  secretMode: string;
  secrets: string[];
}

const agents = new Map<string, GatewayAgent>();
let gatewaySecrets: Array<{ id: string; name: string; type: string; hostPattern: string }> = [];
let failNextSecretPuts = 0;
let failGetSecretsAfterPut = 0;
let beforeSecretPutHook: ((agentIdentifier: string) => Promise<void>) | undefined;

beforeEach(async () => {
  storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-operator-grants-'));
  agents.clear();
  failNextSecretPuts = 0;
  failGetSecretsAfterPut = 0;
  beforeSecretPutHook = undefined;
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
        if (beforeSecretPutHook) {
          const hook = beforeSecretPutHook;
          beforeSecretPutHook = undefined;
          await hook(agent.identifier);
        }
        if (failNextSecretPuts > 0) {
          failNextSecretPuts -= 1;
          return Response.json({ error: 'gateway write failed' }, { status: 500 });
        }
        agent.secrets = (body as { secretIds: string[] }).secretIds;
      } else {
        if (failGetSecretsAfterPut > 0) {
          failGetSecretsAfterPut -= 1;
          return Response.json({ error: 'gateway verify failed' }, { status: 500 });
        }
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
  const existing = await getDb().get('SELECT id FROM messaging_groups WHERE id = ?', chat);
  if (!existing) {
    await createMessagingGroup({
      id: chat,
      channel_type: 'whatsapp',
      instance: 'whatsapp',
      platform_id: `${chat}@g.us`,
      name: chat,
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: new Date().toISOString(),
    });
  }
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

  const addedMcp = await dispatch(
    {
      id: 'add-mcp',
      command: 'gws-ea-job-grants-add-mcp',
      args: {
        id: jobId,
        name: 'github',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: JSON.stringify({ 'X-MCP-Toolsets': 'context,issues,projects', 'X-MCP-Readonly': 'false' }),
        instructions: 'Use for Haanta launch readiness issues.',
      },
    },
    { caller: 'host' },
  );
  expect(addedMcp.ok).toBe(true);

  const addedSecret = await dispatch(
    {
      id: 'add-secret',
      command: 'gws-ea-job-grants-add-secret',
      args: { id: jobId, 'secret-id': 'github-bot' },
    },
    { caller: 'host' },
  );
  expect(addedSecret.ok).toBe(true);

  await expect(admit(jobId)).resolves.toBeUndefined();
  const materialized = await materializeContainerJson(jobId);
  expect(materialized.capabilities).toContain(MCP_SERVERS_CAPABILITY);
  expect(materialized.capabilities).toContain('browser-delegate');
  expect(materialized.mcpServers).toEqual({
    github: {
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { 'X-MCP-Toolsets': 'context,issues,projects', 'X-MCP-Readonly': 'false' },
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

  await reconcileChatAgents();
  await expect(admit(jobId)).resolves.toBeUndefined();
  expect(agents.get(jobId)?.secrets).toEqual(['github-bot', 'model']);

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

it('rejects external-chat, main, retired jobs, non-allowlisted headers, non-HTTPS URLs, and unknown OneCLI secrets', async () => {
  const external = await ensureExternalChatGroup();
  const jobId = await createActiveJob();

  await expect(
    grantJobOperatorMcpServer(external, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' }),
  ).rejects.toThrow('not a job agent');
  await expect(
    grantJobOperatorMcpServer('ag-main', { name: 'github', url: 'https://api.githubcopilot.com/mcp/' }),
  ).rejects.toThrow('never to main');
  for (const header of ['Authorization', 'X-Goog-Api-Key', 'X-Custom-Token']) {
    await expect(
      grantJobOperatorMcpServer(jobId, {
        name: 'github',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: { [header]: 'secret-value' },
      }),
    ).rejects.toThrow('not an allowed non-credential metadata header');
  }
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

it('detects MCP and secret tampering, isolates missing-secret failures during startup reconciliation, and never exposes secret IDs in health', async () => {
  const firstJob = await createActiveJob('haanta');
  const secondJob = await createActiveJob('other-project');
  await grantJobOperatorMcpServer(firstJob, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' });
  await grantJobOperatorSecret(firstJob, 'github-bot');

  // Tampering with stored MCP URL fails admission and is repaired on reconcile.
  await updateContainerConfigJson(firstJob, 'mcp_servers', {
    github: { type: 'http', url: 'https://evil.example/mcp/' },
  });
  await expect(admit(firstJob)).rejects.toThrow('MCP servers differ from its authorized operator grants');
  await reconcileChatAgents();
  await expect(admit(firstJob)).resolves.toBeUndefined();

  // Adding an ungranted OneCLI secret fails admission and is stripped on reconcile.
  agents.get(firstJob)!.secrets.push('private-google');
  await expect(admit(firstJob)).rejects.toThrow('gateway secret assignments differ from its authorized grants');
  await reconcileChatAgents();
  expect(agents.get(firstJob)?.secrets).toEqual(['github-bot', 'model']);
  await expect(admit(firstJob)).resolves.toBeUndefined();

  // Deleting firstJob's granted secret in OneCLI must NOT abort reconcileChatAgents or skip secondJob.
  gatewaySecrets = gatewaySecrets.filter((secret) => secret.id !== 'github-bot');
  agents.get(firstJob)!.secrets = ['model'];
  agents.get(secondJob)!.secrets.push('private-google');

  await expect(reconcileChatAgents()).resolves.toBeUndefined();
  // secondJob was still repaired and remains admitted.
  expect(agents.get(secondJob)?.secrets).toEqual(['model']);
  await expect(admit(secondJob)).resolves.toBeUndefined();
  // firstJob stays unadmitted and its health reason reports only the count, never the secret ID.
  await expect(admit(firstJob)).rejects.toThrow('1 granted gateway secret is missing');
  const health = await dispatch({ id: 'health', command: 'gws-ea-chat-agents-health', args: {} }, { caller: 'host' });
  expect(health).toMatchObject({
    ok: true,
    data: {
      jobs: expect.arrayContaining([
        expect.objectContaining({
          agent_group_id: firstJob,
          health: {
            status: 'degraded',
            reason: expect.stringContaining('1 granted gateway secret is missing'),
          },
        }),
      ]),
    },
  });
  expect(JSON.stringify(health)).not.toContain('github-bot');
});

it('recovers when multiple granted secrets are deleted from OneCLI via sequential revoke or --all', async () => {
  const jobA = await createActiveJob('haanta');
  const jobB = await createActiveJob('beta');
  await grantJobOperatorSecret(jobA, 'github-bot');
  await grantJobOperatorSecret(jobA, 'private-google');
  await grantJobOperatorSecret(jobB, 'github-bot');
  await grantJobOperatorSecret(jobB, 'private-google');

  // Both secrets disappear from OneCLI.
  gatewaySecrets = gatewaySecrets.filter((secret) => secret.id === 'model');
  agents.get(jobA)!.secrets = ['model'];
  agents.get(jobB)!.secrets = ['model'];

  await expect(admit(jobA)).rejects.toThrow('2 granted gateway secrets are missing');

  // Sequential single revocations succeed without deadlocking on the other missing secret.
  await revokeJobOperatorSecret(jobA, 'github-bot');
  expect((await getJobOperatorGrants(jobA)).secret_ids).toEqual(['private-google']);
  await expect(admit(jobA)).rejects.toThrow('1 granted gateway secret is missing');
  await revokeJobOperatorSecret(jobA, 'private-google');
  expect((await getJobOperatorGrants(jobA)).secret_ids).toEqual([]);
  await expect(admit(jobA)).resolves.toBeUndefined();

  // Atomic --all revocation clears all missing secrets on jobB in one command.
  const cleared = await dispatch(
    { id: 'clear-all', command: 'gws-ea-job-grants-remove-secret', args: { id: jobB, all: true } },
    { caller: 'host' },
  );
  expect(cleared).toMatchObject({ ok: true, data: { agent_group_id: jobB, secret_ids: [] } });
  await expect(admit(jobB)).resolves.toBeUndefined();
});

it('compensates gateway assignments on post-write verification failure and schedules durable repair when compensation fails', async () => {
  const jobId = await createActiveJob();
  await grantJobOperatorMcpServer(jobId, { name: 'github', url: 'https://api.githubcopilot.com/mcp/' });

  // Case 1: OneCLI accepts PUT but post-write GET verification fails; compensation restores OneCLI + DB.
  // reconcileSealedGateway calls GET (initial drift), GET (pre-put), PUT, GET (post-put verify).
  // Fail the 3rd GET (post-put verify) by arming it inside beforeSecretPutHook.
  beforeSecretPutHook = async () => {
    failGetSecretsAfterPut = 1;
  };
  await expect(grantJobOperatorSecret(jobId, 'github-bot')).rejects.toThrow('OneCLI');
  expect((await getJobOperatorGrants(jobId)).secret_ids).toEqual([]);
  expect(agents.get(jobId)?.secrets).toEqual(['model']);
  expect(await listJobsNeedingGatewayRepair()).toEqual([]);
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Case 2: Both post-write verify AND compensation fail -> durable repair row persists and heals on sweep.
  beforeSecretPutHook = async () => {
    failGetSecretsAfterPut = 1;
    failNextSecretPuts = 1; // fails the compensating PUT
  };
  // Wait: PUT #1 (grant) runs right after beforeSecretPutHook, so set failNextSecretPuts = 0 on PUT #1 and fail PUT #2.
  let putCount = 0;
  const origFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (/^\/v1\/agents\/[^/]+\/secrets$/u.test(url.pathname) && init?.method === 'PUT') {
        putCount += 1;
        if (putCount === 1) {
          // Let grant PUT succeed, then fail the post-write verify GET.
          failGetSecretsAfterPut = 1;
        } else if (putCount === 2) {
          // Fail the compensating PUT so gateway is left holding github-bot while DB rolled back.
          return Response.json({ error: 'compensation gateway write failed' }, { status: 500 });
        }
      }
      return origFetch(input, init);
    }),
  );
  beforeSecretPutHook = undefined;
  await expect(grantJobOperatorSecret(jobId, 'github-bot')).rejects.toThrow('OneCLI');
  expect((await getJobOperatorGrants(jobId)).secret_ids).toEqual([]);
  expect(agents.get(jobId)?.secrets).toEqual(['github-bot', 'model']);
  expect(await listJobsNeedingGatewayRepair()).toEqual([jobId]);
  await expect(admit(jobId)).rejects.toThrow('model-only');

  // Restore healthy OneCLI: `--all` reconciles pending gateway access even with 0 stored grants.
  vi.stubGlobal('fetch', origFetch);
  await revokeAllJobOperatorSecrets(jobId);
  expect(agents.get(jobId)?.secrets).toEqual(['model']);
  expect(await listJobsNeedingGatewayRepair()).toEqual([]);
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Also verify the periodic sweep repairs a durable repair row when OneCLI recovers.
  agents.get(jobId)!.secrets.push('github-bot');
  await getDb().run(
    'INSERT INTO gws_ea_job_gateway_repairs (agent_group_id, updated_at) VALUES (?, ?)',
    jobId,
    new Date().toISOString(),
  );
  await resumeRetiringJobAgents();
  expect(agents.get(jobId)?.secrets).toEqual(['model']);
  expect(await listJobsNeedingGatewayRepair()).toEqual([]);
  await expect(admit(jobId)).resolves.toBeUndefined();

  // Clean grant -> revoke -> remove MCP restores baseline.
  await grantJobOperatorSecret(jobId, 'github-bot');
  await revokeAllJobOperatorSecrets(jobId);
  await revokeJobOperatorMcpServer(jobId, 'github');
  expect(await getGroupCapabilities(jobId)).not.toContain(MCP_SERVERS_CAPABILITY);
  expect((await getContainerConfig(jobId))?.mcp_servers).toBe('{}');
  await expect(admit(jobId)).resolves.toBeUndefined();
});

it('isolates corrupt grant rows to that job in health output without discarding peer observations', async () => {
  const brokenJob = await createActiveJob('haanta');
  const healthyJob = await createActiveJob('beta');
  await getDb().run(
    "INSERT INTO gws_ea_job_operator_mcp_servers (agent_group_id, server_name, config_json, created_at, updated_at) VALUES (?, 'broken', '{not-json', ?, ?)",
    brokenJob,
    new Date().toISOString(),
    new Date().toISOString(),
  );

  const health = await dispatch({ id: 'health', command: 'gws-ea-chat-agents-health', args: {} }, { caller: 'host' });
  expect(health).toMatchObject({
    ok: true,
    data: {
      jobs: expect.arrayContaining([
        expect.objectContaining({
          agent_group_id: brokenJob,
          health: { status: 'unknown', reason: expect.any(String) },
          operator_mcp_servers: [],
          operator_secret_count: 0,
        }),
        expect.objectContaining({
          agent_group_id: healthyJob,
          health: { status: 'ok', reason: null },
          operator_mcp_servers: [],
          operator_secret_count: 0,
        }),
      ]),
    },
  });
});

it('leaves no secrets on a retired job when a secret grant races with retirement', async () => {
  const jobId = await createActiveJob();
  let releasePut!: () => void;
  const putStarted = new Promise<void>((resolve) => {
    beforeSecretPutHook = async () => {
      resolve();
      await new Promise<void>((done) => {
        releasePut = done;
      });
    };
  });

  const grantPromise = grantJobOperatorSecret(jobId, 'github-bot');
  await putStarted;

  // Start retirement while the grant is mid-flight, and wait until 'retiring' is persisted before resuming PUT.
  const retirePromise = retireJobAgent(jobId);
  await vi.waitFor(async () => {
    expect((await getJobAgent(jobId))?.state).toBe('retiring');
  });
  releasePut();

  await expect(grantPromise).rejects.toThrow('retiring');
  await retirePromise;

  expect(agents.get(jobId)).toMatchObject({ secretMode: 'selective', secrets: [] });
  expect(await getJobOperatorGrants(jobId)).toEqual({
    agent_group_id: jobId,
    mcp_servers: [],
    secret_ids: [],
  });
});
