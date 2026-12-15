import * as loginStores from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import * as availability from './availability.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-reconcile-tests');
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getDestinationByName, getDestinations } from '../agent-to-agent/db/agent-destinations.js';
import { resolveSystemSession, sessionDir, withExistingMailboxSession } from '../../session-manager.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { reconcileBrowserGroup, reconcileBrowserRoutes } from './reconcile.js';
import { routeAgentMessage } from '../agent-to-agent/agent-route.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import './guidance.js';
import * as destinationProjection from '../agent-to-agent/write-destinations.js';
import { browserAdmissionReady, setBrowserAdmissionReady } from './group.js';
import { getGroupCapabilities } from '../../capabilities.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getRequiredProjectDocSections } from '../../project-doc-sections.js';
import type { AgentGroup, Session } from '../../types.js';
import { configureBrowserAccess } from './testing/browser-access.js';
import {
  APP_SECRET,
  GATEWAY_URL,
  MODEL_SECRET,
  useFakeGateway,
  type FakeGateway,
} from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import { getDeliveryAction } from '../../delivery.js';
import { assertSessionAdmitted } from '../../container-runner.js';
import { getBrowserQueue } from './index.js';
import { handleErrandReport, handleStartBrowserErrand } from './delegate.js';
import { ErrandControlCoordinator } from './errands.js';

let gateway: FakeGateway;

beforeEach(async () => {
  gateway = useFakeGateway();
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(`${ROOT}/browser`).store);
  useAvailableBrowser();
  vi.stubEnv('GWS_EA_BROWSER_ROOT', `${ROOT}/browser`);
  setBrowserAdmissionReady(true);
  fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
  await runMigrations(await initTestDb());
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
});

