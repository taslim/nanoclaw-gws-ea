import { describe, expect, it, vi } from 'vitest';

import { googleCredentialFor } from '../modules/gws-ea-google/grant.js';
import { googleSecretMetadata } from '../modules/gws-ea-google/testing/onecli.js';
import { reconcileMainIdentity, type MainIdentityDependencies } from './identity.js';
import { createOnecliAdmin } from './onecli-admin.js';
import type { InstanceRuntimeConfig } from './service.js';

const GROUP_ID = 'ag-11111111-1111-4111-8111-111111111111';
const ADMIN_KEY = `oc_${'a'.repeat(64)}`;

function runtimeConfig(): InstanceRuntimeConfig {
  const instanceId = '11111111-1111-4111-8111-111111111111';
  const root = '/opt/gws-ea/11111111';
  const secrets = `${root}/secrets`;
  const project = `gws-ea-${instanceId.replaceAll('-', '')}`;
  return {
    schema_version: 3,
    instance_id: instanceId,
    install_id: instanceId.replaceAll('-', ''),
    instance_root: root,
    checkout_root: `${root}/nanoclaw`,
    state_root: `${root}/state`,
    node_path: '/usr/bin/node',
    home_directory: '/Users/operator',
    allocated_ports: { onecli_app: 31_002, onecli_gateway: 31_003 },
    agent_egress_network: `${project}-agent-egress`,
    onecli_project: project,
    onecli_app_url: 'http://127.0.0.1:31002',
    onecli_gateway_url: 'http://127.0.0.1:31003',
    onecli_gateway_container: `${project}-gateway-1`,
    selected_provider: 'claude',
    docker_endpoint: 'unix:///var/run/docker.sock',
    secret_files: {
      gchat_subscriber_key: `${secrets}/gchat-subscriber-key.json`,
      onecli_runtime_api_key: `${secrets}/onecli-runtime-api-key`,
      onecli_admin_api_key: `${secrets}/onecli-admin-api-key`,
    },
  };
}

