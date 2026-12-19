import { describe, expect, it, vi } from 'vitest';

import { createOnecliAdmin, type OnecliAdmin } from '../../gws-ea/onecli-admin.js';
import {
  entitledGoogleSecretNames,
  publishedGoogleSecretIds,
  reconcileAllGoogleGrants,
  reconcileGroupGoogleGrants,
} from './gateway-grants.js';
import { AGENT_GOOGLE_CREDENTIALS, ONECLI_GOOGLE_CREDENTIALS } from './grant.js';
import { googleSecretMetadata } from './testing/onecli.js';

interface FakeVault {
  readonly secrets: Array<{ id: string; name: string; hostPattern: string }>;
  readonly agents: Map<string, { id: string; identifier: string; name: string; secretMode: string; grants: string[] }>;
  readonly admin: OnecliAdmin;
}

function fakeVault(
  extraSecrets: Array<{ id: string; name: string; hostPattern: string }> = [
    { id: 'sec-model', name: 'Anthropic', hostPattern: 'api.anthropic.com' },
    { id: 'sec-operator', name: 'Linear MCP', hostPattern: 'mcp.linear.example.test' },
  ],
): FakeVault {
  const secrets = [
    ...extraSecrets,
    ...ONECLI_GOOGLE_CREDENTIALS.map((credential) => googleSecretMetadata(credential, `sec-${credential.secretName}`)),
  ];
  const agents = new Map<
    string,
    { id: string; identifier: string; name: string; secretMode: string; grants: string[] }
  >();
  let seq = 0;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    if (url.pathname === '/v1/secrets' && method === 'GET') return Response.json(secrets);
    if (url.pathname === '/v1/cache/invalidate' && method === 'POST') return Response.json({ invalidated: true });
    if (url.pathname === '/v1/agents' && method === 'GET') {
      return Response.json(
        [...agents.values()].map(({ id, identifier, name, secretMode }) => ({ id, identifier, name, secretMode })),
      );
    }
    if (url.pathname === '/v1/agents' && method === 'POST') {
      const identifier = String(body?.identifier);
      const name = String(body?.name);
      if (agents.has(identifier)) return Response.json({ error: 'exists' }, { status: 409 });
      agents.set(identifier, { id: `oc-${++seq}`, identifier, name, secretMode: 'selective', grants: [] });
      return Response.json({}, { status: 201 });
    }
    const grantsMatch = /^\/v1\/agents\/([^/]+)\/grants$/u.exec(url.pathname);
    if (grantsMatch && method === 'GET') {
      const agent = [...agents.values()].find((entry) => entry.id === decodeURIComponent(grantsMatch[1]!));
      if (!agent) return Response.json({ error: 'not found' }, { status: 404 });
      return Response.json({ secrets: agent.grants.map((secretId) => ({ secretId })) });
    }
    const secretGrantMatch = /^\/v1\/agents\/([^/]+)\/grants\/secrets\/([^/]+)$/u.exec(url.pathname);
    if (secretGrantMatch) {
      const agent = [...agents.values()].find((entry) => entry.id === decodeURIComponent(secretGrantMatch[1]!));
      const secretId = decodeURIComponent(secretGrantMatch[2]!);
      if (!agent) return Response.json({ error: 'not found' }, { status: 404 });
      if (method === 'PUT') {
        if (!agent.grants.includes(secretId)) agent.grants.push(secretId);
        return Response.json({ success: true });
      }
      if (method === 'DELETE') {
        agent.grants = agent.grants.filter((id) => id !== secretId);
        return Response.json({ success: true });
      }
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  });
  return {
    secrets,
    agents,
    admin: createOnecliAdmin('http://127.0.0.1:31002', `oc_${'k'.repeat(32)}`, {
      gatewayUrl: 'http://127.0.0.1:15001',
      fetch: fetch as unknown as typeof globalThis.fetch,
    }),
  };
}