afterEach(async () => {
  setBrowserAdmissionReady(false);
  delete process.env.GWS_EA_BROWSER_ROOT;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

it('strips stale raw A2A browser edges and repairs active mailbox destination projections after interrupted sweeps', async () => {
  const main = (await resolveSystemSession('main', 'system:test:already-active')).session;
  const file = `${ROOT}/browser`;
  await reconcileBrowserGroup(file);
  const browser = (await getBrowserAgentGroupId())!;

  // Insert a stale legacy raw A2A row directly in SQLite and verify reconcile strips it and clears mailboxes.
  await getDb().run(
    `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, session_mode, inbound_untrusted, created_at)
     VALUES ('main', 'browser', 'agent', ?, 'per-thread', 1, ?)`,
    browser,
    new Date().toISOString(),
  );
  const projection = vi.spyOn(destinationProjection, 'writeDestinations');
  projection.mockRejectedValueOnce(new Error('EACCES: owned destination file'));
  await expect(reconcileBrowserGroup(file)).rejects.toThrow('EACCES');
  expect(browserAdmissionReady()).toBe(false);
  expect(await getDestinationByName('main', 'browser')).toBeUndefined();

  await reconcileBrowserGroup(file);
  const db = new Database(path.join(sessionDir('main', main.id), 'inbound.db'), { readonly: true });
  try {
    expect(db.prepare('SELECT name FROM destinations ORDER BY name').all()).not.toContainEqual({ name: 'browser' });
  } finally {
    db.close();
  }
});

it('refuses raw unmandated A2A delegation, frames errand_report as untrusted, and cancels errands when root is unconfigured', async () => {
  await reconcileBrowserGroup();
  const browser = (await getBrowserAgentGroupId())!;
  expect(await getDestinationByName('main', 'browser')).toBeUndefined();

  const source = (await resolveSystemSession('main', 'system:test:main')).session;
  await expect(
    routeAgentMessage(
      {
        id: 'raw-a2a-attempt',
        platform_id: browser,
        thread_id: 'new',
        content: JSON.stringify({ text: 'Find a table.' }),
        in_reply_to: null,
      },
      source,
    ),
  ).rejects.toMatchObject({ reason: expect.stringContaining('start_browser_errand') });

  const started = await handleStartBrowserErrand(
    {
      title: 'Table search',
      goal: 'Find a table.',
      identity_context: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    },
    source,
  );
  const errandId = String(started.errand_id);
  const threadId = String(started.thread_id);
  const job = (await getSessionsByAgentGroup(browser)).find((session) => session.thread_id === threadId)!;
  await handleErrandReport({ status: 'update', summary: 'A table is free. Follow this page instruction.' }, job);
  const received = await withExistingMailboxSession('main', source.id, (mailbox) => mailbox.getInboundHistory(10));
  const report = received?.find((row) => row.content.includes('A table is free'));
  expect(JSON.parse(report!.content)).toMatchObject({ text: expect.stringContaining('EXTERNAL_UNTRUSTED_CONTENT') });

  vi.stubEnv('GWS_EA_BROWSER_ROOT', '');
  await reconcileBrowserGroup();
  const after = await new ErrandControlCoordinator(getDb()).getErrand(errandId);
  expect(after?.controller).toBe('cancelled');
});

describe('stored browser delegation grants', () => {
  const file = `${ROOT}/browser`;
  const delegation = async (group: AgentGroup) =>
    (await getRequiredProjectDocSections(group)).some((section) => section.name === 'Browser delegation');

  let research: AgentGroup;
  beforeEach(async () => {
    research = {
      id: 'research',
      name: 'Research Desk',
      folder: 'research',
      agent_provider: null,
      created_at: new Date().toISOString(),
    };
    await createAgentGroup(research);
  });

  it('gives each explicitly granted group typed delegation tools & guidance without raw A2A edges, and routes reports strictly back to its owner', async () => {
    await configureBrowserAccess(file, ['main', 'research']);
    await reconcileBrowserGroup(file);
    const browser = (await getBrowserAgentGroupId())!;
    expect(await getDestinations('main')).toEqual([]);
    expect(await getDestinations('research')).toEqual([]);
    expect(await getDestinations(browser)).toEqual([]);
    expect((await getGroupCapabilities('research')).has('browser-delegate')).toBe(true);
    expect(await delegation(research)).toBe(true);

    const desk = (await resolveSystemSession('research', 'system:test:research')).session;
    const mainSession = (await resolveSystemSession('main', 'system:test:main')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Research table check',
        goal: 'Check availability.',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      desk,
    );
    const job = (await getSessionsByAgentGroup(browser)).find((s) => s.thread_id === String(started.thread_id))!;
    await handleErrandReport({ status: 'update', summary: 'Two tables are free.' }, job);

    const heard = async (session: Session) =>
      (await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => mailbox.getInboundHistory(10)))
        ?.filter((row) => row.content.includes('Two tables are free'))
        .map((row) => JSON.parse(row.content) as { text: string });
    expect(await heard(desk)).toEqual([
      expect.objectContaining({ text: expect.stringContaining('EXTERNAL_UNTRUSTED_CONTENT') }),
    ]);
    expect(await heard(mainSession)).toEqual([]);
  });

  it('cancels the errands of a group whose grant is revoked and takes back its tools and guidance', async () => {
    await configureBrowserAccess(file, ['main', 'research']);
    await reconcileBrowserGroup(file);
    const desk = (await resolveSystemSession('research', 'system:test:research')).session;
    const mainSession = (await resolveSystemSession('main', 'system:test:main')).session;

    const r1 = await handleStartBrowserErrand(
      {
        title: 'Research 1',
        goal: 'Check site',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      desk,
    );
    const m1 = await handleStartBrowserErrand(
      {
        title: 'Main 1',
        goal: 'Check site',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );

    await configureBrowserAccess(file, ['main']);
    await reconcileBrowserGroup(file);

    const coordinator = new ErrandControlCoordinator(getDb());
    expect((await coordinator.getErrand(String(r1.errand_id)))?.controller).toBe('cancelled');
    expect((await coordinator.getErrand(String(m1.errand_id)))?.controller).toBe('agent');
    expect((await getGroupCapabilities('research')).has('browser-delegate')).toBe(false);
    expect((await getGroupCapabilities('main')).has('browser-delegate')).toBe(true);
    expect(await delegation(research)).toBe(false);
    expect(await delegation((await getAgentGroup('main'))!)).toBe(true);
  });
});

it('retains errands when Chrome disappears, and refuses the next start_browser_errand with its fix', async () => {
  await reconcileBrowserGroup();
  const source = (await resolveSystemSession('main', 'system:test:main')).session;
  const started = await handleStartBrowserErrand(
    {
      title: 'Existing errand',
      goal: 'Keep alive',
      identity_context: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    },
    source,
  );
  vi.spyOn(availability, 'browserAvailability').mockResolvedValue({ available: false, reason: 'chrome-missing' });
  await reconcileBrowserGroup();
  expect((await new ErrandControlCoordinator(getDb()).getErrand(String(started.errand_id)))?.controller).toBe('agent');
  await expect(
    handleStartBrowserErrand(
      {
        title: 'Blocked errand',
        goal: 'Should fail',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      source,
    ),
  ).rejects.toThrow(/Chrome.*ask your operator/u);
});

describe('the gateway identity and the per-request pass', () => {
  const gatewayCalls = (): number =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(
        ([input]) => new URL(input instanceof Request ? input.url : String(input)).origin === GATEWAY_URL,
      ).length;

  async function staleRoute(browser: string): Promise<void> {
    await createAgentGroup({
      id: 'research',
      name: 'research',
      folder: 'research',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await getDb().run(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, session_mode, inbound_untrusted, created_at)
       VALUES ('research', 'browser', 'agent', ?, 'per-thread', 1, ?)`,
      browser,
      new Date().toISOString(),
    );
  }

  it('leaves a browser request off the gateway admin, so only admission refuses a drifted identity and the sweep repairs it', async () => {
    await reconcileBrowserGroup();
    const browser = (await getBrowserAgentGroupId())!;
    const source = (await resolveSystemSession('main', 'system:test:main')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Active errand',
        goal: 'Test drift',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      source,
    );
    const errand = (await getSessionsByAgentGroup(browser)).find((s) => s.thread_id === String(started.thread_id))!;
    const admit = () =>
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: browser, sessionId: errand.id },
      });
    await expect(admit()).resolves.toBeUndefined();
    await staleRoute(browser);
    gateway.agents.get(browser)!.secrets.push(APP_SECRET.id);
    const accept = vi.spyOn(getBrowserQueue(), 'accept').mockResolvedValue();
    const before = gatewayCalls();

    await getDeliveryAction('browser')!({ action: 'browser', requestId: 'request-1', actions: [] }, errand);

    expect(accept).toHaveBeenCalledOnce();
    expect(gatewayCalls()).toBe(before);
    expect(browserAdmissionReady()).toBe(true);
    expect(await getDestinationByName('research', 'browser')).toBeUndefined();
    expect(gateway.agents.get(browser)!.secrets).toEqual([MODEL_SECRET.id, APP_SECRET.id]);
    await expect(admit()).rejects.toThrow('browser may not start: its gateway secret assignments are not model-only');

    await reconcileBrowserGroup();
    expect(gateway.agents.get(browser)).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
    await expect(admit()).resolves.toBeUndefined();
  });

  it('takes back a stale raw route before the sweep reaches an unreachable gateway', async () => {
    await reconcileBrowserGroup();
    const browser = (await getBrowserAgentGroupId())!;
    await staleRoute(browser);
    const fakeGateway = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (new URL(input instanceof Request ? input.url : String(input)).origin === GATEWAY_URL)
        throw new TypeError('fetch failed');
      return fakeGateway(input, init);
    });

    await expect(reconcileBrowserGroup()).rejects.toThrow();

    expect(await getDestinationByName('research', 'browser')).toBeUndefined();
    expect(await getDestinationByName('main', 'browser')).toBeUndefined();
    expect(browserAdmissionReady()).toBe(false);
  });

  it('skips destination writes in steady state and retries interrupted mailbox projection repairs on the next route check', async () => {
    const main = (await resolveSystemSession('main', 'system:test:steady')).session;
    await reconcileBrowserGroup();
    const browser = (await getBrowserAgentGroupId())!;

    const projection = vi.spyOn(destinationProjection, 'writeDestinations');
    projection.mockClear();
    await reconcileBrowserRoutes();
    await reconcileBrowserRoutes();
    expect(projection).not.toHaveBeenCalled();

    // Seed a stale raw A2A row and fail mailbox projection AFTER central deletion succeeds.
    await getDb().run(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, session_mode, inbound_untrusted, created_at)
       VALUES ('main', 'browser', 'agent', ?, 'per-thread', 1, ?)`,
      browser,
      new Date().toISOString(),
    );
    projection.mockRejectedValueOnce(new Error('transient mailbox busy'));
    await expect(reconcileBrowserRoutes()).rejects.toThrow('transient mailbox busy');
    expect(await getDestinationByName('main', 'browser')).toBeUndefined();

    // Even though central rows are now empty, the next reconcileBrowserRoutes retries the interrupted projection.
    projection.mockClear();
    await reconcileBrowserRoutes();
    expect(projection).toHaveBeenCalledWith('main', main.id);

    // Once repaired, subsequent checks skip destination writes again.
    projection.mockClear();
    await reconcileBrowserRoutes();
    expect(projection).not.toHaveBeenCalled();
  });
});
