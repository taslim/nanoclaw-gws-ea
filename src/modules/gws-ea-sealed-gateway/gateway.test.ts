import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ensureContainerConfig } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { reconcileSealedGateway, sealedGatewayDrift } from './gateway.js';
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

it('writes only its own identity, and reports one the gateway created with all secrets', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET]);
  const other = gateway.createDefault('ag-other', 'other');
  gateway.createDefault('ag-sealed', 'sealed');

  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual(['its gateway secret mode is not selective']);
  await reconcileSealedGateway('ag-sealed', 'browser');

  expect(gateway.agents.get('ag-sealed')).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
  expect(other).toMatchObject({ secretMode: 'all', secrets: [] });
  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual([]);
});

it('replaces a single assignment that is not the model credential', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET]);
  Object.assign(gateway.createDefault('ag-sealed', 'sealed'), { secretMode: 'selective', secrets: [APP_SECRET.id] });

  expect(await sealedGatewayDrift('ag-sealed', 'browser')).toEqual([
    'its gateway secret assignments are not model-only',
  ]);
  await reconcileSealedGateway('ag-sealed', 'browser');

  expect(gateway.agents.get('ag-sealed')).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
  expect(gateway.injected('ag-sealed', APP_SECRET.hostPattern)).toEqual([]);
});

it('reconciles explicitly granted extra secrets alongside the model credential and repairs drift', async () => {
  const extra = { id: 'github-bot', hostPattern: 'api.githubcopilot.com' };
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET, extra]);
  gateway.createDefault('ag-sealed', 'sealed');

  await reconcileSealedGateway('ag-sealed', 'Chat agent', { extraSecretIds: [extra.id] });
  expect(gateway.agents.get('ag-sealed')).toMatchObject({
    secretMode: 'selective',
    secrets: [extra.id, MODEL_SECRET.id].sort(),
  });
  expect(await sealedGatewayDrift('ag-sealed', 'Chat agent', { extraSecretIds: [extra.id] })).toEqual([]);

  // Adding an ungranted secret is flagged and stripped without losing the granted extra secret.
  gateway.agents.get('ag-sealed')!.secrets.push(APP_SECRET.id);
  expect(await sealedGatewayDrift('ag-sealed', 'Chat agent', { extraSecretIds: [extra.id] })).toEqual([
    'its gateway secret assignments differ from its authorized grants',
  ]);
  await reconcileSealedGateway('ag-sealed', 'Chat agent', { extraSecretIds: [extra.id] });
  expect(gateway.agents.get('ag-sealed')?.secrets).toEqual([extra.id, MODEL_SECRET.id].sort());

  // Revoking back to no extra grants strips the extra secret.
  await reconcileSealedGateway('ag-sealed', 'Chat agent');
  expect(gateway.agents.get('ag-sealed')?.secrets).toEqual([MODEL_SECRET.id]);
});

it('strips ungranted secrets before throwing when a granted extra secret is missing from OneCLI', async () => {
  const gateway = useFakeGateway([MODEL_SECRET, APP_SECRET]);
  Object.assign(gateway.createDefault('ag-sealed', 'sealed'), {
    secretMode: 'selective',
    secrets: [MODEL_SECRET.id, APP_SECRET.id],
  });

  const single = await sealedGatewayDrift('ag-sealed', 'Chat agent', { extraSecretIds: ['deleted-secret'] });
  expect(single).toEqual([
    '1 granted gateway secret is missing',
    'its gateway secret assignments differ from its authorized grants',
  ]);
  expect(single.join(' ')).not.toContain('deleted-secret');

  const multiple = await sealedGatewayDrift('ag-sealed', 'Chat agent', {
    extraSecretIds: ['deleted-a', 'deleted-b'],
  });
  expect(multiple).toEqual([
    '2 granted gateway secrets are missing',
    'its gateway secret assignments differ from its authorized grants',
  ]);
  expect(multiple.join(' ')).not.toContain('deleted-a');
  expect(multiple.join(' ')).not.toContain('deleted-b');

  await expect(
    reconcileSealedGateway('ag-sealed', 'Chat agent', { extraSecretIds: ['deleted-secret'] }),
  ).rejects.toThrow('Chat agent has 1 granted gateway secret missing from OneCLI');
  // The ungranted APP_SECRET was still stripped from the running agent's gateway identity.
  expect(gateway.agents.get('ag-sealed')?.secrets).toEqual([MODEL_SECRET.id]);
});
