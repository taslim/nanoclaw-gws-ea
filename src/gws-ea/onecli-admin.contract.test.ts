/// <reference lib="esnext.disposable" />
/**
 * The OneCLI admin client against a real OneCLI. It runs Docker, so
 * it is opt-in: with `GWS_EA_ONECLI_CONTRACT=1` it brings up a throwaway
 * OneCLI at the pinned gateway version the way gws-ea brings up an
 * assistant's (its own layout, Compose file, and reconcile, with the
 * isolation probe, which needs public egress), under a temp root with a
 * unique Compose project and free ports. It exercises exactly the calls
 * gws-ea makes, then tears the project down, volumes included, and removes
 * the gateway image only when it built it.
 *
 *   GWS_EA_ONECLI_CONTRACT=1 pnpm exec vitest run src/gws-ea/onecli-admin.contract.test.ts
 *
 * Moving the gateway pin needs a passing run against the new version, then
 * that version recorded as `VERIFIED_ONECLI_GATEWAY`; the guard below fails
 * until it is.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';

import {
  createProviderCredentialConnection,
  listOneCliCredentialsForHost,
  removeOneCliCredentialsById,
} from '../gateway-providers/onecli-credentials.js';
import { publishedGoogleSecretIds, reconcileGroupGoogleGrants } from '../modules/gws-ea-google/gateway-grants.js';
import { CALENDAR_ONLY_CREDENTIAL } from '../modules/gws-ea-google/grant.js';
import {
  backupOnecliDatabase,
  findCredentialSecret,
  importProviderCredential,
  persistOnecliApiKeyFiles,
  prepareReleaseGatewayImage,
  reconcileOnecliRuntime,
  removeOnecliRuntime,
  restoreOnecliDatabase,
  restoreReleaseGateway,
  verifyOnecliGrantConversion,
  type OnecliRuntimeReceipt,
} from './onecli.js';
import { createOnecliAdmin, fetchOnecliApiKey, type OnecliAdmin } from './onecli-admin.js';
import { createOnecliRuntimeLayout, renderOnecliCompose, type OnecliRuntimeLayout } from './onecli-compose.js';
import { resolveWrapperGatewayImage } from './onecli-gateway-image.js';
import { POLICY_LOSS_QUERY } from './onecli-upgrade-policy.js';
import { ONECLI_GATEWAY_VERSION } from './pins.js';
import { resolveDockerEndpoint } from './prerequisites.js';
import { buildToolEnvironment, runSanitizedCommand, type SanitizedCommandResult } from './process.js';

/** The OneCLI gateway version this contract last passed against. */
const VERIFIED_ONECLI_GATEWAY = '1.45.0';

const CONTRACT = process.env.GWS_EA_ONECLI_CONTRACT === '1';
/** Pulling, building, and starting a cold OneCLI, as an assistant's create does. */
const START_TIMEOUT_MS = 30 * 60_000;
const TEARDOWN_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 60_000;

const PINS = { gateway: ONECLI_GATEWAY_VERSION } as const;

describe('the OneCLI gateway pin', () => {
  it('is the version the OneCLI contract last passed against', () => {
    expect(
      ONECLI_GATEWAY_VERSION,
      `Run GWS_EA_ONECLI_CONTRACT=1 pnpm exec vitest run src/gws-ea/onecli-admin.contract.test.ts against OneCLI ${ONECLI_GATEWAY_VERSION}, then record it as VERIFIED_ONECLI_GATEWAY`,
    ).toBe(VERIFIED_ONECLI_GATEWAY);
  });
});

/** Two distinct loopback ports nothing listens on, each held until both are chosen. */
async function freePorts(): Promise<readonly [number, number]> {
  const listen = (): Promise<Server> =>
    new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
  const servers = [await listen(), await listen()];
  const ports = servers.map((server) => {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('A loopback listener has no port');
    return address.port;
  });
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  return [ports[0]!, ports[1]!];
}

