import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ensureContainerConfig } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { reconcileSealedGateway, sealedGatewayAdmission, sealedGatewayDrift } from './gateway.js';
import { APP_SECRET, MODEL_SECRET, useFakeGateway } from './testing/fake-gateway.js';

beforeEach(async () => {
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-sealed',
    name: 'sealed',
    folder: 'sealed',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-sealed');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await closeDb();
});

it('assigns nothing while the model credential is ambiguous, naming the group', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, { id: 'second-model', hostPattern: MODEL_SECRET.hostPattern }]);

  await expect(reconcileSealedGateway('ag-sealed', 'browser')).rejects.toThrow(
    'browser needs one unambiguous model credential',
  );
  expect(gateway.agents.size).toBe(0);
});

it('writes only its own identity, and refuses one in legacy all-secrets mode', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET]);
  const other = gateway.createDefault('ag-other', 'other');
  other.secrets.push(MODEL_SECRET.id, APP_SECRET.id);
  const sealed = gateway.createDefault('ag-sealed', 'sealed');
  sealed.secretMode = 'all';

  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual(['its gateway secret mode is all']);
  await expect(reconcileSealedGateway('ag-sealed', 'browser')).rejects.toThrow('legacy all-secrets mode');
  expect(other).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id, APP_SECRET.id] });
});

it('replaces a non-model grant with strictly the model credential while leaving other agents untouched', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET]);
  const other = gateway.createDefault('ag-other', 'other');
  other.secrets.push(MODEL_SECRET.id, APP_SECRET.id);
  gateway.createDefault('ag-sealed', 'sealed').secrets.push(APP_SECRET.id);

  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual(['its gateway secret grants are not model-only']);
  await reconcileSealedGateway('ag-sealed', 'browser');

  expect(gateway.agents.get('ag-sealed')).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
  expect(gateway.injected('ag-sealed', APP_SECRET.hostPattern)).toEqual([]);
  expect(gateway.injected('ag-sealed', MODEL_SECRET.hostPattern)).toEqual([MODEL_SECRET.id]);
  expect(other.secrets).toEqual([MODEL_SECRET.id, APP_SECRET.id]);
  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual([]);
});

it('refuses an otherwise model-only agent until reconciliation removes every connection from that agent alone', async () => {
  const gateway = useFakeGateway();
  const sealed = gateway.createDefault('ag-sealed', 'browser');
  sealed.secrets.push(MODEL_SECRET.id);
  sealed.connections.push('app/one', 'app/two');
  const peers = ['main', 'peer', 'chat-operator'].map((name) => gateway.createDefault(name, name));
  for (const peer of peers) peer.connections.push('app/one');
  const admission = sealedGatewayAdmission('ag-sealed', 'browser');

  await expect(admission.verifyGatewayIdentity()).rejects.toThrow('app connection grants');
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  await reconcileSealedGateway('ag-sealed', 'browser');

  expect(sealed).toMatchObject({ secrets: [MODEL_SECRET.id], connections: [] });
  for (const peer of peers) expect(peer.connections).toEqual(['app/one']);
  await expect(admission.verifyGatewayIdentity()).resolves.toBeUndefined();
});

it('rejects an omitted connection collection before admission or repair can assume an empty one', async () => {
  const sealed = useFakeGateway().createDefault('ag-sealed', 'browser');
  sealed.secrets.push(MODEL_SECRET.id);
  const serve = fetch;
  const incomplete = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    String(input).endsWith('/grants')
      ? Response.json({ agentId: sealed.id, mode: 'grants', secrets: [{ secretId: MODEL_SECRET.id }] })
      : serve(input, init),
  );
  vi.stubGlobal('fetch', incomplete);

  await expect(sealedGatewayAdmission('ag-sealed', 'browser').verifyGatewayIdentity()).rejects.toMatchObject({
    code: 'invalid_onecli_output',
  });
  await expect(reconcileSealedGateway('ag-sealed', 'browser')).rejects.toMatchObject({ code: 'invalid_onecli_output' });
  expect(incomplete.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});

it('requires readback even when the gateway acknowledges a connection removal', async () => {
  const sealed = useFakeGateway().createDefault('ag-sealed', 'browser');
  sealed.secrets.push(MODEL_SECRET.id);
  sealed.connections.push('app');
  const serve = fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
    init?.method === 'DELETE' ? new Response(null, { status: 204 }) : serve(input, init),
  );

  await expect(reconcileSealedGateway('ag-sealed', 'browser')).rejects.toThrow(
    'browser gateway reconciliation failed: its gateway identity has app connection grants',
  );
});

it.each(['kept', 'missing'])(
  'requires fresh cache acknowledgement after removing an app even when the model grant was %s',
  async (model) => {
    const sealed = useFakeGateway().createDefault('ag-sealed', 'browser');
    if (model === 'kept') sealed.secrets.push(MODEL_SECRET.id);
    sealed.connections.push('app');
    const serve = fetch;
    const acknowledge = vi
      .fn<() => boolean>()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const api = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith('/v1/cache/invalidate') && init?.method === 'POST'
        ? Response.json({ invalidated: acknowledge() })
        : serve(input, init),
    );
    vi.stubGlobal('fetch', api);

    const reconcile = () => reconcileSealedGateway('ag-sealed', 'browser');
    await expect(reconcile()).rejects.toThrow('did not confirm gateway cache invalidation');
    expect(sealed.connections).toEqual([]);
    await expect(reconcile()).rejects.toThrow('did not confirm gateway cache invalidation');
    expect(sealed.secrets).toEqual(model === 'kept' ? [MODEL_SECRET.id] : []);
    await expect(reconcile()).resolves.toBeUndefined();
    expect(sealed.secrets).toEqual([MODEL_SECRET.id]);
    expect(api.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    expect(acknowledge).toHaveBeenCalledTimes(3);
  },
);