interface FakeState {
  groupCreated: number;
  /** Main's persona as NanoClaw holds it: stamped from the template, or edited since. */
  persona: string;
  groupCreateArgs: Array<readonly string[]>;
  provider: string | null;
  /** Every `groups config update` main's reconcile ran. */
  configWriteArgs: Array<readonly string[]>;
  /** Main's container timezone as its container config holds it; null follows the install's. */
  timezone: string | null;
  profileWrites: number;
  profileWriteArgs: Array<readonly string[]>;
  /** The principal's name and timezone as the profile holds them. */
  principalDisplayName: string | null;
  principalTimezone: string | null;
  /** The principal's addresses as the profile holds them. */
  principalEmails: readonly string[];
  /** The agents OneCLI holds; 1.45 agents start with zero grants and selective/omitted secretMode. */
  agents: Array<{
    id: string;
    identifier: string;
    name: string;
    secretMode?: 'all' | 'selective';
    grants: string[];
  }>;
  secrets: Array<{ id: string; name: string; type: string; hostPattern: string }>;
  grantWrites: number;
  grantDetaches: number;
  /** Main's shared skills as its container config holds them. */
  skills: readonly string[] | 'all';
  /** Every ncl call, in order, by its first two words. */
  calls: string[];
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function harness(
  options: {
    failAfterGrantOnce?: boolean;
    neverApplyGrant?: boolean;
    /** A NanoClaw whose config update leaves the provider as it was. */
    ignoreProvider?: boolean;
    /** A release whose main reconcile leaves main on every shared skill. */
    ignoreSkills?: boolean;
    /** OneCLI's list does not yet show main's agent, which a create then finds there (409). */
    listLagsCreate?: boolean;
    /** Omit model secret from OneCLI vault. */
    noModelSecret?: boolean;
  } = {},
): {
  state: FakeState;
  dependencies: MainIdentityDependencies;
} {
  const state: FakeState = {
    groupCreated: 0,
    persona: 'stamped from the template',
    groupCreateArgs: [],
    provider: null,
    configWriteArgs: [],
    timezone: null,
    profileWrites: 0,
    profileWriteArgs: [],
    principalDisplayName: null,
    principalTimezone: null,
    principalEmails: [],
    agents: [],
    secrets: options.noModelSecret
      ? []
      : [{ id: 'sec-anthropic', name: 'Anthropic', type: 'anthropic', hostPattern: 'api.anthropic.com' }],
    grantWrites: 0,
    grantDetaches: 0,
    skills: 'all',
    calls: [],
  };
  let failed = false;
  const runNcl = vi.fn(async (_config: InstanceRuntimeConfig, args: readonly string[]) => {
    state.calls.push(`${args[0]} ${args[1]}`);
    if (args[0] === 'gws-ea-main' && args[1] === 'reconcile') {
      if (!options.ignoreSkills) state.skills = ['agent-browser'];
      return { agent_group_id: flagValue(args, '--agent-group-id'), skills: state.skills };
    }
    if (args[0] === 'groups' && args[1] === 'create') {
      state.groupCreateArgs.push(args);
      const group = { id: GROUP_ID, name: 'main', folder: 'main', agent_provider: null, created_at: 'now' };
      if (state.groupCreated === 0) {
        state.groupCreated += 1;
        return group;
      }
      // As NanoClaw does: a group already carrying the plugin is restamped with --yes, and only planned without.
      const apply = args.includes('--yes');
      const customized = state.persona !== 'stamped from the template';
      if (apply) state.persona = 'stamped from the template';
      const changes = customized
        ? [{ surface: 'persona', name: 'instructions.prepend.md', action: 'update', customized }]
        : [];
      return { group, plugin: 'gws-ea-main', applied: apply, changes, report: [], note: apply ? 'applied' : 'DRY RUN' };
    }
    if (args[0] === 'groups' && args[1] === 'config') {
      state.configWriteArgs.push(args);
      if (!options.ignoreProvider) state.provider = flagValue(args, '--provider') ?? state.provider;
      state.timezone = flagValue(args, '--timezone') ?? state.timezone;
      return { agent_group_id: GROUP_ID, provider: state.provider, timezone: state.timezone };
    }
    if (args[0] === 'gws-ea-profile' && args[1] === 'reconcile') {
      state.profileWrites += 1;
      state.profileWriteArgs.push(args);
      state.principalDisplayName = flagValue(args, '--principal-first-name') ?? state.principalDisplayName;
      state.principalTimezone = flagValue(args, '--principal-timezone') ?? state.principalTimezone;
      const declared = flagValue(args, '--principal-emails');
      if (declared !== undefined) state.principalEmails = JSON.parse(declared) as string[];
      // As the host does: main's container runs in the timezone the profile holds.
      state.timezone = state.principalTimezone;
      return {
        main_agent_group_id: GROUP_ID,
        principal_display_name: state.principalDisplayName,
        principal_timezone: state.principalTimezone,
        principal_emails: state.principalEmails,
      };
    }
    throw new Error(`Unexpected ncl call: ${args.join(' ')}`);
  });
  let listed = !options.listLagsCreate;
  /** The instance's OneCLI app behind `fetch`, administered by the real client. */
  const onecli = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (url.pathname === '/v1/secrets' && method === 'GET') {
      return json(state.secrets);
    }
    if (url.pathname === '/v1/agents' && method === 'GET') {
      const visible = listed ? state.agents : state.agents.filter((agent) => agent.identifier !== GROUP_ID);
      return json(
        visible.map(({ id, identifier, name, secretMode }) => ({
          id,
          identifier,
          name,
          ...(secretMode === undefined ? {} : { secretMode }),
        })),
      );
    }
    if (url.pathname === '/v1/agents' && method === 'POST') {
      listed = true;
      if (state.agents.some((agent) => agent.identifier === body.identifier)) {
        return json({ error: 'An agent with this identifier already exists' }, 409);
      }
      const agent = {
        id: 'oc-main',
        identifier: GROUP_ID,
        name: 'main',
        secretMode: 'selective' as const,
        grants: [] as string[],
      };
      state.agents.push(agent);
      return json({ id: agent.id, identifier: agent.identifier, name: agent.name, secretMode: agent.secretMode }, 201);
    }
    const grantsMatch = /^\/v1\/agents\/([^/]+)\/grants$/u.exec(url.pathname);
    if (grantsMatch && method === 'GET') {
      const agent = state.agents.find((entry) => entry.id === decodeURIComponent(grantsMatch[1]!));
      if (!agent) return json({ error: 'not found' }, 404);
      return json({ secrets: agent.grants.map((secretId) => ({ secretId })) });
    }
    const secretGrantMatch = /^\/v1\/agents\/([^/]+)\/grants\/secrets\/([^/]+)$/u.exec(url.pathname);
    if (secretGrantMatch) {
      const agent = state.agents.find((entry) => entry.id === decodeURIComponent(secretGrantMatch[1]!));
      const secretId = decodeURIComponent(secretGrantMatch[2]!);
      if (!agent) return json({ error: 'not found' }, 404);
      if (method === 'PUT') {
        state.grantWrites += 1;
        if (!options.neverApplyGrant && !agent.grants.includes(secretId)) {
          agent.grants.push(secretId);
        }
        if (options.failAfterGrantOnce && !failed) {
          failed = true;
          throw new TypeError('fetch failed: connection reset after the grant side effect');
        }
        return json({ success: true });
      }
      if (method === 'DELETE') {
        state.grantDetaches += 1;
        agent.grants = agent.grants.filter((id) => id !== secretId);
        return json({ success: true });
      }
    }
    throw new Error(`Unexpected OneCLI call: ${method} ${url.pathname} ${JSON.stringify(body)}`);
  });
  const onecliAdmin = async (config: InstanceRuntimeConfig) =>
    createOnecliAdmin(config.onecli_app_url, ADMIN_KEY, { fetch: onecli as unknown as typeof globalThis.fetch });
  return {
    state,
    dependencies: {
      runNcl,
      onecliAdmin,
      onecliPins: { gateway: '1.45.0' },
      providerCredential: { name: 'Anthropic', type: 'anthropic', hostPattern: 'api.anthropic.com' },
    },
  };
}