describe.runIf(CONTRACT)(`the OneCLI admin client against OneCLI ${ONECLI_GATEWAY_VERSION}`, () => {
  let root: string | undefined;
  let layout: OnecliRuntimeLayout | undefined;
  let docker: ((args: readonly string[]) => Promise<SanitizedCommandResult>) | undefined;
  /** The wrapper gateway image, when this run built it rather than found it. */
  let builtGateway: string | undefined;
  let receipt: OnecliRuntimeReceipt;
  let admin: OnecliAdmin;
  let apiKey: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'gws-ea-onecli-contract-'));
    const dockerEndpoint = await resolveDockerEndpoint();
    const [appPort, gatewayPort] = await freePorts();
    layout = createOnecliRuntimeLayout({
      instanceId: randomUUID(),
      instanceRoot: root,
      project: `gws-ea-contract-${randomBytes(4).toString('hex')}`,
      appPort,
      gatewayPort,
      dockerEndpoint,
    });
    const cwd = root;
    docker = (args) =>
      runSanitizedCommand({
        command: 'docker',
        args,
        cwd,
        env: buildToolEnvironment(process.env, { DOCKER_HOST: dockerEndpoint }),
        timeoutMs: CALL_TIMEOUT_MS,
      });
    const { image } = await resolveWrapperGatewayImage(PINS);
    if ((await docker(['image', 'ls', '--quiet', image])).stdout.trim() === '') builtGateway = image;

    receipt = await reconcileOnecliRuntime(layout, PINS);
    apiKey = await fetchOnecliApiKey(layout.appUrl);
    admin = createOnecliAdmin(layout.appUrl, apiKey);
  }, START_TIMEOUT_MS);

  // A teardown that fails keeps the temp root, whose Compose file names what is left to remove.
  afterAll(async () => {
    if (layout) await removeOnecliRuntime(layout);
    if (builtGateway && docker && (await docker(['image', 'ls', '--quiet', builtGateway])).stdout.trim() !== '') {
      await docker(['image', 'rm', builtGateway]);
    }
    if (root) await rm(root, { recursive: true, force: true });
  }, TEARDOWN_TIMEOUT_MS);

  it(
    'hands a keyless loopback caller one local API key, the same on every read and the one its check holds',
    async () => {
      expect(await fetchOnecliApiKey(layout!.appUrl)).toBe(apiKey);
      const files = { runtime: path.join(root!, 'runtime-api-key'), admin: path.join(root!, 'admin-api-key') };
      await persistOnecliApiKeyFiles(receipt, files);
      expect(await readFile(files.admin, 'utf8')).toBe(apiKey);
    },
    CALL_TIMEOUT_MS,
  );

  it(
    'stores an anthropic secret from the request body, lists it without its value, and finds it again',
    async () => {
      const credential = {
        name: 'Anthropic',
        type: 'anthropic',
        value: `sk-ant-api03-contract-${'0'.repeat(80)}`,
        hostPattern: 'api.anthropic.com',
      };

      const created = await importProviderCredential(receipt, credential);
      const again = await importProviderCredential(receipt, credential);

      expect(created).toMatchObject({ created: true });
      expect(again).toEqual({ id: created.id, created: false });
      const secrets = await admin.listSecrets();
      expect(JSON.stringify(secrets)).not.toContain(credential.value);
      expect(findCredentialSecret(secrets, credential, { ambiguous: 'ambiguous', conflict: 'conflict' })).toMatchObject(
        {
          id: created.id,
        },
      );
    },
    CALL_TIMEOUT_MS,
  );

  it(
    'stores a header secret given no format with its default, which matches the metadata that named none',
    async () => {
      const credential = {
        name: 'Contract search',
        type: 'generic',
        value: 'contract-search-value',
        hostPattern: 'api.search.example.test',
        headerName: 'x-api-key',
      };

      const created = await importProviderCredential(receipt, credential);

      expect(created).toMatchObject({ created: true });
      const stored = (await admin.listSecrets()).find((secret) => secret.id === created.id);
      expect(stored).toMatchObject({ injectionConfig: { headerName: 'x-api-key', valueFormat: '{value}' } });
      await expect(importProviderCredential(receipt, credential)).resolves.toEqual({
        id: created.id,
        created: false,
      });
    },
    CALL_TIMEOUT_MS,
  );

  it(
    'creates an agent with zero grants, answers 409 on duplicate, attaches/detaches grants, and returns 410 on legacy endpoints',
    async () => {
      const identifier = `ag-${randomUUID()}`;
      await admin.createAgent({ name: 'main', identifier });
      const second = await fetch(new URL('/v1/agents', layout!.appUrl), {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'main', identifier }),
        redirect: 'error',
      });
      expect(second.status).toBe(409);
      await expect(admin.createAgent({ name: 'main', identifier })).resolves.toBeUndefined();

      const agents = (await admin.listAgents()).filter((agent) => agent.identifier === identifier);
      expect(agents).toHaveLength(1);
      const [agent] = agents;
      expect(agent).toMatchObject({ id: expect.any(String), identifier, name: 'main' });
      expect(agent!.secretMode).not.toBe('all');

      expect(await admin.listAgentGrants(agent!.id)).toEqual({ secrets: [], connections: [] });
      await admin.detachAgentConnectionGrant(agent!.id, randomUUID());

      const createGrant = (name: string) =>
        admin.createSecret({
          name: `Contract grants ${name}`,
          type: 'generic',
          value: `contract-${name}-value`,
          hostPattern: `${name}.grants.example.test`,
          headerName: 'x-api-key',
        });
      const firstSecret = await createGrant('first');
      const secondSecret = await createGrant('second');
      await admin.attachAgentSecretGrant(agent!.id, firstSecret);
      await admin.attachAgentSecretGrant(agent!.id, secondSecret);
      expect((await admin.listAgentSecretGrants(agent!.id)).slice().sort()).toEqual([firstSecret, secondSecret].sort());

      await admin.detachAgentSecretGrant(agent!.id, secondSecret);
      expect(await admin.listAgentGrants(agent!.id)).toEqual({ secrets: [firstSecret], connections: [] });

      const legacy = await fetch(new URL(`/v1/agents/${encodeURIComponent(agent!.id)}/secret-mode`, layout!.appUrl), {
        method: 'PATCH',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' }),
        redirect: 'error',
      });
      expect(legacy.status).toBe(410);
    },
    CALL_TIMEOUT_MS,
  );

  it(
    "limits a runtime credential to its path, lists one host's secrets exactly, and removes them by ID",
    async () => {
      const management = { url: layout!.appUrl, apiKey };
      const host = 'mcp.contract.example.test';
      const app = createProviderCredentialConnection(
        {
          kind: 'api-key',
          name: 'gws-ea-app-contract',
          host,
          path: '/mcp',
          proxyValue: 'gateway-managed',
          injection: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
        },
        management,
      );
      expect(await app.find()).toBeNull();
      await app.save('contract-app-token');
      const operator = await admin.createSecret({
        name: 'Contract operator',
        type: 'generic',
        value: 'contract-operator-value',
        hostPattern: host,
        headerName: 'x-api-key',
      });
      const elsewhere = await admin.createSecret({
        name: 'Contract elsewhere',
        type: 'generic',
        value: 'contract-elsewhere-value',
        hostPattern: `other.${host}`,
        headerName: 'x-api-key',
      });

      const stored = (await admin.listSecrets()).find((secret) => secret.name === 'gws-ea-app-contract');
      expect(stored).toMatchObject({ hostPattern: host, pathPattern: '/mcp' });
      expect(await app.find()).toEqual({ reusable: true });
      const listed = await listOneCliCredentialsForHost(host, management);
      expect(listed).toHaveLength(2);
      expect(listed).toEqual(
        expect.arrayContaining([
          { id: stored!.id, name: 'gws-ea-app-contract' },
          { id: operator, name: 'Contract operator' },
        ]),
      );

      expect(
        await removeOneCliCredentialsById([...listed.map(({ id }) => id), 'contract-missing'], management),
      ).toEqual([...listed.map(({ id }) => ({ id, outcome: 'removed' })), { id: 'contract-missing', outcome: 'gone' }]);
      expect(await listOneCliCredentialsForHost(host, management)).toEqual([]);
      expect((await admin.listSecrets()).some((secret) => secret.id === elsewhere)).toBe(true);
    },
    CALL_TIMEOUT_MS,
  );
});