describe('entitledGoogleSecretNames', () => {
  const allGoogleCaps = new Set(['google-calendar', 'google-mail-read', 'google-directory', 'google-workspace']);

  it('grants all 7 Google host credentials to main when it holds all Google capabilities', () => {
    expect([...entitledGoogleSecretNames(allGoogleCaps, true)].sort()).toEqual(
      AGENT_GOOGLE_CREDENTIALS.map((credential) => credential.secretName).sort(),
    );
  });

  it('withholds main-only google-workspace credentials from non-main groups even when they hold all capabilities', () => {
    expect([...entitledGoogleSecretNames(allGoogleCaps, false)].sort()).toEqual([
      'google-calendar-only',
      'google-directory',
      'google-gmail-read',
    ]);
  });

  it('maps individual capabilities to exact Google host secrets and returns empty for sealed groups', () => {
    expect([...entitledGoogleSecretNames(new Set(['google-mail-read']), false)]).toEqual(['google-gmail-read']);
    expect([...entitledGoogleSecretNames(new Set(['reply', 'browser', 'time']), false)]).toEqual([]);
  });
});

describe('reconcileGroupGoogleGrants', () => {
  it.each([
    { pathPattern: '/drive/v3/*' },
    { valueSource: 'onepassword' },
    { scope: 'organization' },
    { opRef: 'op://external/item/key' },
    { type: 'openai' },
    { injectionConfig: { headerName: 'X-Token', valueFormat: '{value}' } },
  ])('refuses a Calendar-only namesake with different metadata %j without changing any grants', async (changes) => {
    const vault = fakeVault();
    const entry = vault.secrets.find((secret) => secret.name === 'google-calendar-only')!;
    Object.assign(entry, changes);
    await vault.admin.createAgent({ identifier: 'peer', name: 'peer' });
    const agent = vault.agents.get('peer')!;
    agent.grants = ['sec-model', 'sec-operator', 'sec-google-calendar'];
    const attach = vi.spyOn(vault.admin, 'attachAgentSecretGrant');
    const detach = vi.spyOn(vault.admin, 'detachAgentSecretGrant');
    await expect(
      reconcileGroupGoogleGrants('peer', {
        admin: vault.admin,
        getCapabilities: async () => new Set(['google-calendar']),
        mainGroupId: () => 'owner',
      }),
    ).rejects.toThrow(/google-calendar-only.*unexpected metadata/);
    expect(attach).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    expect(agent.grants).toEqual(['sec-model', 'sec-operator', 'sec-google-calendar']);
  });

  it('refuses to count a conflicting or ambiguous Main credential as published', () => {
    const { secrets } = fakeVault();
    const entry = secrets.find((secret) => secret.name === 'google-calendar')!;
    expect(() =>
      publishedGoogleSecretIds([...secrets, { ...entry, id: 'duplicate', hostPattern: 'other.example' }]),
    ).toThrow(/Multiple google-calendar/);
    expect(() => publishedGoogleSecretIds([{ ...entry, valueSource: 'external' }])).toThrow(/valueSource/);
    expect(() => publishedGoogleSecretIds([{ ...entry, pathPattern: '/drive/v3/*' }])).toThrow(/pathPattern/);
    expect(() => publishedGoogleSecretIds([{ ...entry, hostPattern: 'other.example' }])).toThrow(/hostPattern/);
  });

  it('revokes the converted Calendar and Drive grant even before a narrower token is published', async () => {
    const vault = fakeVault();
    vault.secrets.splice(
      vault.secrets.findIndex((secret) => secret.name === 'google-calendar-only'),
      1,
    );
    await vault.admin.createAgent({ name: 'helper', identifier: 'ag-helper' });
    const agent = vault.agents.get('ag-helper')!;
    agent.grants = ['sec-google-calendar', 'sec-model'];
    await reconcileGroupGoogleGrants('ag-helper', {
      admin: vault.admin,
      getCapabilities: async () => new Set(['google-calendar']),
      mainGroupId: () => 'ag-main',
    });
    expect(agent.grants).toEqual(['sec-model']);
  });

  it('rejects an unrestricted peer even before the first Google publication, without creating a missing identity', async () => {
    const vault = fakeVault();
    vault.secrets.length = 0;
    const mainGroupId = vi.fn(() => null);
    const options = {
      admin: vault.admin,
      createMissingAgent: true,
      groupName: 'helper',
      mainGroupId,
      getCapabilities: async () => new Set(['google-calendar']),
    };
    await reconcileGroupGoogleGrants('peer', options);
    expect(vault.agents.size).toBe(0);
    await vault.admin.createAgent({ identifier: 'peer', name: 'helper' });
    await reconcileGroupGoogleGrants('peer', options);
    vault.agents.get('peer')!.secretMode = 'all';
    await expect(reconcileGroupGoogleGrants('peer', options)).rejects.toThrow(/unrestricted access/);
    await expect(
      reconcileAllGoogleGrants(vault.admin, {
        ...options,
        listGroups: async () => [{ id: 'peer', name: 'helper' }],
        isProtected: async () => false,
      }),
    ).rejects.toThrow(/unrestricted access/);
    expect(mainGroupId).not.toHaveBeenCalled();
  });

  it('attaches all 7 Google grants to main while preserving model and operator MCP grants', async () => {
    const vault = fakeVault();
    vault.agents.set('ag-main', {
      id: 'oc-main',
      identifier: 'ag-main',
      name: 'main',
      secretMode: 'selective',
      grants: ['sec-model', 'sec-operator'],
    });

    await reconcileGroupGoogleGrants('ag-main', {
      admin: vault.admin,
      getCapabilities: async () =>
        new Set(['google-calendar', 'google-mail-read', 'google-directory', 'google-workspace']),
      mainGroupId: () => 'ag-main',
    });

    expect(vault.agents.get('ag-main')!.grants.slice().sort()).toEqual(
      ['sec-model', 'sec-operator', ...AGENT_GOOGLE_CREDENTIALS.map((c) => `sec-${c.secretName}`)].sort(),
    );
  });

  it('attaches capability-exact grants to non-main groups and detaches revoked Google grants without touching model or operator grants', async () => {
    const vault = fakeVault();
    vault.agents.set('ag-custom', {
      id: 'oc-custom',
      identifier: 'ag-custom',
      name: 'research',
      secretMode: 'selective',
      grants: ['sec-model', 'sec-operator', 'sec-google-docs', 'sec-google-gmail-read', 'sec-google-calendar'],
    });

    await reconcileGroupGoogleGrants('ag-custom', {
      admin: vault.admin,
      getCapabilities: async () => new Set(['google-calendar']),
      mainGroupId: () => 'ag-main',
    });

    expect(vault.agents.get('ag-custom')!.grants.slice().sort()).toEqual([
      'sec-google-calendar-only',
      'sec-model',
      'sec-operator',
    ]);
  });

  it('creates a missing OneCLI identity on spawn only when the group is entitled to Google access', async () => {
    const vault = fakeVault();

    await reconcileGroupGoogleGrants('ag-no-google', {
      admin: vault.admin,
      getCapabilities: async () => new Set(['reply']),
      mainGroupId: () => 'ag-main',
      groupName: 'no-google',
      createMissingAgent: true,
    });
    expect(vault.agents.has('ag-no-google')).toBe(false);

    await reconcileGroupGoogleGrants('ag-cal', {
      admin: vault.admin,
      getCapabilities: async () => new Set(['google-calendar']),
      mainGroupId: () => 'ag-main',
      groupName: 'calendar-helper',
      createMissingAgent: true,
    });
    expect(vault.agents.get('ag-cal')?.grants).toEqual(['sec-google-calendar-only']);
  });
});

