/**
 * external-email cannot drift into more reach: before any session of it
 * starts or is adopted, the host refuses one whose list or configuration
 * differs from what the host stamped, and status names each.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupervisedHandle, SupervisedSnapshot } from '../../drivers/session-events.js';

const TEST_ROOT = '/tmp/nanoclaw-gws-ea-external-email-admission-test';

// The installed OneCLI adapter captures its management endpoint at import time.
await vi.hoisted(async () => {
  const { GATEWAY_URL } = await import('../gws-ea-sealed-gateway/testing/fake-gateway.js');
  vi.stubEnv('ONECLI_URL', GATEWAY_URL);
  vi.stubEnv('ONECLI_API_KEY', 'unused');
});

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  GROUPS_DIR: '/tmp/nanoclaw-gws-ea-external-email-admission-test/groups',
  DATA_DIR: '/tmp/nanoclaw-gws-ea-external-email-admission-test/data',
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const snapshots: SupervisedSnapshot[] = [];
const prepare = vi.fn<() => Promise<SupervisedHandle>>();
vi.mock('../../drivers/index.js', () => ({
  getSessionDriver: () => ({ listSessions: async () => snapshots, capabilities: () => ({}), prepare }),
  isSessionEventsDriver: () => false,
}));

import {
  _resetAdoptionRetryStateForTesting,
  adoptRunningSessions,
  assertSessionAdmitted,
  isContainerRunning,
  killContainer,
  wakeContainer,
} from '../../container-runner.js';
import {
  ensureContainerConfig,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from '../../db/container-configs.js';
import { getSessionClaim } from '../../db/coordination.js';
import {
  closeDb,
  createAgentGroup,
  createSession,
  getAgentGroup,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getGatewayProviderRegistration, resetGatewayProvider } from '../../gateway-providers/index.js';
import {
  readProviderCredentials,
  recordProviderCredentials,
} from '../../gateway-providers/onecli-provider-credentials.js';
import { getHostStartCallbacks } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import type { AgentGroup, Session } from '../../types.js';
import { EXTERNAL_EMAIL_CAPABILITIES, externalEmailHealth, getExternalEmailAgentGroupId } from './index.js';
import '../gws-ea-profile/index.js';
import {
  APP_SECRET,
  MODEL_SECRET,
  useFakeGatewayApi,
  type FakeGateway,
} from '../gws-ea-sealed-gateway/testing/fake-gateway.js';

const GROUPS_DIR = path.join(TEST_ROOT, 'groups');
const DATA_DIR = path.join(TEST_ROOT, 'data');
const SESSION = 'sess-ee';
let gateway: FakeGateway;

const ensure = vi.fn(async () => ({
  contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
}));

async function startHost(): Promise<void> {
  const signal = new AbortController().signal;
  const deliveryAdapter = { deliver: async () => undefined };
  for (const start of getHostStartCallbacks()) await start({ db: getDb(), deliveryAdapter, signal });
}

async function externalEmail(): Promise<AgentGroup> {
  const id = await getExternalEmailAgentGroupId();
  const found = id === null ? undefined : await getAgentGroup(id);
  if (!found) throw new Error('external-email was not created');
  return found;
}

function admit(agentGroupId: string): Promise<void> {
  return assertSessionAdmitted({
    disposition: 'create',
    key: { installSlug: 'test-install', agentGroupId, sessionId: SESSION },
  });
}

async function sessionFor(agentGroupId: string): Promise<Session> {
  const session: Session = {
    id: SESSION,
    agent_group_id: agentGroupId,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };
  await createSession(session);
  return session;
}

function fakeHandle(agentGroupId: string): { handle: SupervisedHandle; stopped: string[] } {
  const stopped: string[] = [];
  const terminal: Array<(failure?: unknown) => void> = [];
  const handle = {
    key: { installSlug: 'test-install', agentGroupId, sessionId: SESSION },
    name: 'container-ee',
    async start() {},
    async stop(reason: string) {
      stopped.push(reason);
      for (const callback of terminal) callback(undefined);
    },
    async status() {
      return { phase: 'running' };
    },
    onTerminal(callback: (failure?: unknown) => void) {
      terminal.push(callback);
    },
  } as unknown as SupervisedHandle;
  return { handle, stopped };
}

/** One way the stamped group can drift, applied by the host or by hand, and the refusal it earns. */
const DRIFTS: ReadonlyArray<readonly [string, (group: AgentGroup) => Promise<void>, RegExp]> = [
  ['a list of every key', (g) => updateContainerConfigJson(g.id, 'capabilities', 'all'), /capabilities/],
  [
    'another key in place of one of its own',
    (g) =>
      updateContainerConfigJson(g.id, 'capabilities', [
        'files-write',
        'time',
        'request-status',
        'gws-ea-email-external',
      ]),
    /capabilities/,
  ],
  [
    'a key missing from its list',
    (g) => updateContainerConfigJson(g.id, 'capabilities', ['time', 'request-status', 'gws-ea-email-external']),
    /capabilities/,
  ],
  [
    'conversation-context beside its list',
    (g) => updateContainerConfigJson(g.id, 'capabilities', [...EXTERNAL_EMAIL_CAPABILITIES, 'conversation-context']),
    /capabilities/,
  ],
  [
    'Google Workspace beside its list',
    (g) => updateContainerConfigJson(g.id, 'capabilities', [...EXTERNAL_EMAIL_CAPABILITIES, 'google-workspace']),
    /capabilities/,
  ],
  [
    'the list an earlier release stamped',
    (g) =>
      updateContainerConfigJson(g.id, 'capabilities', ['reply', 'time', 'request-status', 'gws-ea-meetings-external']),
    /capabilities/,
  ],
  [
    'an MCP server',
    (g) => updateContainerConfigJson(g.id, 'mcp_servers', { tools: { command: 'x', args: [], env: {} } }),
    /MCP servers/,
  ],
  ['an apt package', (g) => updateContainerConfigJson(g.id, 'packages_apt', ['curl']), /packages/],
  ['an npm package', (g) => updateContainerConfigJson(g.id, 'packages_npm', ['left-pad']), /packages/],
  [
    'an extra mount',
    (g) =>
      updateContainerConfigJson(g.id, 'additional_mounts', [
        { hostPath: '/srv', containerPath: 'srv', readonly: true },
      ]),
    /mounts/,
  ],
  ['a CLI scope', (g) => updateContainerConfigScalars(g.id, { cli_scope: 'global' }), /CLI/],
  ['a shared skill', (g) => updateContainerConfigJson(g.id, 'skills', ['welcome']), /skills/],
  [
    'another stamped plugin',
    async (g) => {
      fs.mkdirSync(path.join(GROUPS_DIR, g.folder, 'plugins', 'other-plugin'), { recursive: true });
    },
    /plugins/,
  ],
  [
    'a gateway identity in all-secrets mode',
    async (g) => {
      gateway.createDefault(g.id, g.name).secretMode = 'all';
    },
    /gateway secret mode is all/,
  ],
  [
    'an app credential assigned beside the model credential',
    async (g) => {
      gateway.createDefault(g.id, g.name).secrets.push(APP_SECRET.id);
    },
    /gateway secret grants are not model-only/,
  ],
  [
    'a template skill',
    async (g) => {
      fs.mkdirSync(path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills', 'widget'), { recursive: true });
    },
    /plugins/,
  ],
];

beforeEach(async () => {
  gateway = useFakeGatewayApi();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  await recordProviderCredentials(DATA_DIR, 'claude', [MODEL_SECRET.id]);
  snapshots.length = 0;
  ensure.mockClear();
  prepare.mockReset();
  _resetAdoptionRetryStateForTesting();
  resetGatewayProvider({
    kind: 'admission-fixture',
    agentSkills: [],
    sessions: { ensure },
    approvals: { subscribe: async () => {} },
  });
  await runMigrations(await initTestDb());
  await startHost();
});

afterEach(async () => {
  if (isContainerRunning(SESSION)) {
    killContainer(SESSION, 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning(SESSION)).toBe(false));
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('the session admission external-email registers', () => {
  it('admits external-email as the host stamped it', async () => {
    await expect(admit((await externalEmail()).id)).resolves.toBeUndefined();
    expect((await externalEmailHealth()).problems).toEqual([]);
  });

  it('refuses a secret on the model host when the setup record authorizes a different ID', async () => {
    const { id } = await externalEmail();
    await recordProviderCredentials(DATA_DIR, 'claude', ['another-model'], { replace: true });
    vi.mocked(fetch).mockClear();
    await expect(admit(id)).rejects.toThrow(/model credential is not recorded/);
    expect((await externalEmailHealth()).problems.join(' ')).toMatch(/model credential is not recorded/);
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it.each(['sealed', 'ordinary'])('applies only the allowed OneCLI grants at a %s session start', async (kind) => {
    const group = kind === 'sealed' ? (await externalEmail()).id : 'ag-other';
    if (kind === 'ordinary') {
      await createAgentGroup({ id: group, name: 'other', folder: 'other', agent_provider: null, created_at: '' });
      await ensureContainerConfig(group);
    }
    await recordProviderCredentials(DATA_DIR, 'claude', [APP_SECRET.id]);
    resetGatewayProvider(getGatewayProviderRegistration('onecli')!);
    const { handle } = fakeHandle(group);
    const grantsAtStart: string[] = [];
    handle.start = async () => {
      grantsAtStart.push(...gateway.agents.get(group)!.secrets);
    };
    prepare.mockResolvedValue(handle);

    vi.mocked(fetch).mockClear();
    expect(await wakeContainer(await sessionFor(group))).toBe(true);
    expect(grantsAtStart).toEqual(kind === 'sealed' ? [MODEL_SECRET.id] : [MODEL_SECRET.id, APP_SECRET.id]);
    if (kind === 'sealed') {
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET');
      expect(writes.map(([url, init]) => [String(url), init?.method])).toEqual([
        ['http://127.0.0.1:15001/v1/cache/invalidate', 'POST'],
      ]);
    }
    expect(readProviderCredentials(DATA_DIR).providers.claude).toEqual([MODEL_SECRET.id, APP_SECRET.id]);
  });

  it.each(['secrets', 'connections'] as const)(
    'refuses to start if sealed %s drift during driver preparation',
    async (kind) => {
      const { id } = await externalEmail();
      const { handle, stopped } = fakeHandle(id);
      const start = vi.spyOn(handle, 'start');
      prepare.mockImplementation(async () => {
        gateway.agents.get(id)![kind].push(APP_SECRET.id);
        return handle;
      });

      expect(await wakeContainer(await sessionFor(id))).toBe(false);
      expect(start).not.toHaveBeenCalled();
      expect(stopped).toContain('start-failed');
      expect(isContainerRunning(SESSION)).toBe(false);
      expect(await getSessionClaim(SESSION)).toMatchObject({ claimed_by: null, container_ref: null });
    },
  );

  it('gives it a gateway identity holding only the model credential at each start, and leaves main grants untouched', async () => {
    const ee = await externalEmail();
    expect(gateway.agents.get(ee.id)).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
    expect(gateway.injected(ee.id, APP_SECRET.hostPattern)).toEqual([]);
    expect(gateway.injected(ee.id, MODEL_SECRET.hostPattern)).toEqual([MODEL_SECRET.id]);

    const main = gateway.createDefault('ag-main', 'main');
    main.secrets.push(MODEL_SECRET.id, APP_SECRET.id);
    gateway.agents.get(ee.id)!.secrets.push(APP_SECRET.id);
    await expect(admit(ee.id)).rejects.toThrow(
      'external-email may not start: its gateway secret grants are not model-only',
    );
    await startHost();

    expect(gateway.agents.get(ee.id)).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
    await expect(admit(ee.id)).resolves.toBeUndefined();
    expect(main).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id, APP_SECRET.id] });
    expect(gateway.injected('ag-main', APP_SECRET.hostPattern)).toEqual([APP_SECRET.id]);
  });

  it.each(DRIFTS)('refuses it with %s, and status names why', async (_label, drift, reason) => {
    const ee = await externalEmail();
    await drift(ee);

    await expect(admit(ee.id)).rejects.toThrow(reason);
    const health = await externalEmailHealth();
    expect(health.agent_group_id).toBe(ee.id);
    expect(health.problems.join('\n')).toMatch(reason);
  });

  it('leaves every other group to its own configuration', async () => {
    const other: AgentGroup = {
      id: 'ag-other',
      name: 'other',
      folder: 'other',
      agent_provider: null,
      created_at: new Date().toISOString(),
    };
    await createAgentGroup(other);
    await ensureContainerConfig(other.id);
    for (const [, drift] of DRIFTS) await drift(other);

    await expect(admit(other.id)).resolves.toBeUndefined();
  });

  it.each(['success', 'failure'])(
    'stops a surviving session on identity drift and reports it after lease cleanup (%s)',
    async (cleanup) => {
      const { id } = await externalEmail();
      const { handle, stopped } = fakeHandle(id);
      await sessionFor(id);
      snapshots.push({ handle, phase: 'running' } as SupervisedSnapshot);
      vi.mocked(log.error).mockClear();
      vi.mocked(log.warn).mockClear();
      const releaseError = new Error('lease release failed');
      const release = vi.fn(async () => {
        if (cleanup === 'failure') throw releaseError;
      });
      ensure.mockImplementationOnce(async () => {
        gateway.agents.get(id)!.connections.push('late-connection');
        return {
          contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
          release,
        };
      });
      expect(await adoptRunningSessions()).toEqual({ adopted: 0, stopped: 1 });
      expect(release).toHaveBeenCalledOnce();
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('could not adopt'),
        expect.objectContaining({
          sessionId: SESSION,
          err: expect.objectContaining({ message: expect.stringContaining('app connection grants') }),
        }),
      );
      if (cleanup === 'failure') {
        expect(log.warn).toHaveBeenCalledWith(
          expect.stringContaining('lease'),
          expect.objectContaining({ sessionId: SESSION, err: releaseError }),
        );
      }
      expect(stopped).toEqual(['gateway-adoption-failed']);
      expect(isContainerRunning(SESSION)).toBe(false);
      expect(await getSessionClaim(SESSION)).toMatchObject({ claimed_by: null, container_ref: null });
    },
  );

  it('stops a drifted running external-email at adoption without asking the gateway, and adopts one as stamped', async () => {
    const ee = await externalEmail();
    await sessionFor(ee.id);
    await updateContainerConfigJson(ee.id, 'packages_apt', ['curl']);
    const drifted = fakeHandle(ee.id);
    snapshots.push({ handle: drifted.handle, phase: 'running' } as SupervisedSnapshot);

    expect(await adoptRunningSessions()).toEqual({ adopted: 0, stopped: 1 });
    expect(drifted.stopped).toHaveLength(1);
    expect(ensure).not.toHaveBeenCalled();

    await updateContainerConfigJson(ee.id, 'packages_apt', []);
    snapshots.length = 0;
    const stamped = fakeHandle(ee.id);
    snapshots.push({ handle: stamped.handle, phase: 'running' } as SupervisedSnapshot);

    expect(await adoptRunningSessions()).toEqual({ adopted: 1, stopped: 0 });
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'adopt' }), expect.anything());
  });

  it('reports a missing group as unhealthy', async () => {
    await getDb().run('UPDATE gws_ea_profile SET external_email_agent_group_id = NULL');

    expect(await externalEmailHealth()).toEqual({
      agent_group_id: null,
      problems: ['external-email has not been created; the host creates it when it starts'],
    });
  });
});