async function upgradeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gws-ea-onecli-upgrade-contract-'));
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  // Vitest preserves the test's own failure if disposal also fails.
  onTestFinished(() => cleanup.disposeAsync(), TEARDOWN_TIMEOUT_MS);
  return { root, cleanup };
}

it('removes the upgrade workspace and its SQL dump even when Docker teardown fails', async () => {
  const { root, cleanup } = await upgradeWorkspace();
  await writeFile(path.join(root, 'onecli-db-142.sql'), 'private dump');
  cleanup.defer(async () => {
    throw new Error('Docker did not respond');
  });
  await expect(cleanup.disposeAsync()).rejects.toThrow('Docker did not respond');
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});

function postgresQuery(layout: OnecliRuntimeLayout, input: string) {
  return runSanitizedCommand({
    command: 'docker',
    args: [
      'compose',
      '--project-name',
      layout.project,
      '--file',
      layout.composeFile,
      '--env-file',
      layout.envFile,
      'exec',
      '-T',
      'postgres',
      'sh',
      '-ceu',
      'psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$POSTGRES_DB"',
    ],
    cwd: layout.rootDirectory,
    env: buildToolEnvironment(process.env, { DOCKER_HOST: layout.dockerEndpoint }),
    timeoutMs: CALL_TIMEOUT_MS,
    privateOutput: true,
    input,
  });
}

