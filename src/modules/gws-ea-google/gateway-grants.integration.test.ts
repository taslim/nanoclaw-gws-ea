import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { updateGroupCapabilities } from '../../capabilities.js';
import { dispatch } from '../../cli/dispatch.js';
import { registerProtectedGroupPolicy } from '../../cli/guard.js';
import '../../cli/resources/groups.js';
import { assertSessionAdmitted } from '../../container-runner.js';
import { getAllAgentGroups } from '../../db/agent-groups.js';
import {
  deleteContainerConfig,
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigJson,
} from '../../db/container-configs.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getGatewayProvider, resetGatewayProvider } from '../../gateway-providers/index.js';
import { getHostStartCallbacks } from '../../host-lifecycle.js';
import '../capabilities/index.js';
import '../gws-ea-main/index.js';
import { loadMainAgentGroupId, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import { APP_SECRET, MODEL_SECRET, useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import { hostOnecliAdmin, reconcileAllGoogleGrants } from './gateway-grants.js';
import { AGENT_GOOGLE_CREDENTIALS, CALENDAR_ONLY_CREDENTIAL } from './grant.js';
import './index.js';
import * as tokens from './refresher.js';
import { googleSecretMetadata } from './testing/onecli.js';

// The Google module captures the managed instance's grant path on import.
vi.hoisted(() => vi.stubEnv('GWS_EA_GOOGLE_GRANT_FILE', '/unused/google-grant.json'));

const google = AGENT_GOOGLE_CREDENTIALS.map((credential) => googleSecretMetadata(credential));
const mail = 'google-gmail-read';
const directory = 'google-directory';
const other = [MODEL_SECRET.id, APP_SECRET.id];
const mainId = 'ag-owner';
const peerId = 'ag-peer';

async function publishMain(): Promise<void> {
  await reconcileGwsEaProfile({
    assistantName: { firstName: 'Juno', lastName: null },
    assistantWorkspaceEmail: 'juno@northwind.example',
    principalName: { firstName: 'Morgan', lastName: 'Ellery' },
    principalTimezone: 'Europe/London',
    mainAgentGroupId: mainId,
  });
}

function setCapabilities(capabilities: string, id = peerId) {
  return dispatch({ id: 'change', command: 'groups-config-update', args: { id, capabilities } }, { caller: 'host' });
}

function deletePeer() {
  return dispatch({ id: 'delete', command: 'groups-delete', args: { id: peerId } }, { caller: 'host' });
}

function admit(disposition: 'create' | 'adopt') {
  return assertSessionAdmitted({
    disposition,
    key: { installSlug: 'test', agentGroupId: peerId, sessionId: 'session' },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function startGrantRefresher() {
  // Start the real module but drive its ticks manually, without timers or a live Google sign-in.
  const create = vi.spyOn(tokens, 'createGoogleTokenRefresher');
  resetGatewayProvider({
    ...getGatewayProvider(),
    credentials: {
      connection: () => {
        throw new Error('No new Google tokens expected');
      },
    },
  });
  for (const start of getHostStartCallbacks()) {
    await start({ db: getDb(), deliveryAdapter: { deliver: async () => undefined }, signal: AbortSignal.abort() });
  }
  const result = create.mock.results.at(0);
  if (result?.type !== 'return') throw new Error('The Google refresher did not start');
  const active = result.value;
  await active.tick();
  return active;
}

beforeEach(async () => {
  resetGatewayProvider({ ...getGatewayProvider(), kind: 'onecli' });
  await runMigrations(await initTestDb());
  await loadMainAgentGroupId();
  for (const id of [mainId, peerId]) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: '' });
    await ensureContainerConfig(id);
    await updateContainerConfigJson(id, 'capabilities', ['google-mail-read']);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await closeDb();
});

describe('Google grants on the running host', () => {
  it('skips a group deleted after enumeration without granting its former identity default access', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(peerId, 'peer');
    await reconcileAllGoogleGrants(hostOnecliAdmin(), {
      listGroups: async () => {
        const groups = await getAllAgentGroups();
        expect(await deletePeer()).toMatchObject({ ok: true });
        return groups;
      },
    });
    expect(agent.secrets).toEqual([]);
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method !== 'GET');
    expect(writes.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v1/cache/invalidate']);
  });

  it.each(['create', 'adopt'] as const)('refuses %s without a live config before touching OneCLI', async (source) => {
    await publishMain();
    await deleteContainerConfig(peerId);
    useFakeGateway(google).createDefault(peerId, 'peer');
    await expect(admit(source)).rejects.toThrow(/config/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('serializes deletion with revocation, then rejects queued edits and admission before reaching OneCLI', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(peerId, 'peer');
    agent.secrets = [mail];
    const gateway = fetch;
    const started = deferred();
    const release = deferred();
    vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
      if (options.method === 'DELETE') {
        started.resolve();
        await release.promise;
      }
      return gateway(url, options);
    });
    const revoke = setCapabilities('reply');
    await started.promise;
    const deletion = deletePeer();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const edit = setCapabilities('google-directory');
    const admission = expect(admit('create')).rejects.toThrow(/config/i);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Deletion must be waiting outside the DB transaction. Reads can still finish.
    const row = await getContainerConfig(peerId);
    release.resolve();
    const results = await Promise.all([revoke, deletion, edit]);
    await admission;
    expect(row?.capabilities).toBe('["google-mail-read"]');
    expect(results).toMatchObject([{ ok: true }, { ok: true }, { ok: false }]);
    expect(await getContainerConfig(peerId)).toBeUndefined();
    expect(agent.secrets).toEqual([]);
    expect(vi.mocked(gateway).mock.calls.map(([, init]) => init?.method)).toEqual([
      'GET',
      'GET',
      'GET',
      'DELETE',
      'GET',
      'POST',
    ]);
  });

  it('leaves provisioning grants alone until the profile is published, then admits using the canonical ID', async () => {
    const agent = useFakeGateway(google).createDefault(mainId, 'renamed');
    agent.secrets = google.map((entry) => entry.id);
    const result = await dispatch(
      { id: 'main', command: 'gws-ea-main-reconcile', args: { agent_group_id: mainId } },
      { caller: 'host' },
    );
    expect(result.ok).toBe(true);
    await expect(reconcileAllGoogleGrants(hostOnecliAdmin())).rejects.toThrow(/main/i);
    expect(await setCapabilities('reply', mainId)).toMatchObject({ ok: false });
    await expect(admit('create')).rejects.toThrow(/main/i);
    expect(agent.secrets).toEqual(google.map((entry) => entry.id));
    await publishMain();
    await reconcileAllGoogleGrants(hostOnecliAdmin());
    await admit('create');
    expect(agent.secrets).toEqual(google.map((entry) => entry.id));
  });

  it('leaves protected groups to their own drift checks even for host configuration edits', async () => {
    await publishMain();
    registerProtectedGroupPolicy('google-test:sealed', (id) => (id === 'sealed' ? 'host owned' : undefined));
    await createAgentGroup({ id: 'sealed', name: 'sealed', folder: 'sealed', agent_provider: null, created_at: '' });
    await ensureContainerConfig('sealed');
    const agent = useFakeGateway(google).createDefault('sealed', 'sealed');
    agent.secrets = [mail];
    expect(await setCapabilities('reply', 'sealed')).toMatchObject({ ok: true });
    expect(agent.secrets).toEqual([mail]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses ambiguous Google ownership without removing either possible operator asset', async () => {
    await publishMain();
    const original = google.find((secret) => secret.id === mail)!;
    const agent = useFakeGateway([...google, { ...original, id: 'duplicate' }]).createDefault(peerId, 'peer');
    agent.secrets = [mail, 'duplicate'];
    expect(await setCapabilities('reply')).toMatchObject({ ok: false });
    expect((await getContainerConfig(peerId))?.capabilities).toBe('["google-mail-read"]');
    expect(agent.secrets).toEqual([mail, 'duplicate']);
  });

  it('does not commit a narrower grant without cache acknowledgement, including after an already-applied delete', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(peerId, 'peer');
    agent.secrets = [mail];
    const gateway = fetch;
    const invalidation = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ invalidated: false }))
      .mockResolvedValueOnce(Response.json({ invalidated: true }));
    vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
      if (url.pathname === '/v1/cache/invalidate') {
        expect((await getContainerConfig(peerId))?.capabilities).toBe('["google-mail-read"]');
        expect(agent.secrets).toEqual([]);
        return invalidation();
      }
      return gateway(url, options);
    });
    expect(await setCapabilities('reply')).toMatchObject({ ok: false });
    expect((await getContainerConfig(peerId))?.capabilities).toBe('["google-mail-read"]');
    expect(await setCapabilities('reply')).toMatchObject({ ok: true });
    expect((await getContainerConfig(peerId))?.capabilities).toBe('["reply"]');
    expect(invalidation).toHaveBeenCalledTimes(2);
  });

  it('revokes before saving and grants only once saved, without another spawn', async () => {
    await publishMain();
    const agent = useFakeGateway([...google, MODEL_SECRET, APP_SECRET]).createDefault(peerId, 'peer');
    agent.secrets = [...other, mail];
    const gateway = fetch;
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
      if (options.method !== 'GET') {
        writes.push([options.method, (await getContainerConfig(peerId))?.capabilities]);
      }
      return gateway(url, options);
    });
    expect(await setCapabilities('google-directory')).toMatchObject({ ok: true });
    expect(writes).toEqual([
      ['DELETE', '["google-mail-read"]'],
      ['POST', '["google-mail-read"]'],
      ['PUT', '["google-directory"]'],
      ['POST', '["google-directory"]'],
    ]);
    expect(agent.secrets).toEqual([...other, directory]);
  });

  it('also syncs the release capability selection written by main reconciliation', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(mainId, 'renamed');
    const result = await dispatch(
      { id: 'main', command: 'gws-ea-main-reconcile', args: { agent_group_id: mainId } },
      { caller: 'host' },
    );
    expect(result.ok).toBe(true);
    expect(agent.secrets.sort()).toEqual(google.map((entry) => entry.id).sort());
  });

  it('gives main the combined Drive token only while it holds both Workspace and Calendar', async () => {
    await publishMain();
    const vault = useFakeGateway([...google, googleSecretMetadata(CALENDAR_ONLY_CREDENTIAL), MODEL_SECRET, APP_SECRET]);
    const agent = vault.createDefault(mainId, 'main');
    agent.secrets = [...other, mail];
    const files = ['google-docs', 'google-sheets', 'google-slides', 'google-forms'];
    expect(await setCapabilities('google-workspace', mainId)).toMatchObject({ ok: true });
    expect(agent.secrets).toEqual([...other, ...files]);
    expect(await setCapabilities('google-workspace,google-calendar', mainId)).toMatchObject({ ok: true });
    expect(vault.injected(mainId, 'www.googleapis.com')).toEqual(['google-calendar']);
    expect(await setCapabilities('google-workspace', mainId)).toMatchObject({ ok: true });
    expect(agent.secrets).toEqual([...other, ...files]);
    expect(await setCapabilities('google-calendar', mainId)).toMatchObject({ ok: true });
    expect(agent.secrets).toEqual([...other, 'google-calendar-only']);
  });

  it.each(['create', 'adopt', 'refresh'] as const)(
    'does not let a delayed %s restore a grant after a capability edit',
    async (source) => {
      await publishMain();
      const agent = useFakeGateway(google).createDefault(peerId, 'peer');
      const gateway = fetch;
      const started = deferred();
      const release = deferred();
      vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
        if (options.method === 'PUT') {
          started.resolve();
          await release.promise;
        }
        return gateway(url, options);
      });
      const reconcile = source === 'refresh' ? reconcileAllGoogleGrants(hostOnecliAdmin()) : admit(source);
      const stalled = await Promise.race([reconcile.then(() => false), started.promise.then(() => true)]);
      const edit = setCapabilities('reply');
      // Let dispatch run up to the blocked grant write. A DB query must still be possible.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const stored = await getContainerConfig(peerId);
      release.resolve();
      await reconcile;
      expect(await edit).toMatchObject({ ok: true });
      expect(stalled).toBe(true);
      expect(stored?.capabilities).toBe('["google-mail-read"]');
      expect(agent.secrets).toEqual([]);
    },
  );

  it.each([200, 503])(
    'reports unchanged settings when a revocation returns %i without actually removing access',
    async (status) => {
      await publishMain();
      const agent = useFakeGateway(google).createDefault(peerId, 'peer');
      agent.secrets = [mail];
      const gateway = fetch;
      vi.stubGlobal('fetch', async (url: URL, options: RequestInit) =>
        options.method === 'DELETE' ? Response.json({ success: status === 200 }, { status }) : gateway(url, options),
      );
      const result = await dispatch(
        { id: 'limit', command: 'groups-config-update', args: { id: peerId, model: 'new', capabilities: 'reply' } },
        { caller: 'host' },
      );
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unchanged/i) } });
      expect(await getContainerConfig(peerId)).toMatchObject({ capabilities: '["google-mail-read"]', model: null });
      vi.stubGlobal('fetch', gateway);
      expect(await setCapabilities('reply')).toMatchObject({ ok: true });
      expect(agent.secrets).toEqual([]);
    },
  );

  it('repairs the old grants when the config transaction rolls back after revocation', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(peerId, 'peer');
    agent.secrets = [mail];
    const active = await startGrantRefresher();
    await expect(
      updateGroupCapabilities(peerId, ['google-directory'], async () => {
        expect(agent.secrets).toEqual([]);
        throw new Error('refused config write');
      }),
    ).rejects.toThrow('refused config write');
    expect(agent.secrets).toEqual([]);
    expect((await getContainerConfig(peerId))?.capabilities).toBe('["google-mail-read"]');
    await active.tick();
    expect(agent.secrets).toEqual([mail]);
  });

  it('surfaces failed additions and repairs them from the committed selection', async () => {
    await publishMain();
    const agent = useFakeGateway(google).createDefault(peerId, 'peer');
    agent.secrets = [mail];
    const active = await startGrantRefresher();
    const gateway = fetch;
    vi.stubGlobal('fetch', async (url: URL, options: RequestInit) =>
      options.method === 'PUT' ? new Response(null, { status: 503 }) : gateway(url, options),
    );
    expect(await setCapabilities('google-directory')).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/saved/i) },
    });
    expect((await getContainerConfig(peerId))?.capabilities).toBe('["google-directory"]');
    expect(agent.secrets).toEqual([]);
    vi.stubGlobal('fetch', gateway);
    await active.tick();
    expect(agent.secrets).toEqual([directory]);
  });
});
