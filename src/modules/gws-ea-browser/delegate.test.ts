import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-delegate-tests');
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import '../gws-ea-profile/index.js';
import '../gws-ea-matters/index.js';
import { closeMatter, getMatter, openMatter } from '../gws-ea-matters/db.js';
import {
  configureBrowserDelegateHooks,
  handleErrandReport,
  handleManageBrowserErrand,
  handleStartBrowserErrand,
} from './delegate.js';
import { ErrandControlCoordinator, parseErrandMandate } from './errands.js';
import './index.js';
import * as loginStoreModule from './login-store.js';
import { configureBrowserAccess } from './testing/browser-access.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

describe('browser errand delegation regressions', () => {
  beforeEach(async () => {
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${ROOT}/browser`).store);
    useAvailableBrowser();
    vi.stubEnv('GWS_EA_BROWSER_ROOT', `${ROOT}/browser`);
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
    await runMigrations(await initTestDb());
    for (const id of ['main', 'browser', 'research']) {
      await createAgentGroup({
        id,
        name: id,
        folder: id,
        agent_provider: null,
        created_at: new Date().toISOString(),
      });
    }
    await getDb().run(
      `UPDATE gws_ea_profile
       SET assistant_first_name = COALESCE(assistant_first_name, 'Juno'),
           principal_first_name = COALESCE(principal_first_name, 'Morgan'),
           main_agent_group_id = ?,
           browser_agent_group_id = ?
       WHERE singleton = 1`,
      'main',
      'browser',
    );
    await configureBrowserAccess(`${ROOT}/browser`, ['research']);
    configureBrowserDelegateHooks({
      wakeSession: async () => true,
      resolveTakeoverUrl: async () => ({ takeoverAvailable: false }),
    });
  });

  afterEach(async () => {
    configureBrowserDelegateHooks({});
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('preserves a concurrently narrowed mandate when amend updates title only', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-amend')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Buy concert tickets',
        goal: 'Purchase two balcony seats',
        identity_context: 'assistant',
        mandate: {
          spend: { mode: 'up_to', currency: 'USD', max_minor: 20_000 },
          effects: ['navigate', 'fill', 'pay_via_pay_tool'],
        },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);

    // Simulate a concurrent mandate narrowing landing between handleManageBrowserErrand's
    // initial getErrand read and coordinator.amendMandate's transaction.
    const originalGetErrand = ErrandControlCoordinator.prototype.getErrand;
    let narrowedOnce = false;
    vi.spyOn(ErrandControlCoordinator.prototype, 'getErrand').mockImplementation(async function (
      this: ErrandControlCoordinator,
      id: string,
    ) {
      const row = await originalGetErrand.call(this, id);
      if (!narrowedOnce && row && id === errandId) {
        narrowedOnce = true;
        const narrowed = await new ErrandControlCoordinator(getDb()).amendMandate({
          errandId,
          callerAgentGroupId: 'main',
          isMainDelegator: true,
          mandate: {
            spend: { mode: 'none' },
            effects: ['navigate'],
          },
        });
        expect(narrowed.ok).toBe(true);
      }
      return row;
    });

    const amended = await handleManageBrowserErrand(
      {
        errand_id: errandId,
        operation: 'amend',
        title: 'Check ticket availability only',
      },
      mainSession,
    );

    expect(narrowedOnce).toBe(true);
    expect(amended).toMatchObject({
      status: 'amended',
      errand_id: errandId,
      mandate: {
        spend: { mode: 'none' },
        effects: ['navigate'],
      },
    });

    const persisted = await new ErrandControlCoordinator(getDb()).getErrand(errandId);
    expect(persisted?.title).toBe('Check ticket availability only');
    expect(parseErrandMandate(persisted!.mandate_json)).toEqual({
      spend: { mode: 'none' },
      effects: ['navigate'],
    });
  });

  it('persists files in latest_report_json and includes them in the delegator inbox report', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-report')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Download invoice',
        goal: 'Fetch April PDF receipt',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const threadId = String(started.thread_id);
    const browserSession = (await resolveSystemSession('browser', threadId)).session;

    await expect(
      handleErrandReport(
        {
          status: 'update',
          summary: 'Bad files field',
          files: '/workspace/april.pdf',
        },
        browserSession,
      ),
    ).rejects.toThrow(/array/iu);

    const reported = await handleErrandReport(
      {
        status: 'completed',
        summary: 'Saved April invoice.',
        facts: { invoice_number: 'INV-42' },
        files: ['  /workspace/receipts/april.pdf  ', '', '   ', '/workspace/receipts/summary.png'],
      },
      browserSession,
    );
    expect(reported).toMatchObject({
      status: 'recorded',
      errand_id: errandId,
      report_status: 'completed',
    });

    const readBack = await handleManageBrowserErrand({ errand_id: errandId, operation: 'read' }, mainSession);
    expect(readBack.latest_report).toMatchObject({
      status: 'completed',
      summary: 'Saved April invoice.',
      facts: { invoice_number: 'INV-42' },
      files: ['/workspace/receipts/april.pdf', '/workspace/receipts/summary.png'],
    });

    const inbox = await withExistingMailboxSession('main', mainSession.id, (mailbox) => mailbox.getInboundHistory(20));
    const reportMsg = inbox?.find((entry) => entry.content.includes('Saved April invoice.'));
    expect(reportMsg).toBeDefined();
    const parsedContent = JSON.parse(reportMsg!.content) as { text: string; sender: string };
    expect(parsedContent.sender).toBe('browser');
    expect(parsedContent.text).toContain('Files: /workspace/receipts/april.pdf, /workspace/receipts/summary.png');
    expect(parsedContent.text).toContain('EXTERNAL_UNTRUSTED_CONTENT');
  });

  it('links start_browser_errand matter_id into gws_ea_matter_links and cancels the errand when the matter closes', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-matter')).session;
    const researchSession = (await resolveSystemSession('research', 'system:test:research-matter')).session;

    const opened = (
      await openMatter({
        title: 'Book flights',
        openLoop: 'Find and book refundable fares.',
        links: [],
      })
    ).matter;

    // Non-existent matter is rejected before creating any errand.
    await expect(
      handleStartBrowserErrand(
        {
          title: 'Check fares',
          goal: 'Search outbound flights',
          identity_context: 'assistant',
          mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
          matter_id: 'm-does-not-exist',
        },
        mainSession,
      ),
    ).rejects.toThrow(/No matter/iu);

    // Non-main delegator cannot link an errand to a matter.
    await expect(
      handleStartBrowserErrand(
        {
          title: 'Research fares',
          goal: 'Search outbound flights',
          identity_context: 'assistant',
          mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
          matter_id: opened.id,
        },
        researchSession,
      ),
    ).rejects.toThrow(/Only main/iu);

    expect(await new ErrandControlCoordinator(getDb()).listErrands()).toHaveLength(0);

    const started = await handleStartBrowserErrand(
      {
        title: 'Check fares',
        goal: 'Search outbound flights',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
        matter_id: opened.id,
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const threadId = String(started.thread_id);

    const matter = await getMatter(opened.id);
    expect(matter?.links).toMatchObject([{ kind: 'job', reference: threadId }]);

    await closeMatter({ id: opened.id, outcome: 'Booked over the phone.' });

    const cancelledErrand = await new ErrandControlCoordinator(getDb()).getErrand(errandId);
    expect(cancelledErrand?.controller).toBe('cancelled');

    // Closed matter cannot accept a new linked browser errand.
    await expect(
      handleStartBrowserErrand(
        {
          title: 'Follow-up fare check',
          goal: 'Check seat map',
          identity_context: 'assistant',
          mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
          matter_id: opened.id,
        },
        mainSession,
      ),
    ).rejects.toThrow(/closed/iu);
  });
});