/** Create disposable policy projects in the contract stack only. Do not touch the migrated agents' project. */
async function verifyPolicyFence(layout: OnecliRuntimeLayout, file: string): Promise<void> {
  const sql = (input: string) => postgresQuery(layout, input);
  const project = randomUUID();
  const legacy = randomUUID();
  const old = randomUUID();
  const active = randomUUID();
  const behavior = randomUUID();
  const blocked = randomUUID();
  const disabled = randomUUID();
  const blocklist = randomUUID();
  const publishedBlocklist = randomUUID();
  const legacyRule = randomUUID();
  const connection = randomUUID();
  const limit = randomUUID();
  const toolBlock = randomUUID();
  const draftToolBlock = randomUUID();
  const safe = randomUUID();
  const safeDraft = randomUUID();
  const held = randomUUID();
  const secretBlock = randomUUID();
  await sql(`
    BEGIN;
    INSERT INTO projects(id, organization_id, updated_at)
    SELECT project.id, org.id, now() FROM (SELECT id FROM organizations LIMIT 1) org
    CROSS JOIN (VALUES ('${project}'), ('${legacy}')) AS project(id);
    INSERT INTO app_connections(id,project_id,provider,updated_at)
      VALUES ('${connection}','${project}','github',now());
    INSERT INTO policy_rules_v2(id,scope,project_id,status,generation,priority,source,enabled,is_default,name,action,conditions,updated_at) VALUES
      ('${old}','project','${project}','published',1,0,'custom',true,false,'previous','block',null,now()),
      ('${active}','project','${project}','published',2,3,'custom',true,false,'network','block',null,now()),
      ('${behavior}','project','${project}','draft',0,3,'custom',true,false,'behavior','block','[{"target":"path","operator":"equals","value":"/private"}]',now()),
      ('${disabled}','project','${project}','draft',0,1,'custom',false,false,'disabled','block',null,now()),
      ('${blocklist}','project','${project}','draft',0,2,'blocklist',true,false,'retained','block',null,now()),
      ('${publishedBlocklist}','project','${project}','published',2,2,'blocklist',true,false,'retained','block',null,now()),
      ('${blocked}','project','${project}','draft',0,3,'default',true,true,'terminal','block',null,now()),
      ('${limit}','project','${project}','draft',0,4,'custom',true,false,'capped','allow',null,now()),
      ('${toolBlock}','project','${project}','published',2,5,'custom',true,false,'tool','block',null,now()),
      ('${draftToolBlock}','project','${project}','draft',0,5,'custom',false,false,'tool','block',null,now()),
      ('${safe}','project','${project}','published',2,0,'custom',true,false,'ordinary','allow',null,now()),
      ('${safeDraft}','project','${project}','draft',0,1,'custom',true,false,'renamed','allow',null,now()),
      ('${held}','project','${project}','draft',0,7,'custom',true,false,'held','allow',null,now()),
      ('${secretBlock}','project','${project}','draft',0,8,'custom',true,false,'denied','block',null,now());
    UPDATE policy_rules_v2 SET rate_limit=3, rate_limit_window='minute' WHERE id='${limit}';
    UPDATE policy_rules_v2 SET require_approval=true WHERE id='${held}';
    INSERT INTO policy_rule_targets(id,rule_id,kind,host_pattern)
    SELECT gen_random_uuid()::text, id,'network','contract.invalid' FROM policy_rules_v2
    WHERE project_id='${project}' AND id IN ('${old}','${active}','${disabled}','${blocklist}','${publishedBlocklist}');
    INSERT INTO policy_rule_targets(id,rule_id,kind,app_connection_id,app_tools)
    SELECT gen_random_uuid()::text, id,'connection','${connection}',
      CASE WHEN id='${safeDraft}' THEN ARRAY['write','read'] ELSE ARRAY['read','write'] END
    FROM policy_rules_v2 WHERE id IN ('${limit}','${toolBlock}','${draftToolBlock}','${safe}','${safeDraft}');
    INSERT INTO policy_rule_targets(id,rule_id,kind,secret_scope)
    SELECT gen_random_uuid()::text,id,'secret','project' FROM policy_rules_v2 WHERE id IN ('${held}','${secretBlock}');
    INSERT INTO policy_rules(id, project_id, name, host_pattern, action, enabled, updated_at)
    VALUES ('${legacyRule}','${legacy}','legacy','contract.invalid','block',true,now());
    COMMIT;
  `);
  const failure: unknown = await backupOnecliDatabase(layout, file, 'grant_conversion').catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ code: 'onecli_policy_loss' });
  if (!(failure instanceof Error)) throw new Error('Expected a policy loss diagnostic');
  for (const affected of [project, legacy, active, behavior, blocked, legacyRule])
    expect(failure.message).toContain(affected);
  expect(failure.message).toContain(`draft rate-limit rule ${limit}`);
  expect(failure.message).toContain(`unpublished change to published rule ${toolBlock}`);
  for (const id of [held, secretBlock]) expect(failure.message).toContain(`draft secret-policy rule ${id}`);
  for (const excluded of [
    old,
    disabled,
    blocklist,
    publishedBlocklist,
    draftToolBlock,
    safe,
    safeDraft,
    connection,
    '/private',
    'contract.invalid',
  ])
    expect(failure.message).not.toContain(excluded);
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  // Isolate the connection rules. A renamed allow and a published Block with the same tools are safe.
  await sql(`
    BEGIN;
    DELETE FROM policy_rules WHERE project_id = '${legacy}';
    DELETE FROM policy_rules_v2 WHERE project_id='${project}'
      AND id NOT IN ('${safe}','${safeDraft}','${toolBlock}','${draftToolBlock}');
    UPDATE policy_rules_v2 SET enabled=true WHERE id='${draftToolBlock}';
    COMMIT;
  `);
  const inspect = async (): Promise<unknown> => JSON.parse((await sql(POLICY_LOSS_QUERY)).stdout);
  expect(await inspect()).toEqual([]);
  // Moving Allow after a matching Block changes the first decision for this connection.
  await sql(`UPDATE policy_rules_v2 SET priority=6 WHERE id='${safeDraft}'`);
  const reordered = await inspect();
  expect(reordered).toContainEqual([project, 'unpublished', 'published', toolBlock]);
  expect(reordered).toContainEqual([project, 'unpublished', 'draft', draftToolBlock]);
  // With two ordinary Allows the same swap is harmless, even with different tool sets.
  await sql(`
    UPDATE policy_rules_v2 SET action='allow' WHERE id IN ('${toolBlock}','${draftToolBlock}');
    UPDATE policy_rule_targets SET app_tools=ARRAY['read'] WHERE rule_id IN ('${toolBlock}','${draftToolBlock}');
  `);
  expect(await inspect()).toEqual([]);
  await sql(`
    UPDATE policy_rules_v2 SET require_approval=true WHERE id IN ('${toolBlock}','${draftToolBlock}');
  `);
  expect(await inspect()).toContainEqual([project, 'unpublished', 'published', toolBlock]);
  await sql(`
    UPDATE policy_rules_v2 SET priority=1 WHERE id='${safeDraft}';
    UPDATE policy_rules_v2 SET action='block',require_approval=false WHERE id IN ('${toolBlock}','${draftToolBlock}');
    UPDATE policy_rule_targets SET app_tools=ARRAY['read','write'] WHERE rule_id IN ('${toolBlock}','${draftToolBlock}');
  `);
  // Identical published and draft scopes still change meaning when converted to today's set of IDs.
  const scopeRisks = [
    [project, 'scope-based', 'draft', safeDraft],
    [project, 'scope-based', 'published', safe],
  ];
  await sql(`
    INSERT INTO policy_rule_targets(id,rule_id,kind,secret_scope)
    SELECT gen_random_uuid()::text, id,'secret','project' FROM policy_rules_v2 WHERE id IN ('${safe}','${safeDraft}');
  `);
  expect(await inspect()).toEqual(scopeRisks);
  await sql(`
    DELETE FROM policy_rule_targets WHERE kind='secret' AND rule_id IN ('${safe}','${safeDraft}');
    INSERT INTO policy_rule_targets(id,rule_id,kind,app_provider,app_connection_scope)
    SELECT gen_random_uuid()::text,id,'app','github','organization' FROM policy_rules_v2 WHERE id IN ('${safe}','${safeDraft}');
  `);
  expect(await inspect()).toEqual(scopeRisks);
  await sql(`UPDATE policy_rule_targets SET app_connection_scope='project'
    WHERE kind='app' AND rule_id IN ('${safe}','${safeDraft}')`);
  expect(await inspect()).toEqual(scopeRisks);
  await sql(`DELETE FROM policy_rule_targets WHERE kind='app' AND rule_id IN ('${safe}','${safeDraft}')`);
  expect(await inspect()).toEqual([]);
  // A provider Block also protects future connections. Two matching copies cannot make it convertible.
  await sql(`UPDATE policy_rule_targets SET kind='app',app_provider='github',app_connection_id=NULL
    WHERE rule_id IN ('${toolBlock}','${draftToolBlock}')`);
  const providerRisks = [
    [project, 'provider-wide', 'draft', draftToolBlock],
    [project, 'provider-wide', 'published', toolBlock],
  ];
  expect(await inspect()).toEqual(providerRisks);
  await sql(
    `UPDATE policy_rules_v2 SET action='allow',require_approval=true WHERE id IN ('${toolBlock}','${draftToolBlock}')`,
  );
  expect(await inspect()).toEqual(providerRisks);
  await sql(
    `UPDATE policy_rules_v2 SET action='block',require_approval=false WHERE id IN ('${toolBlock}','${draftToolBlock}')`,
  );
  await sql(`UPDATE policy_rule_targets SET kind='connection',app_provider=NULL,app_connection_id='${connection}'
    WHERE rule_id IN ('${toolBlock}','${draftToolBlock}')`);
  expect(await inspect()).toEqual([]);
  // Neither the Allow nor the tool Block survives omission of this connection from the conversion pool.
  await sql(`UPDATE app_connections SET status='disconnected' WHERE id='${connection}'`);
  const unavailable = expect.arrayContaining([
    [project, 'unavailable-connection', 'draft', draftToolBlock],
    [project, 'unavailable-connection', 'published', toolBlock],
    [project, 'unavailable-connection', 'draft', safeDraft],
    [project, 'unavailable-connection', 'published', safe],
  ]);
  expect(await inspect()).toEqual(unavailable);
  // A connected account in a sibling project is outside the pool. A shared organization account is inside.
  await sql(`UPDATE app_connections SET status='connected',project_id='${legacy}' WHERE id='${connection}'`);
  expect(await inspect()).toEqual(unavailable);
  await sql(`UPDATE app_connections SET scope='organization',project_id=NULL,
    organization_id=(SELECT organization_id FROM projects WHERE id='${project}') WHERE id='${connection}'`);
  expect(await inspect()).toEqual([]);
  await sql(
    `UPDATE app_connections SET scope='project',project_id='${project}',organization_id=NULL WHERE id='${connection}'`,
  );
  expect(await inspect()).toEqual([]);
  await sql(`UPDATE policy_rule_targets SET app_tools=ARRAY['read'] WHERE rule_id='${draftToolBlock}'`);
  expect(await inspect()).toEqual([
    [project, 'unpublished', 'draft', draftToolBlock],
    [project, 'unpublished', 'published', toolBlock],
  ]);
  await sql(`
    UPDATE policy_rule_targets SET app_tools=ARRAY['read','write'] WHERE rule_id='${draftToolBlock}';
    UPDATE policy_rules_v2 SET rate_limit=3,rate_limit_window='minute' WHERE id IN ('${safe}','${safeDraft}');
  `);
  const limitRisks = [
    [project, 'rate-limit', 'draft', safeDraft],
    [project, 'rate-limit', 'published', safe],
  ];
  expect(await inspect()).toEqual(limitRisks);
  // Conversion can also replace an existing grant when it rewrites the same agent and connection.
  const agent = randomUUID();
  await sql(`
    INSERT INTO agents(id,project_id,name,identifier,access_token,updated_at)
      VALUES ('${agent}','${project}','contract agent','rate-test',gen_random_uuid()::text,now());
    INSERT INTO policy_rule_identities(id,rule_id,agent_id)
      SELECT gen_random_uuid()::text,id,'${agent}' FROM policy_rules_v2 WHERE id IN ('${safe}','${safeDraft}');
    UPDATE policy_rules_v2 SET source='grant' WHERE id IN ('${safe}','${safeDraft}');
  `);
  expect(await inspect()).toEqual(limitRisks);
  await sql(`UPDATE policy_rules_v2 SET rate_limit=NULL,rate_limit_window=NULL WHERE id IN ('${safe}','${safeDraft}')`);
  expect(await inspect()).toEqual([]);
  await sql(`DELETE FROM agents WHERE id='${agent}'`);
  await sql(`DELETE FROM projects WHERE id IN ('${project}','${legacy}')`);
}

