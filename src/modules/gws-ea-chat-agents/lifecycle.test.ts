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
import { registerCapability } from '../../capabilities.js';
import { dispatch } from '../../cli/dispatch.js';
import { updateContainerConfigJson } from '../../db/container-configs.js';
import { closeDb, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import '../gws-ea-browser/guidance.js';
import { hasBrowserAccess } from '../gws-ea-browser/access.js';
import { DATA_DIR } from '../../config.js';
import { recordProviderCredentials } from '../../gateway-providers/onecli-provider-credentials.js';
import { agentGrantsResponse, type FakeGatewayAgent } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import { ensureExternalChatGroup, reconcileChatAgents, resumeRetiringJobAgents } from './index.js';
import { retireChatGateway } from './gateway.js';
import { activateJobAgent, createJobAgent } from './jobs.js';
import { retireJobAgent } from './retire.js';

const agents = new Map<string, FakeGatewayAgent>();
let unavailable: string | undefined;
let extraCapabilityFor: string | undefined;

registerCapability('u14-unapproved-policy', {
  description: 'Test a non-baseline policy grant',
  default: 'off',
  grantedTo: async (id) => id === extraCapabilityFor,
});

beforeEach(async () => {
  storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-lifecycle-'));
  agents.clear();
  unavailable = undefined;
  extraCapabilityFor = undefined;
  await recordProviderCredentials(DATA_DIR, 'claude', ['model']);
  vi.stubEnv('ONECLI_URL', 'http://gateway.test');
  vi.stubEnv('ONECLI_GATEWAY_URL', 'http://127.0.0.1:15001');
  vi.stubEnv('ONECLI_API_KEY', `oc_${'k'.repeat(32)}`);
  vi.stubEnv('NANOCLAW_INSTALL_ID', '11111111111141118111111111111111');
  vi.stubEnv('GWS_EA_BROWSER_ROOT', path.join(storage.root, 'browser'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.href === 'http://127.0.0.1:15001/v1/cache/invalidate' && init?.method === 'POST')
        return Response.json({ invalidated: true });
      if (url.pathname === '/v1/secrets')
        return Response.json([
          { id: 'model', name: 'Model', type: 'anthropic', hostPattern: 'api.anthropic.com' },
          { id: 'google', name: 'Private Google', type: 'generic', hostPattern: 'www.googleapis.com' },
        ]);
      if (url.pathname === '/v1/agents' && init?.method === 'POST') {
        const value = body as { name: string; identifier: string };
        agents.set(value.identifier, {
          ...value,
          id: `gateway-${agents.size}`,
          secretMode: 'selective',
          secrets: [],
          connections: [],
        });
        return Response.json({}, { status: 201 });
      }
      if (url.pathname === '/v1/agents') return Response.json([...agents.values()]);
      const grantsMatch = /^\/v1\/agents\/([^/]+)\/grants$/u.exec(url.pathname);
      if (grantsMatch && (init?.method ?? 'GET') === 'GET') {
        const agent = [...agents.values()].find((value) => value.id === decodeURIComponent(grantsMatch[1]!));
        if (!agent) throw new Error(`Unexpected gateway request ${url.pathname}`);
        if (agent.identifier === unavailable) throw new Error('Gateway observation unavailable');
        return agentGrantsResponse(agent);
      }
      const connectionGrantMatch = /^\/v1\/agents\/([^/]+)\/grants\/connections\/([^/]+)$/u.exec(url.pathname);
      if (connectionGrantMatch && init?.method === 'DELETE') {
        const agent = [...agents.values()].find((value) => value.id === decodeURIComponent(connectionGrantMatch[1]!));
        if (!agent) throw new Error(`Unexpected gateway request ${url.pathname}`);
        if (agent.identifier === unavailable) throw new Error('Gateway observation unavailable');
        agent.connections = agent.connections.filter((id) => id !== decodeURIComponent(connectionGrantMatch[2]!));
        return new Response(null, { status: 204 });
      }
      const secretGrantMatch = /^\/v1\/agents\/([^/]+)\/grants\/secrets\/([^/]+)$/u.exec(url.pathname);
      if (secretGrantMatch) {
        const agent = [...agents.values()].find((value) => value.id === decodeURIComponent(secretGrantMatch[1]!));
        const secretId = decodeURIComponent(secretGrantMatch[2]!);
        if (!agent) throw new Error(`Unexpected gateway request ${url.pathname}`);
        if (agent.identifier === unavailable) throw new Error('Gateway observation unavailable');
        if (init?.method === 'PUT') {
          if (!agent.secrets.includes(secretId)) agent.secrets.push(secretId);
          return Response.json({ success: true });
        }
        if (init?.method === 'DELETE') {
          agent.secrets = agent.secrets.filter((id) => id !== secretId);
          return Response.json({ success: true });
        }
      }
      throw new Error(`Unexpected gateway request ${url.pathname}`);
    }),
  );
  await runMigrations(await initTestDb());
  await getDb().run(
    "UPDATE gws_ea_profile SET assistant_first_name = 'Avery', assistant_last_name = NULL WHERE singleton = 1",
  );
});
afterEach(async () => {
  await closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(storage.root, { recursive: true, force: true });
});
async function job(chat: string) {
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
  const created = await createJobAgent(chat);
  await activateJobAgent(created.agent_group_id);
  return created.agent_group_id;
}
async function health() {
  const response = await dispatch(
    { id: 'u14-health', command: 'gws-ea-chat-agents-health', args: {} },
    { caller: 'host' },
  );
  if (!response.ok) throw new Error(response.error.message);
  return response.data;
}

