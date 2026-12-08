import { useAvailableBrowser } from './testing/browser-runtime.js';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-group-tests');
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  GROUPS_DIR: `${ROOT}/groups`,
  DATA_DIR: `${ROOT}/data`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

import { getGroupCapabilities, resolveCapabilities } from '../../capabilities.js';
import { materializeContainerJson } from '../../container-config.js';
import { assertSessionAdmitted } from '../../container-runner.js';
import { getDb } from '../../db/connection.js';
import { ensureContainerConfig, getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { assertWiringAdmitted } from '../../db/wiring-admission.js';
import { getRequiredProjectDocSections } from '../../project-doc-sections.js';
import { resolveSystemSession } from '../../session-manager.js';
import { createDestination } from '../agent-to-agent/db/agent-destinations.js';
import '../capabilities/index.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import { reconcileSealedGateway } from '../gws-ea-sealed-gateway/gateway.js';
import {
  APP_SECRET,
  MODEL_SECRET,
  useFakeGateway,
  type FakeGateway,
} from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import { browserAccessGroups, browserDelegators, errandSource, hasBrowserAccess } from './access.js';
import './destination-policy.js';
import { BROWSER_NAME, browserGroupDrift, ensureBrowserGroup, setBrowserAdmissionReady } from './group.js';
import './guidance.js';
import './index.js';
import { reconcileBrowserGroup } from './reconcile.js';
import { configureBrowserAccess } from './testing/browser-access.js';

let gateway: FakeGateway;

it('reads the group that opened an errand from its thread alone', () => {
  expect(errandSource('system:a2a:ag-research:msg-1')).toBe('ag-research');
  expect(errandSource('system:a2a:ag-main:msg:with:colons')).toBe('ag-main');
  for (const thread of [null, undefined, '', 'system:task:scheduled', 'system:a2a:ag-main:', 'system:a2a::x'])
    expect(errandSource(thread)).toBeUndefined();
});

describe('sealed browser group, access, and destination policy', () => {
  beforeEach(async () => {
    gateway = useFakeGateway();
    useAvailableBrowser();
    setBrowserAdmissionReady(true);
    fs.rmSync(ROOT, { recursive: true, force: true });
    await runMigrations(await initTestDb());
  });
  afterEach(async () => {
    setBrowserAdmissionReady(false);
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('stamps the exact sealed composition once, enforces model-only gateway isolation, and refuses capability or gateway drift', async () => {
    await createAgentGroup({
      id: 'main',
      name: 'main',
      folder: 'main',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ? WHERE singleton = 1`,
      'main',
    );
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
    process.env.GWS_EA_BROWSER_ROOT = `${ROOT}/browser`;
    gateway.createDefault('main', 'main');

    const id = await ensureBrowserGroup();
    expect(await ensureBrowserGroup()).toBe(id);
    expect(await getBrowserAgentGroupId()).toBe(id);
    expect(await getContainerConfig(id)).toMatchObject({
      model: 'claude-sonnet-5-5',
      cli_scope: 'disabled',
      skills: '[]',
      capabilities: JSON.stringify(['browser', 'reply', 'files-send', 'files-read', 'time', 'request-status']),
    });
    expect(await browserGroupDrift(id)).toEqual(['its gateway identity is missing']);
    await reconcileSealedGateway(id, BROWSER_NAME);
    expect(await browserGroupDrift(id)).toEqual([]);
    expect(gateway.agents.get(id)).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
    expect(gateway.injected(id, APP_SECRET.hostPattern)).toEqual([]);
    expect(gateway.injected(id, MODEL_SECRET.hostPattern)).toEqual([MODEL_SECRET.id]);

    const errand = (await resolveSystemSession(id, 'system:a2a:main:errand')).session;
    const admit = () =>
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: id, sessionId: errand.id },
      });
    await expect(admit()).resolves.toBeUndefined();

    gateway.agents.get(id)!.secrets.push(APP_SECRET.id);
    expect(await browserGroupDrift(id)).toEqual(['its gateway secret assignments are not model-only']);
    await expect(admit()).rejects.toThrow('browser may not start: its gateway secret assignments are not model-only');
    gateway.agents.get(id)!.secretMode = 'all';
    await expect(admit()).rejects.toThrow('its gateway secret mode is not selective');
    await reconcileSealedGateway(id, BROWSER_NAME);
    await expect(admit()).resolves.toBeUndefined();
    expect(gateway.agents.get('main')).toMatchObject({ secretMode: 'all', secrets: [] });
    expect(gateway.injected('main', APP_SECRET.hostPattern)).toEqual([APP_SECRET.id]);

    await updateContainerConfigJson(id, 'capabilities', [
      'browser',
      'reply',
      'files-send',
      'files-read',
      'time',
      'request-status',
      'shell',
    ]);
    expect(await browserGroupDrift(id)).toEqual([expect.stringContaining('capabilities')]);
    await expect(admit()).rejects.toThrow('browser may not start');
    expect(resolveCapabilities('all', 'main')).not.toContain('browser-delegate');
    expect(resolveCapabilities('all', 'main')).not.toContain('browser');
  });

  it('keeps main guidance stable across browser-root availability without card solicitation or operator CLI jargon', async () => {
    const main = {
      id: 'main',
      name: 'main',
      folder: 'main',
      agent_provider: null,
      created_at: new Date().toISOString(),
    };
    await createAgentGroup(main);
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ? WHERE singleton = 1`,
      main.id,
    );
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
    process.env.GWS_EA_BROWSER_ROOT = `${ROOT}/browser`;
    const initialGuidance = (await getRequiredProjectDocSections(main)).find(
      (section) => section.name === 'Browser delegation',
    )?.body;
    expect(initialGuidance).toContain('Never ask for or accept card details in chat');
    expect(initialGuidance).not.toMatch(/relay_code|no_item_for_site|vault_unavailable|outcome_unknown|--job/u);
    expect(initialGuidance).not.toMatch(/gws-ea|capabilit|service account/iu);
    vi.stubEnv('GWS_EA_BROWSER_ROOT', '');
    expect(
      (await getRequiredProjectDocSections(main)).find((section) => section.name === 'Browser delegation')?.body,
    ).toBe(initialGuidance);
  });

  it('admits only canonical errands for main and explicitly granted groups while gating admission readiness', async () => {
    for (const id of ['main', 'research'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ? WHERE singleton = 1`,
      'main',
    );
    await configureBrowserAccess(`${ROOT}/browser`, ['research']);
    await reconcileBrowserGroup();
    const id = (await getBrowserAgentGroupId())!;
    const own = (await resolveSystemSession(id, 'system:a2a:main:errand')).session;
    const research = (await resolveSystemSession(id, 'system:a2a:research:errand')).session;
    await expect(
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: id, sessionId: own.id },
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: id, sessionId: research.id },
      }),
    ).resolves.toBeUndefined();
    setBrowserAdmissionReady(false);
    for (const disposition of ['create', 'adopt'] as const)
      await expect(
        assertSessionAdmitted({ disposition, key: { installSlug: 'test', agentGroupId: id, sessionId: own.id } }),
      ).rejects.toThrow('host browser recovery is unavailable');
    setBrowserAdmissionReady(true);
    await expect(
      assertSessionAdmitted({
        disposition: 'adopt',
        key: { installSlug: 'test', agentGroupId: id, sessionId: own.id },
      }),
    ).resolves.toBeUndefined();
    for (const thread of ['system:a2a:external:errand', 'system:task:scheduled', 'system:channel:chat']) {
      const foreign = (await resolveSystemSession(id, thread)).session;
      await expect(
        assertSessionAdmitted({
          disposition: 'create',
          key: { installSlug: 'test', agentGroupId: id, sessionId: foreign.id },
        }),
      ).rejects.toThrow('errand delegated by an agent with browser access');
    }
  });

  it('hands delegate and purchase-outcome capabilities to main and explicitly granted groups only', async () => {
    for (const id of ['main', 'research', 'desk']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
      await ensureContainerConfig(id);
    }
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ? WHERE singleton = 1`,
      'main',
    );
    expect((await getGroupCapabilities('main')).has('browser-delegate')).toBe(true);
    expect((await getGroupCapabilities('main')).has('browser-purchase-outcome')).toBe(true);
    expect((await getGroupCapabilities('research')).has('browser-delegate')).toBe(false);
    expect((await getGroupCapabilities('desk')).has('browser-purchase-outcome')).toBe(false);
    await updateContainerConfigJson('research', 'capabilities', ['reply', 'browser-delegate']);
    expect((await getGroupCapabilities('research')).has('browser-purchase-outcome')).toBe(true);
    expect((await materializeContainerJson('research')).capabilities).toEqual([
      'reply',
      'browser-delegate',
      'browser-purchase-outcome',
      'gws-ea-principal-pages',
    ]);
    expect((await materializeContainerJson('main')).capabilities).toEqual(
      expect.arrayContaining(['browser-delegate', 'browser-purchase-outcome']),
    );
    expect(
      JSON.parse(fs.readFileSync(`${ROOT}/groups/main/container.json`, 'utf8')) as { capabilities: string[] },
    ).toMatchObject({ capabilities: expect.arrayContaining(['browser-delegate']) });
  });

  it('resolves browser access strictly from explicit non-sealed keys and deduplicates delegator names', async () => {
    for (const [id, name] of [
      ['ag-main', 'main'],
      ['ag-browser', 'browser'],
      ['ag-external', 'external-email'],
      ['ag-chat', 'external-chat'],
      ['ag-research', 'Research Desk'],
      ['ag-other-main', 'Main'],
    ])
      await createAgentGroup({ id, name, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ?, external_email_agent_group_id = ?, external_chat_agent_group_id = ? WHERE singleton = 1`,
      'ag-main',
      'ag-browser',
      'ag-external',
      'ag-chat',
    );
    expect(await hasBrowserAccess('ag-main')).toBe(true);
    expect(await hasBrowserAccess('ag-research')).toBe(false);
    await ensureContainerConfig('ag-research');
    await updateContainerConfigJson('ag-research', 'capabilities', 'all');
    expect(await hasBrowserAccess('ag-research')).toBe(false);
    await updateContainerConfigJson('ag-research', 'capabilities', ['browser-delegate']);
    expect(await hasBrowserAccess('ag-research')).toBe(true);
    expect(await browserAccessGroups()).toEqual(expect.arrayContaining(['ag-main', 'ag-research']));

    for (const id of ['ag-browser', 'ag-external', 'ag-chat']) {
      await ensureContainerConfig(id);
      await updateContainerConfigJson(id, 'capabilities', ['browser-delegate']);
      expect(await hasBrowserAccess(id)).toBe(false);
    }
    expect(await hasBrowserAccess('ag-gone')).toBe(false);

    await ensureContainerConfig('ag-other-main');
    await updateContainerConfigJson('ag-other-main', 'capabilities', ['browser-delegate']);
    expect(await browserDelegators()).toEqual(
      expect.arrayContaining([
        { agentGroupId: 'ag-other-main', name: 'main-2' },
        { agentGroupId: 'ag-research', name: 'research-desk' },
        { agentGroupId: 'ag-main', name: 'main' },
      ]),
    );
  });

  it('admits sealed per-thread untrusted A2A edges only for authorized delegators and blocks direct channel wiring', async () => {
    for (const id of ['main', 'browser', 'external'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
      'main',
      'browser',
    );
    const out = {
      agent_group_id: 'main',
      local_name: 'browser',
      target_type: 'agent' as const,
      target_id: 'browser',
      created_at: new Date().toISOString(),
      session_mode: 'per-thread' as const,
      inbound_untrusted: 1 as const,
    };
    await createDestination(out);
    await createDestination({
      ...out,
      agent_group_id: 'browser',
      local_name: 'main',
      target_id: 'main',
      session_mode: 'agent-shared',
      inbound_untrusted: 0,
    });
    await expect(createDestination({ ...out, agent_group_id: 'external' })).rejects.toThrow(
      'only an agent with browser access may address browser',
    );
    await expect(
      createDestination({ ...out, agent_group_id: 'browser', local_name: 'external', target_id: 'external' }),
    ).rejects.toThrow('browser may address only the agents with browser access');
    await expect(createDestination({ ...out, local_name: 'unsafe', session_mode: 'agent-shared' })).rejects.toThrow(
      'per-thread',
    );
    await expect(createDestination({ ...out, local_name: 'trusted', inbound_untrusted: 0 })).rejects.toThrow(
      'untrusted',
    );

    await ensureContainerConfig('external');
    await updateContainerConfigJson('external', 'capabilities', ['browser-delegate']);
    await createDestination({ ...out, agent_group_id: 'external' });
    await createDestination({
      ...out,
      agent_group_id: 'browser',
      local_name: 'external',
      target_id: 'external',
      session_mode: 'agent-shared',
      inbound_untrusted: 0,
    });
    await expect(
      createDestination({ ...out, agent_group_id: 'external', local_name: 'trusted-browser', inbound_untrusted: 0 }),
    ).rejects.toThrow('untrusted');

    await expect(
      assertWiringAdmitted({
        operation: 'create',
        proposed: {
          id: 'browser-channel',
          messaging_group_id: 'principal-chat',
          agent_group_id: 'browser',
          engage_mode: 'pattern',
          engage_pattern: '.',
          sender_scope: 'all',
          ignored_message_policy: 'drop',
          session_mode: 'per-thread',
          priority: 0,
          created_at: new Date().toISOString(),
        },
      }),
    ).rejects.toThrow('delegated errand');
  });
});