describe('reconcileAllGoogleGrants', () => {
  it('repairs other groups when one identity fails and still reports that the pass needs a retry', async () => {
    const vault = fakeVault();
    const groups = ['blocked', 'peer'].map((id) => ({ id, name: id }));
    for (const group of groups) await vault.admin.createAgent({ name: group.name, identifier: group.id });
    vi.spyOn(vault.admin, 'listAgentSecretGrants').mockRejectedValueOnce(new Error('temporary refusal'));
    await expect(
      reconcileAllGoogleGrants(vault.admin, {
        listGroups: async () => groups,
        mainGroupId: () => 'owner',
        isProtected: async () => false,
        getCapabilities: async () => new Set(['google-mail-read']),
      }),
    ).rejects.toThrow('temporary refusal');
    expect(vault.agents.get('peer')!.grants).toEqual(['sec-google-gmail-read']);
  });

  it('uses the profile published while reading the group, preserving verified main grants', async () => {
    const vault = fakeVault();
    const grants = AGENT_GOOGLE_CREDENTIALS.map((credential) => `sec-${credential.secretName}`);
    await vault.admin.createAgent({ identifier: 'ag-owner', name: 'renamed' });
    vault.agents.get('ag-owner')!.grants = [...grants];
    const detach = vi.spyOn(vault.admin, 'detachAgentSecretGrant');
    let main: string | null = null;
    await reconcileAllGoogleGrants(vault.admin, {
      listGroups: async () => [{ id: 'ag-owner', name: 'renamed' }],
      mainGroupId: () => main,
      isProtected: async () => false,
      getCapabilities: async () => {
        main = 'ag-owner';
        return new Set(['google-calendar', 'google-mail-read', 'google-directory', 'google-workspace']);
      },
    });
    expect(detach).not.toHaveBeenCalled();
    expect(vault.agents.get('ag-owner')!.grants).toEqual(grants);
  });

  it('reconciles non-protected groups and skips host-owned sealed groups completely', async () => {
    const vault = fakeVault();
    vault.agents.set('ag-main', {
      id: 'oc-main',
      identifier: 'ag-main',
      name: 'main',
      secretMode: 'selective',
      grants: ['sec-model'],
    });
    vault.agents.set('ag-browser', {
      id: 'oc-browser',
      identifier: 'ag-browser',
      name: 'browser',
      secretMode: 'selective',
      grants: ['sec-model', 'sec-google-calendar'],
    });
    vault.agents.set('ag-custom', {
      id: 'oc-custom',
      identifier: 'ag-custom',
      name: 'custom',
      secretMode: 'selective',
      grants: ['sec-model'],
    });

    await reconcileAllGoogleGrants(vault.admin, {
      listGroups: async () => [
        { id: 'ag-main', name: 'main' },
        { id: 'ag-browser', name: 'browser' },
        { id: 'ag-custom', name: 'custom' },
      ],
      mainGroupId: () => 'ag-main',
      isProtected: async (id) => id === 'ag-browser',
      getCapabilities: async (id) => {
        if (id === 'ag-main')
          return new Set(['google-calendar', 'google-mail-read', 'google-directory', 'google-workspace']);
        if (id === 'ag-custom') return new Set(['google-calendar', 'google-workspace']);
        return new Set(['browser']);
      },
    });

    expect(vault.agents.get('ag-main')!.grants).toHaveLength(1 + AGENT_GOOGLE_CREDENTIALS.length);
    // Non-main custom group gets google-calendar only (google-workspace stays main-only).
    expect(vault.agents.get('ag-custom')!.grants.slice().sort()).toEqual(['sec-google-calendar-only', 'sec-model']);
    // Protected sealed browser group is untouched so sealed-gateway admission catches any drift.
    expect(vault.agents.get('ag-browser')!.grants).toEqual(['sec-model', 'sec-google-calendar']);
    expect(publishedGoogleSecretIds(vault.secrets).size).toBe(AGENT_GOOGLE_CREDENTIALS.length);
  });
});