describe.runIf(CONTRACT)('OneCLI 1.42.0 -> 1.45.0 -> 1.42.0 upgrade and rollback contract', () => {
  it(
    'backs up 1.42.0 Postgres, upgrades to 1.45.0 with verified grant conversion, and rolls back cleanly to 1.42.0',
    async () => {
      const fromPins = { gateway: '1.42.0' } as const;
      const toPins = { gateway: ONECLI_GATEWAY_VERSION } as const;
      const { root: upgradeRoot, cleanup } = await upgradeWorkspace();
      const dockerEndpoint = await resolveDockerEndpoint();
      const [appPort, gatewayPort] = await freePorts();
      const upgradeLayout = createOnecliRuntimeLayout({
        instanceId: randomUUID(),
        instanceRoot: upgradeRoot,
        project: `gws-ea-upg-${randomBytes(4).toString('hex')}`,
        appPort,
        gatewayPort,
        dockerEndpoint,
      });
      const docker = (args: readonly string[]) =>
        runSanitizedCommand({
          command: 'docker',
          args,
          cwd: upgradeRoot,
          env: buildToolEnvironment(process.env, { DOCKER_HOST: dockerEndpoint }),
          timeoutMs: CALL_TIMEOUT_MS,
        });
      const wrapper142 = await resolveWrapperGatewayImage(fromPins);
      const wrapper145 = await resolveWrapperGatewayImage(toPins);
      for (const { image } of [wrapper142, wrapper145]) {
        const exists = async () => (await docker(['image', 'ls', '--quiet', image])).stdout.trim() !== '';
        if (!(await exists()))
          cleanup.defer(async () => {
            if (await exists()) await docker(['image', 'rm', image]);
          });
      }
      cleanup.defer(() => removeOnecliRuntime(upgradeLayout));

      // 1. Bring up a real 1.42.0 OneCLI stack with main (all) and browser (selective, model-only).
      const receipt142 = await reconcileOnecliRuntime(upgradeLayout, fromPins);
      const key142 = await fetchOnecliApiKey(upgradeLayout.appUrl);
      const admin142 = createOnecliAdmin(upgradeLayout.appUrl, key142, { gatewayUrl: upgradeLayout.gatewayUrl });

      const model = await importProviderCredential(receipt142, {
        name: 'Anthropic',
        type: 'anthropic',
        value: `sk-ant-api03-upgrade-${'0'.repeat(80)}`,
        hostPattern: 'api.anthropic.com',
      });
      const gcal = await admin142.createSecret({
        name: 'google-calendar',
        type: 'generic',
        value: 'ya29-upgrade-calendar-token',
        hostPattern: 'www.googleapis.com',
        headerName: 'Authorization',
        valueFormat: 'Bearer {value}',
      });
      expect(publishedGoogleSecretIds(await admin142.listSecrets()).get('google-calendar')).toBe(gcal);
      const opMcp = await admin142.createSecret({
        name: 'Operator MCP',
        type: 'generic',
        value: 'op-mcp-secret-value',
        hostPattern: 'mcp.operator.example.test',
        headerName: 'Authorization',
        valueFormat: 'Bearer {value}',
      });

      const mainGroup = `ag-main-${randomUUID().slice(0, 8)}`;
      const browserGroup = `ag-browser-${randomUUID().slice(0, 8)}`;
      await admin142.createAgent({ name: 'main', identifier: mainGroup });
      await admin142.createAgent({ name: 'browser', identifier: browserGroup });
      const agents142 = await admin142.listAgents();
      const mainAgent = agents142.find((agent) => agent.identifier === mainGroup)!;
      const browserAgent = agents142.find((agent) => agent.identifier === browserGroup)!;
      expect(mainAgent.secretMode).toBe('all');

      // Configure browser as selective + model-only using legacy 1.42 routes.
      const setMode = await fetch(
        new URL(`/v1/agents/${encodeURIComponent(browserAgent.id)}/secret-mode`, upgradeLayout.appUrl),
        {
          method: 'PATCH',
          headers: { authorization: `Bearer ${key142}`, 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'selective' }),
        },
      );
      expect(setMode.ok).toBe(true);
      const setSecrets = await fetch(
        new URL(`/v1/agents/${encodeURIComponent(browserAgent.id)}/secrets`, upgradeLayout.appUrl),
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${key142}`, 'content-type': 'application/json' },
          body: JSON.stringify({ secretIds: [model.id] }),
        },
      );
      expect(setSecrets.ok).toBe(true);

      // 2. Stage the 1.45.0 image while 1.42.0 serves, then take a fenced Postgres backup.
      const change = await prepareReleaseGatewayImage(upgradeLayout, { from: fromPins, to: toPins });
      expect(change).toEqual({
        current: wrapper142.image,
        release: wrapper145.image,
        currentVersion: fromPins.gateway,
        releaseVersion: toPins.gateway,
      });
      const backupFile = path.join(upgradeRoot, 'onecli-db-142.sql');
      await verifyPolicyFence(upgradeLayout, backupFile);
      await backupOnecliDatabase(upgradeLayout, backupFile, 'grant_conversion');

      // 3. Upgrade to 1.45.0 via restoreReleaseGateway (isolation + [grant-conversion] gate).
      const compose142 = renderOnecliCompose(upgradeLayout, fromPins, wrapper142.image);
      const compose145 = renderOnecliCompose(upgradeLayout, toPins, wrapper145.image);
      await restoreReleaseGateway(upgradeLayout, toPins, { compose: compose145, left: compose142 });
      await verifyOnecliGrantConversion(upgradeLayout);

      const admin145 = createOnecliAdmin(upgradeLayout.appUrl, key142, { gatewayUrl: upgradeLayout.gatewayUrl });
      const agents145 = await admin145.listAgents();
      expect(agents145.every((agent) => agent.secretMode !== 'all')).toBe(true);
      expect((await admin145.listAgentSecretGrants(mainAgent.id)).slice().sort()).toEqual(
        [model.id, gcal, opMcp].sort(),
      );
      expect(await admin145.listAgentSecretGrants(browserAgent.id)).toEqual([model.id]);

      // Two tokens share a host. Only main keeps the token that also permits Drive.
      const calendarOnly = await admin145.createSecret({
        name: CALENDAR_ONLY_CREDENTIAL.secretName,
        type: 'generic',
        value: 'ya29-calendar-only-token',
        hostPattern: CALENDAR_ONLY_CREDENTIAL.host,
        headerName: 'Authorization',
        valueFormat: 'Bearer {value}',
      });
      const helperGroup = `ag-helper-${randomUUID().slice(0, 8)}`;
      await admin145.createAgent({ name: 'helper', identifier: helperGroup });
      const helper = (await admin145.listAgents()).find((agent) => agent.identifier === helperGroup)!;
      await admin145.attachAgentSecretGrant(helper.id, gcal);
      await reconcileGroupGoogleGrants(helperGroup, {
        admin: admin145,
        mainGroupId: () => mainGroup,
        getCapabilities: async () => new Set(['google-calendar']),
      });
      expect(await admin145.listAgentSecretGrants(helper.id)).toEqual([calendarOnly]);
      expect((await admin145.listAgentSecretGrants(mainAgent.id)).slice().sort()).toEqual(
        [model.id, gcal, opMcp].sort(),
      );

      // 4. Roll back Postgres from the 1.42.0 backup and restore 1.42.0 Compose.
      const quarantineFile = path.join(upgradeRoot, 'onecli-db-145.sql');
      // Database recovery must work before the live Compose file can be repaired.
      const saved = { ...upgradeLayout, composeFile: path.join(upgradeRoot, 'kept-145.yaml') };
      await writeFile(saved.composeFile, compose145, { mode: 0o600 });
      await writeFile(upgradeLayout.composeFile, 'broken live configuration');
      await backupOnecliDatabase(saved, quarantineFile, 'archive');
      const postmasterStart = async () => {
        const { stdout } = await postgresQuery(saved, 'SELECT EXTRACT(EPOCH FROM pg_postmaster_start_time());');
        expect(stdout.trim()).toMatch(/^\d+(?:\.\d+)?$/u);
        return stdout.trim();
      };
      const beforeRestore = await postmasterStart();
      await restoreOnecliDatabase(saved, backupFile);
      expect(await postmasterStart()).not.toBe(beforeRestore);
      await restoreReleaseGateway(upgradeLayout, fromPins, { compose: compose142, left: compose145 });

      const secretsBack = await admin142.listSecrets();
      expect(secretsBack.map((secret) => secret.id)).toEqual(expect.arrayContaining([model.id, gcal, opMcp]));
      expect(secretsBack.some((secret) => secret.id === calendarOnly)).toBe(false);
      const agentsBack = await admin142.listAgents();
      expect(agentsBack.some((agent) => agent.identifier === helperGroup)).toBe(false);
      expect(agentsBack.find((agent) => agent.id === mainAgent.id)?.secretMode).toBe('all');
      expect(agentsBack.find((agent) => agent.id === browserAgent.id)?.secretMode).toBe('selective');

      // 5. A failed rollback has to bring back an already converted database, including post-update grants.
      await restoreOnecliDatabase(upgradeLayout, quarantineFile);
      await restoreReleaseGateway(upgradeLayout, toPins, { compose: compose145, left: compose142 });
      expect(await admin145.listAgentSecretGrants(helper.id)).toEqual([calendarOnly]);
      expect(await admin145.listAgentSecretGrants(browserAgent.id)).toEqual([model.id]);
      expect((await admin145.listAgentSecretGrants(mainAgent.id)).slice().sort()).toEqual(
        [model.id, gcal, opMcp].sort(),
      );
    },
    START_TIMEOUT_MS,
  );
});