/** Main once it is published: the profile holds the principal, and a reconcile names none. */
const input = {
  assistantName: { firstName: 'Aya', lastName: null },
  assistantWorkspaceEmail: 'aya@example.test',
};

/** Who the principal is, as create declared them. */
const seed = {
  name: { firstName: 'Morgan', lastName: null },
  timezone: 'America/Los_Angeles',
  emails: ['morgan@example.test'],
};

/** Main's first publication, which seeds the profile with the principal. */
const create = { ...input, principal: seed };

describe('main identity reconciliation', () => {
  it('rejects invalid profile input before mutating NanoClaw or OneCLI', async () => {
    const { state, dependencies } = harness();

    await expect(
      reconcileMainIdentity(
        runtimeConfig(),
        { ...input, assistantWorkspaceEmail: 'not-an-email', principal: { ...seed, timezone: 'Not/A-Timezone' } },
        dependencies,
      ),
    ).rejects.toThrow(/email/i);

    expect(state).toMatchObject({ groupCreated: 0, provider: null, profileWrites: 0, agents: [] });
  });

  it('refuses a same-host operator credential in place of the declared model before granting access', async () => {
    const { state, dependencies } = harness({ noModelSecret: true });
    state.secrets.push({ id: 'other', name: 'Operator key', type: 'anthropic', hostPattern: 'api.anthropic.com' });
    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toMatchObject({
      code: 'onecli_model_credential_missing',
    });
    expect(state.grantWrites).toBe(0);
    expect(state.profileWrites).toBe(0);
  });

  it('refuses a same-host operator secret under a managed name before attaching grants or publishing main', async () => {
    const { state, dependencies } = harness();
    const unrelated = {
      ...googleSecretMetadata(googleCredentialFor('calendar'), 'sec-other'),
      pathPattern: '/drive/v3',
    };
    state.secrets.push(unrelated);
    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toThrow('pathPattern');
    expect(state.agents.flatMap((agent) => agent.grants)).toEqual([]);
    expect(state.profileWrites).toBe(0);
  });

  it('stamps one main group, selects its provider, grants its model and Google secrets while preserving operator grants, then publishes the profile', async () => {
    const { state, dependencies } = harness();
    state.secrets.push(googleSecretMetadata(googleCredentialFor('calendar'), 'sec-gcal'), {
      id: 'sec-op',
      name: 'Operator MCP',
      type: 'generic',
      hostPattern: 'mcp.internal.test',
    });
    state.agents.push({
      id: 'oc-main',
      identifier: GROUP_ID,
      name: 'main',
      secretMode: 'selective',
      grants: ['sec-op'],
    });

    const result = await reconcileMainIdentity(runtimeConfig(), create, dependencies);
    await reconcileMainIdentity(
      runtimeConfig(),
      { ...input, assistantName: { firstName: 'Aya', lastName: 'Renamed' } },
      dependencies,
    );

    expect(result).toEqual({ agentGroupId: GROUP_ID, onecliAgentId: 'oc-main' });
    expect(state.groupCreated).toBe(1);
    expect(state.agents).toHaveLength(1);
    expect(state.provider).toBe('claude');
    expect(state.agents[0]!.grants).toEqual(['sec-op', 'sec-anthropic', 'sec-gcal']);
    expect(state.grantWrites).toBe(2);
    expect(state.grantDetaches).toBe(0);
    expect(state.profileWrites).toBe(2);
  });

  it('never restamps an existing main, so repairing a changed profile keeps its edited persona', async () => {
    const { state, dependencies } = harness();
    await reconcileMainIdentity(runtimeConfig(), create, dependencies);
    state.persona = 'edited by the principal';

    // A resume that finds the profile different repairs the identity.
    const repaired = await reconcileMainIdentity(
      runtimeConfig(),
      { ...input, assistantName: { firstName: 'Aya', lastName: 'Renamed' } },
      dependencies,
    );

    expect(repaired.agentGroupId).toBe(GROUP_ID);
    expect(state.persona).toBe('edited by the principal');
    expect(state.groupCreated).toBe(1);
    expect(state.groupCreateArgs).toEqual([
      ['groups', 'create', '--template', 'gws-ea/main', '--name', 'main'],
      ['groups', 'create', '--template', 'gws-ea/main', '--name', 'main'],
    ]);
    expect(state.profileWrites).toBe(2);
  });

  it('refuses an answer that says the existing main was restamped', async () => {
    const { state, dependencies } = harness();
    await reconcileMainIdentity(runtimeConfig(), create, dependencies);
    const runNcl = dependencies.runNcl!;
    const restamping: MainIdentityDependencies = {
      ...dependencies,
      runNcl: (config, args) => runNcl(config, args[1] === 'create' ? [...args, '--yes'] : args),
    };

    await expect(reconcileMainIdentity(runtimeConfig(), input, restamping)).rejects.toThrow(/existing main group/u);
    expect(state.profileWrites).toBe(1);
  });

  it('resumes after an ambiguous grant side effect without duplicating main or its OneCLI agent', async () => {
    const { state, dependencies } = harness({ failAfterGrantOnce: true });
    state.agents.push({ id: 'oc-main', identifier: GROUP_ID, name: 'main', secretMode: 'selective', grants: [] });
    state.agents.push({ id: 'oc-other', identifier: 'ag-other', name: 'other', secretMode: 'selective', grants: [] });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toMatchObject({
      code: 'onecli_request_failed',
    });
    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).resolves.toMatchObject({
      agentGroupId: GROUP_ID,
      onecliAgentId: 'oc-main',
    });

    expect(state.groupCreated).toBe(1);
    expect(state.agents).toHaveLength(2);
    expect(state.profileWrites).toBe(1);
    expect(state.agents).toContainEqual({
      id: 'oc-main',
      identifier: GROUP_ID,
      name: 'main',
      secretMode: 'selective',
      grants: ['sec-anthropic'],
    });
    expect(state.agents).toContainEqual({
      id: 'oc-other',
      identifier: 'ag-other',
      name: 'other',
      secretMode: 'selective',
      grants: [],
    });
    expect(state.grantWrites).toBe(1);
  });

  it("creates main's agent when OneCLI's list does not show it, reading it from the list when the create answers 409", async () => {
    const { state, dependencies } = harness({ listLagsCreate: true });
    state.agents.push({
      id: 'oc-main',
      identifier: GROUP_ID,
      name: 'main',
      secretMode: 'selective',
      grants: ['sec-anthropic'],
    });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).resolves.toEqual({
      agentGroupId: GROUP_ID,
      onecliAgentId: 'oc-main',
    });
    expect(state.agents).toHaveLength(1);
    expect(state.profileWrites).toBe(1);
  });

  it("accepts main's agent with omitted secretMode when its required grants are present", async () => {
    const { state, dependencies } = harness();
    state.agents.push({ id: 'oc-main', identifier: GROUP_ID, name: 'main', grants: ['sec-anthropic'] });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).resolves.toMatchObject({
      onecliAgentId: 'oc-main',
    });
    expect(state.grantWrites).toBe(0);
    expect(state.profileWrites).toBe(1);
  });

  it('fails closed before publishing canonical main when required grants cannot be verified', async () => {
    const { state, dependencies } = harness({ neverApplyGrant: true });
    state.agents.push({ id: 'oc-main', identifier: GROUP_ID, name: 'main', secretMode: 'selective', grants: [] });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toMatchObject({
      code: 'onecli_grants_mismatch',
    });
    expect(state.profileWrites).toBe(0);
  });

  it('fails closed when main is still in legacy all-secrets mode', async () => {
    const { state, dependencies } = harness();
    state.agents.push({ id: 'oc-main', identifier: GROUP_ID, name: 'main', secretMode: 'all', grants: [] });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toMatchObject({
      code: 'onecli_secret_mode_mismatch',
    });
    expect(state.grantWrites).toBe(0);
    expect(state.profileWrites).toBe(0);
  });

  it.each(['selective', undefined] as const)(
    'requires operator recovery instead of widening a 1.42 main with secretMode %s',
    async (secretMode) => {
      const { state, dependencies } = harness();
      state.agents.push({ id: 'oc-main', identifier: GROUP_ID, name: 'main', secretMode, grants: ['sec-anthropic'] });

      await expect(
        reconcileMainIdentity(runtimeConfig(), create, { ...dependencies, onecliPins: { gateway: '1.42.0' } }),
      ).rejects.toMatchObject({
        code: 'onecli_secret_mode_mismatch',
        message: expect.stringContaining(`Verify that agent oc-main belongs to group ${GROUP_ID}`),
      });
      expect(state.grantWrites).toBe(0);
      expect(state.profileWrites).toBe(0);
    },
  );

  it('rejects a pre-existing OneCLI identity collision instead of adopting it', async () => {
    const { state, dependencies } = harness();
    state.agents.push({ id: 'oc-other', identifier: 'ag-other', name: 'main', secretMode: 'selective', grants: [] });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toThrow(/collision/i);
    expect(state.profileWrites).toBe(0);
  });

  it("seeds the profile with the principal's name, timezone and addresses when it first publishes main", async () => {
    const { state, dependencies } = harness();

    await reconcileMainIdentity(
      runtimeConfig(),
      {
        ...input,
        assistantName: { firstName: 'Aya Ren', lastName: 'Wu' },
        principal: { ...seed, name: { firstName: 'Morgan Ann', lastName: 'Ellery' }, timezone: 'Africa/Lagos' },
      },
      dependencies,
    );

    const [published] = state.profileWriteArgs;
    expect(flagValue(published!, '--principal-first-name')).toBe('Morgan Ann');
    expect(flagValue(published!, '--principal-last-name')).toBe('Ellery');
    expect(flagValue(published!, '--assistant-first-name')).toBe('Aya Ren');
    expect(flagValue(published!, '--assistant-last-name')).toBe('Wu');
    expect(flagValue(published!, '--principal-timezone')).toBe('Africa/Lagos');
    expect(flagValue(published!, '--principal-emails')).toBe(JSON.stringify(['morgan@example.test']));
  });

  it('rejects unsafe components before mutating NanoClaw or OneCLI', async () => {
    const { state, dependencies } = harness();
    await expect(
      reconcileMainIdentity(
        runtimeConfig(),
        {
          ...create,
          principal: { ...seed, name: { firstName: 'Morgan', lastName: '<script>' } },
        },
        dependencies,
      ),
    ).rejects.toMatchObject({ code: 'invalid_identity' });
    expect(state).toMatchObject({ groupCreated: 0, provider: null, profileWrites: 0, agents: [] });
  });

  it("seeds the principal's timezone in the zone's own spelling, since main's container runs in it", async () => {
    const { state, dependencies } = harness();

    await reconcileMainIdentity(
      runtimeConfig(),
      { ...input, principal: { ...seed, timezone: 'europe/london' } },
      dependencies,
    );

    expect(flagValue(state.profileWriteArgs[0]!, '--principal-timezone')).toBe('Europe/London');
  });

  it("rejects a UTC offset as the principal's timezone before mutating NanoClaw or OneCLI", async () => {
    const { state, dependencies } = harness();

    await expect(
      reconcileMainIdentity(runtimeConfig(), { ...input, principal: { ...seed, timezone: '+05:30' } }, dependencies),
    ).rejects.toMatchObject({ code: 'invalid_identity', message: 'Principal timezone is invalid' });
    expect(state).toMatchObject({ groupCreated: 0, provider: null, timezone: null, profileWrites: 0, agents: [] });
  });

  it("writes none of the principal's profile once main is published, and leaves main's container timezone to the host", async () => {
    const { state, dependencies } = harness();
    await reconcileMainIdentity(runtimeConfig(), create, dependencies);
    // The principal changed their name and timezone through main since.
    state.principalDisplayName = 'Juno Hale';
    state.principalTimezone = 'Europe/London';
    state.timezone = 'Europe/London';

    await reconcileMainIdentity(runtimeConfig(), input, dependencies);

    const updated = state.profileWriteArgs.at(-1)!;
    for (const flag of [
      '--principal-first-name',
      '--principal-last-name',
      '--principal-timezone',
      '--principal-emails',
    ]) {
      expect(updated, flag).not.toContain(flag);
    }
    expect(state).toMatchObject({
      principalDisplayName: 'Juno Hale',
      principalTimezone: 'Europe/London',
      timezone: 'Europe/London',
    });
    // The host derives main's container timezone from the profile; the control plane never sets it.
    expect(state.configWriteArgs).toHaveLength(2);
    for (const args of state.configWriteArgs) expect(args).not.toContain('--timezone');
  });

  it("fails before publishing the profile when main's provider does not persist", async () => {
    const { state, dependencies } = harness({ ignoreProvider: true });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toThrow(/did not persist/i);
    expect(state.profileWrites).toBe(0);
  });

  it("gives main the release's skills before the profile publishes it", async () => {
    const { state, dependencies } = harness();

    await reconcileMainIdentity(runtimeConfig(), create, dependencies);

    expect(state.skills).toEqual(['agent-browser']);
    expect(state.calls.indexOf('gws-ea-main reconcile')).toBeGreaterThan(state.calls.indexOf('groups create'));
    expect(state.calls.indexOf('gws-ea-main reconcile')).toBeLessThan(state.calls.indexOf('gws-ea-profile reconcile'));
  });

  it("fails before publishing the profile when main's skills stay NanoClaw's full set", async () => {
    const { state, dependencies } = harness({ ignoreSkills: true });

    await expect(reconcileMainIdentity(runtimeConfig(), create, dependencies)).rejects.toThrow(/skills/i);
    expect(state.profileWrites).toBe(0);
  });

  it("publishes the principal's declared addresses with the profile, lowercased and each once", async () => {
    const { state, dependencies } = harness();

    await reconcileMainIdentity(
      runtimeConfig(),
      {
        ...input,
        principal: { ...seed, emails: ['Morgan@Example.test', 'morgan@work.example.test', 'morgan@example.test'] },
      },
      dependencies,
    );

    expect(flagValue(state.profileWriteArgs[0]!, '--principal-emails')).toBe(
      JSON.stringify(['morgan@example.test', 'morgan@work.example.test']),
    );
    expect(state.principalEmails).toEqual(['morgan@example.test', 'morgan@work.example.test']);
  });

  it("leaves the principal's addresses to the profile when a reconcile declares no principal", async () => {
    const { state, dependencies } = harness();
    state.principalEmails = ['added-by-the-principal@example.test'];

    await reconcileMainIdentity(runtimeConfig(), input, dependencies);

    expect(state.profileWriteArgs[0]).not.toContain('--principal-emails');
    expect(state.principalEmails).toEqual(['added-by-the-principal@example.test']);
  });

  it.each([
    ['a malformed address', ['morgan@example.test', 'not-an-email']],
    ['no address', []],
    ["the assistant's own address", ['morgan@example.test', 'AYA@example.test']],
    ["a plus-addressed spelling of the assistant's own", ['morgan@example.test', 'aya+x@example.test']],
    ['two spellings of one Gmail address', ['morganellery@gmail.com', 'Morgan.Ellery@gmail.com']],
  ])('rejects principal addresses with %s before mutating NanoClaw or OneCLI', async (_case, principalEmails) => {
    const { state, dependencies } = harness();

    await expect(
      reconcileMainIdentity(
        runtimeConfig(),
        { ...input, principal: { ...seed, emails: principalEmails } },
        dependencies,
      ),
    ).rejects.toMatchObject({ code: 'invalid_identity' });
    expect(state).toMatchObject({ groupCreated: 0, provider: null, timezone: null, profileWrites: 0, agents: [] });
  });

  it("names the conflict: a dotted spelling of the assistant's Gmail, or the listed spelling another repeats", async () => {
    const { dependencies } = harness();
    const gmailAssistant = { ...input, assistantWorkspaceEmail: 'ayaassistant@gmail.com' };

    await expect(
      reconcileMainIdentity(
        runtimeConfig(),
        { ...gmailAssistant, principal: { ...seed, emails: ['Aya.Assistant@gmail.com'] } },
        dependencies,
      ),
    ).rejects.toMatchObject({
      code: 'invalid_identity',
      message: "aya.assistant@gmail.com is the assistant's own address, not one of the principal's",
    });
    await expect(
      reconcileMainIdentity(
        runtimeConfig(),
        { ...input, principal: { ...seed, emails: ['morganellery@gmail.com', 'Morgan.Ellery@gmail.com'] } },
        dependencies,
      ),
    ).rejects.toMatchObject({
      message:
        "morgan.ellery@gmail.com is another spelling of morganellery@gmail.com, already one of the principal's addresses",
    });
  });

  it("fails when the profile does not hold the principal's declared addresses", async () => {
    const { dependencies } = harness();
    const runNcl = dependencies.runNcl!;
    const forgetful: MainIdentityDependencies = {
      ...dependencies,
      runNcl: async (config, args) => {
        const result = await runNcl(config, args);
        return args[0] === 'gws-ea-profile' ? { main_agent_group_id: GROUP_ID, principal_emails: [] } : result;
      },
    };

    await expect(reconcileMainIdentity(runtimeConfig(), create, forgetful)).rejects.toMatchObject({
      code: 'profile_mismatch',
    });
  });
});