it('reports actual capability and gateway drift separately for every job while retaining healthy groups', async () => {
  const external = await ensureExternalChatGroup();
  const mode = await job('mode');
  const assignments = await job('assignments');
  const policy = await job('policy');
  const missing = await job('missing');
  const unknown = await job('unknown');
  const healthy = await job('healthy');
  agents.get(mode)!.secretMode = 'all';
  agents.get(assignments)!.secrets.push('google');
  extraCapabilityFor = policy;
  agents.delete(missing);
  unavailable = unknown;
  expect(await health()).toMatchObject({
    external_chat: { agent_group_id: external, status: 'ok', reason: null },
    jobs: expect.arrayContaining([
      expect.objectContaining({
        agent_group_id: mode,
        health: { status: 'degraded', reason: expect.stringContaining('secret mode') },
      }),
      expect.objectContaining({
        agent_group_id: assignments,
        health: { status: 'degraded', reason: expect.stringContaining('model-only') },
      }),
      expect.objectContaining({
        agent_group_id: policy,
        health: { status: 'degraded', reason: expect.stringContaining('effective capabilities') },
      }),
      expect.objectContaining({
        agent_group_id: missing,
        health: { status: 'degraded', reason: expect.stringContaining('missing') },
      }),
      expect.objectContaining({ agent_group_id: unknown, health: { status: 'unknown', reason: expect.any(String) } }),
      expect.objectContaining({ agent_group_id: healthy, health: { status: 'ok', reason: null } }),
    ]),
  });
  expect(
    await dispatch(
      { id: 'u14-agent-health', command: 'gws-ea-chat-agents-health', args: {} },
      {
        caller: 'agent',
        agentGroupId: healthy,
        sessionId: 'session',
        messagingGroupId: 'healthy',
      },
    ),
  ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
});

it('reconciles the release shape at update startup while preserving an explicitly authorized job browser grant', async () => {
  const external = await ensureExternalChatGroup();
  const active = await job('active');
  await updateContainerConfigJson(external, 'capabilities', ['shell']);
  await updateContainerConfigJson(active, 'capabilities', ['shell', 'browser-delegate']);
  agents.get(active)!.secrets.push('google');
  await reconcileChatAgents();
  expect(await hasBrowserAccess(active)).toBe(true);
  expect(await hasBrowserAccess(external)).toBe(false);
  expect(await health()).toMatchObject({
    external_chat: { status: 'ok' },
    jobs: [{ agent_group_id: active, health: { status: 'ok' } }],
  });
});

it('reports a retired job healthy only while its gateway has no usable credential', async () => {
  await ensureExternalChatGroup();
  const retired = await job('retired');
  const agent = agents.get(retired)!;
  agent.connections.push('app');
  await retireJobAgent(retired);
  expect(agent).toMatchObject({ secrets: [], connections: [] });
  expect(await health()).toMatchObject({ jobs: [{ state: 'retired', health: { status: 'ok', reason: null } }] });
  agent.connections.push('app');
  expect(await health()).toMatchObject({
    jobs: [{ state: 'retired', health: { status: 'degraded', reason: expect.stringContaining('connection grants') } }],
  });
  agent.connections = [];
  agent.secrets = ['google'];
  expect(await health()).toMatchObject({
    jobs: [{ state: 'retired', health: { status: 'degraded', reason: expect.stringContaining('secret grants') } }],
  });
  agents.delete(retired);
  expect(await health()).toMatchObject({ jobs: [{ state: 'retired', health: { status: 'ok', reason: null } }] });
});

it('keeps a job retiring until the gateway confirms removal of its remaining connection', async () => {
  const group = await job('resumable');
  const agent = agents.get(group)!;
  agent.connections.push('app');
  const serve = fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
    init?.method === 'DELETE' && String(input).endsWith('/connections/app')
      ? new Response(null, { status: 204 })
      : serve(input, init),
  );

  await expect(retireJobAgent(group)).rejects.toThrow('connection grants');
  expect(agent).toMatchObject({ secrets: [], connections: ['app'] });
  expect(await getDb().get('SELECT state FROM gws_ea_job_agents WHERE agent_group_id=?', group)).toEqual({
    state: 'retiring',
  });

  vi.stubGlobal('fetch', serve);
  await resumeRetiringJobAgents();
  expect(agent).toMatchObject({ secrets: [], connections: [] });
  expect(await getDb().get('SELECT state FROM gws_ea_job_agents WHERE agent_group_id=?', group)).toEqual({
    state: 'retired',
  });
});

it('refuses to verify removal against a replacement gateway identity', async () => {
  const group = await job('replaced');
  const original = agents.get(group)!;
  original.connections.push('app');
  const serve = fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const answer = await serve(input, init);
    if (init?.method === 'DELETE' && String(input).endsWith('/secrets/model')) {
      agents.set(group, { ...original, id: 'replacement' });
    }
    return answer;
  });
  await expect(retireChatGateway(group)).rejects.toThrow('gateway identity changed during retirement');
});

it('continues retiring independent jobs when one gateway cleanup is unavailable', async () => {
  const broken = await job('broken-retirement');
  const healthy = await job('healthy-retirement');
  await getDb().run("UPDATE gws_ea_job_agents SET state='retiring'");
  unavailable = broken;
  await expect(resumeRetiringJobAgents()).resolves.toBeUndefined();
  expect(await getDb().get('SELECT state FROM gws_ea_job_agents WHERE agent_group_id=?', broken)).toEqual({
    state: 'retiring',
  });
  expect(await getDb().get('SELECT state FROM gws_ea_job_agents WHERE agent_group_id=?', healthy)).toEqual({
    state: 'retired',
  });
  unavailable = undefined;
  await resumeRetiringJobAgents();
  expect(await getDb().get('SELECT state FROM gws_ea_job_agents WHERE agent_group_id=?', broken)).toEqual({
    state: 'retired',
  });
});
