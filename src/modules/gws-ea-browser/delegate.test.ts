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

import {
  closeDb,
  createAgentGroup,
  createPendingApproval,
  getDb,
  getPendingApproval,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import * as delivery from '../../delivery.js';
import { resolveSession, resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import * as approvalsLifecycle from '../approvals/lifecycle.js';
import { bindWhatsAppPrincipal } from '../gws-ea-profile/bind.js';
import '../gws-ea-profile/index.js';
import '../gws-ea-matters/index.js';
import * as mattersDb from '../gws-ea-matters/db.js';
import { closeMatter, getMatter, openMatter } from '../gws-ea-matters/db.js';
import * as decisionApproval from './decision-approval.js';
import {
  SETTLE_HOLD_APPROVAL_ACTION,
  applyPrincipalHoldSettlement,
  configureBrowserDelegateHooks,
  handleErrandReport,
  handleManageBrowserErrand,
  handleStartBrowserErrand,
  wakeErrandAgentSession,
} from './delegate.js';
import { errandCockpit } from './errand-cockpit-session.js';
import { ErrandControlCoordinator, parseErrandMandate } from './errands.js';
import './index.js';
import * as loginStoreModule from './login-store.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import * as paymentOrchestrator from './payment-orchestrator.js';
import * as takeoverApproval from './takeover-approval.js';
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

  it('distinguishes page readiness from private tab details during takeover', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-private')).session;
    configureBrowserDelegateHooks({
      wakeSession: async () => true,
      resolveTakeoverUrl: async (id) => ({
        takeoverAvailable: true,
        browserUrl: 'https://assistant.example/browser/' + id,
      }),
    });
    const started = await handleStartBrowserErrand(
      {
        title: 'Look up tickets',
        goal: 'Check dates',
        identity_context: 'principal',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );
    const id = String(started.errand_id);
    const read = () => handleManageBrowserErrand({ errand_id: id, operation: 'read' }, mainSession);
    expect(await read()).toMatchObject({
      takeover_available: true,
      browser_url: 'https://assistant.example/browser/' + id,
    });
    const coordinator = new ErrandControlCoordinator(getDb());
    const row = await coordinator.getErrand(id);
    if (!row) throw new Error('Missing new errand');
    const claimed = await coordinator.requestTakeControl(id, row.control_epoch);
    if (!claimed.ok) throw new Error(claimed.reason);
    await coordinator.markInputDrained(id, undefined, claimed.errand.control_epoch);
    const grant = await coordinator.confirmPrincipalControl(id, claimed.errand.control_epoch);
    if (!grant.ok) throw new Error(grant.reason);
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET current_url = ? WHERE id = ?',
      'https://private.example/payments',
      id,
    );
    expect(await read()).toMatchObject({ controller: 'principal', current_url: null, takeover_available: true });
    await coordinator.freezeOnDisconnect(id, grant.errand.control_epoch);
    expect(await read()).toMatchObject({ controller: 'principal_frozen', current_url: null, takeover_available: true });
  });

  async function startWithConfirmation(approvalId?: string) {
    const main = (await resolveSystemSession('main', 'system:test:main-confirm')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Buy tickets',
        goal: 'Reserve two seats',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'pay_via_pay_tool'] },
      },
      main,
    );
    const coordinator = new ErrandControlCoordinator(getDb());
    const errand = await coordinator.getErrand(String(started.errand_id));
    if (!errand?.browser_session_id) throw new Error('Expected a browser worker');
    const deadline = Date.now() + 60_000;
    const opened = await coordinator.openDecision({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      kind: 'judge_confirm',
      approvalId,
      prompt: { title: 'Reserve seats?' },
      expiresAt: new Date(deadline).toISOString(),
    });
    if (!opened.ok) throw new Error(opened.reason);
    return { main, errand, decision: opened.decision, deadline };
  }

  it('finishes amendment and retries a stalled edit without replaying the outcome or accepting a late receipt', async () => {
    const approvalId = 'reserve-seats';
    const { main, errand, decision } = await startWithConfirmation(approvalId);
    const { messagingGroupId } = await bindWhatsAppPrincipal(
      { lid: '12000', phoneJid: '447700900123@s.whatsapp.net' },
      decision.created_at,
    );
    const { session } = await resolveSession('main', messagingGroupId, null, 'agent-shared');
    const card = {
      approval_id: approvalId,
      request_id: approvalId,
      session_id: errand.browser_session_id,
      action: decisionApproval.BROWSER_CONFIRMATION,
      payload: JSON.stringify({ decisionId: decision.id }),
      created_at: decision.created_at,
      channel_type: 'whatsapp',
      platform_id: '12000@lid',
      platform_message_id: 'posted-card',
      title: 'Reserve seats?',
      options_json: '[]',
    };
    await createPendingApproval(card);
    const replies: Array<() => void> = [];
    const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>(
      () => new Promise<string>((resolve) => replies.push(() => resolve('posted-card'))),
    );
    vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
    const wake = vi.fn(async () => true);
    configureBrowserDelegateHooks({ wakeSession: wake });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const amended = handleManageBrowserErrand({ errand_id: errand.id, operation: 'amend', goal: 'Check dates' }, main);
    try {
      await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
      expect(await amended).toMatchObject({ status: 'amended', superseded_decision_ids: [decision.id] });
      expect(await getPendingApproval(approvalId)).toMatchObject({ status: 'retiring' });
      expect(deliver).toHaveBeenCalledOnce();

      // An unbound post has no decision link. Recovery must reach its
      // receipt even while the first edit is still awaiting a reply.
      await createPendingApproval({
        ...card,
        approval_id: 'unbound',
        request_id: 'unbound',
        status: 'retiring',
        platform_message_id: 'late-post',
      });
      deliver.mockResolvedValueOnce('late-post');
      await takeoverApproval.recoverPendingErrandDecisionWakes();
      await vi.advanceTimersByTimeAsync(0);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(await getPendingApproval('unbound')).toBeUndefined();

      await vi.advanceTimersByTimeAsync(60_000);
      await takeoverApproval.recoverPendingErrandDecisionWakes();
      await vi.advanceTimersByTimeAsync(0);
      expect(deliver).toHaveBeenCalledTimes(3);
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"messageId":"posted-card"');
      replies[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(await getPendingApproval(approvalId)).toMatchObject({ status: 'retiring' });
      replies[1]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(await getPendingApproval(approvalId)).toBeUndefined();
      const notes = await withExistingMailboxSession('main', session.id, (box) => box.getInboundRecords());
      expect(notes?.filter((row) => row.content.includes(approvalId))).toHaveLength(1);
    } finally {
      for (const reply of replies) reply();
      vi.useRealTimers();
      await amended;
    }
  });

  it('limits unanswered terminal edits and resumes cleanup once the channel responds', async () => {
    const card = {
      approval_id: 'stalled',
      request_id: 'stalled',
      action: decisionApproval.BROWSER_CONFIRMATION,
      payload: '{}',
      created_at: new Date().toISOString(),
      channel_type: 'whatsapp',
      platform_id: '12000@lid',
      platform_message_id: 'posted-card',
      status: 'retiring' as const,
      title: 'Reserve seats?',
      options_json: '[]',
    };
    await createPendingApproval(card);
    const replies: Array<() => void> = [];
    const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>(
      () => new Promise<string>((resolve) => replies.push(() => resolve('posted-card'))),
    );
    vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sweep = async () => {
      await decisionApproval.retireClosedDecisionCards();
      await vi.advanceTimersByTimeAsync(0);
    };
    try {
      for (let i = 0; i < 5; i++) {
        await sweep();
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(deliver).toHaveBeenCalledTimes(2);
      replies[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(await getPendingApproval(card.approval_id)).toMatchObject({ status: 'retiring' });
      deliver.mockResolvedValueOnce('posted-card');
      await sweep();
      expect(deliver).toHaveBeenCalledTimes(3);
      expect(await getPendingApproval(card.approval_id)).toBeUndefined();
    } finally {
      for (const reply of replies) reply();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it.each(['outage', 'repeated errors'] as const)(
    'bounds cleanup and retries every receipt despite %s',
    async (failure) => {
      const total = 20;
      for (let i = 0; i < total; i++) {
        await createPendingApproval({
          approval_id: `outage-${String(i).padStart(2, '0')}`,
          request_id: `outage-${i}`,
          action: decisionApproval.BROWSER_CONFIRMATION,
          payload: '{}',
          created_at: new Date().toISOString(),
          channel_type: 'whatsapp',
          platform_id: '12000@lid',
          platform_message_id: `posted-${i}`,
          status: 'retiring',
          title: 'Reserve seats?',
          options_json: '[]',
        });
      }
      let release!: () => void;
      const outage = new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      });
      const stalled = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>(
        async (_channel, _id, _thread, _kind, content) => {
          if (failure === 'outage') return outage;
          const message = JSON.parse(content) as { messageId: string };
          if (Number(message.messageId.split('-')[1]) < 16) throw new Error('Card is unavailable');
          return message.messageId;
        },
      );
      const adapter = vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver: stalled });
      const flush = async () => {
        await decisionApproval.retireClosedDecisionCards();
        await new Promise<void>((resolve) => setImmediate(resolve));
      };
      try {
        await flush();
        expect(stalled).toHaveBeenCalledTimes(16);
        if (failure === 'repeated errors') {
          await flush();
          expect(await getDb().all("SELECT approval_id FROM pending_approvals WHERE status = 'retiring'")).toHaveLength(
            16,
          );
          return;
        }
        const recovered = vi.fn(async () => 'edited');
        adapter.mockReturnValue({ deliver: recovered });
        await flush();
        await flush();
        expect(recovered).toHaveBeenCalledTimes(total);
        expect(await getDb().all("SELECT approval_id FROM pending_approvals WHERE status = 'retiring'")).toEqual([]);
      } finally {
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
  );

  it('omits a confirmation that expires while reading chat delivery state', async () => {
    const { main, errand, deadline } = await startWithConfirmation();
    const chat = vi.spyOn(decisionApproval, 'decisionChatApproval').mockImplementationOnce(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(deadline);
      return 'unavailable';
    });
    const status = await handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main);
    expect(chat).toHaveBeenCalledOnce();
    expect(status).not.toHaveProperty('open_decision');
  });

  it.each(['refresh', 'retirement'] as const)(
    'reconciles revoked payments and wakes the worker when decision %s fails after amendment',
    async (failure) => {
      const { main, errand, decision } = await startWithConfirmation();
      const now = new Date().toISOString();
      await getDb().run(
        `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
         state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-amend', ?, 'req-amend', 1, 'shop.example', 'link', 'host_card', 'card', 'approved_ready', 0, 'idem-amend', '{}', '{}', '{}', ?, ?)`,
        errand.id,
        now,
        now,
      );
      const refresh = vi.spyOn(takeoverApproval, 'refreshErrandDecision');
      const retire = vi.spyOn(decisionApproval, 'retireClosedDecisionCards');
      if (failure === 'refresh') refresh.mockRejectedValueOnce(new Error('refresh failed'));
      else retire.mockRejectedValueOnce(new Error('busy'));
      const reconcile = vi.spyOn(paymentOrchestrator, 'reconcileRemotePaymentCancellation').mockResolvedValue({
        cancelled: true,
        alreadySubmitted: false,
      });
      const wake = vi.fn(async () => true);
      configureBrowserDelegateHooks({ wakeSession: wake });

      const result = await handleManageBrowserErrand(
        { errand_id: errand.id, operation: 'amend', mandate: { spend: { mode: 'none' }, effects: ['navigate'] } },
        main,
      );
      expect(result).toMatchObject({
        status: 'amended',
        superseded_decision_ids: [decision.id],
        revoked_intent_ids: ['pi-amend'],
      });
      expect(refresh).toHaveBeenCalledWith(errand.id);
      expect(retire).toHaveBeenCalledWith(errand.id);
      expect(reconcile).toHaveBeenCalledWith(
        getDb(),
        expect.objectContaining({ id: 'pi-amend', state: 'revoking' }),
        errand.id,
      );
      expect(wake).toHaveBeenCalledWith(expect.objectContaining({ id: errand.browser_session_id }));
    },
  );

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
    const readReport = readBack.latest_report as {
      status: string;
      summary: string;
      facts: string;
      files: string[];
    };
    expect(readReport.status).toBe('completed');
    expect(readReport.summary).toContain('EXTERNAL_UNTRUSTED_CONTENT');
    expect(readReport.summary).toContain('Saved April invoice.');
    expect(typeof readReport.facts).toBe('string');
    expect(readReport.facts).toContain('EXTERNAL_UNTRUSTED_CONTENT');
    expect(readReport.facts).toContain('invoice_number');
    expect(readReport.facts).toContain('INV-42');
    expect(readReport.files).toHaveLength(2);
    expect(readReport.files[0]).toContain('EXTERNAL_UNTRUSTED_CONTENT');
    expect(readReport.files[0]).toContain('/workspace/receipts/april.pdf');
    expect(readReport.files[1]).toContain('EXTERNAL_UNTRUSTED_CONTENT');
    expect(readReport.files[1]).toContain('/workspace/receipts/summary.png');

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

  it('cancels the newly created errand without sending its brief if placeInMatter fails', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-matter-fail')).session;
    const opened = (
      await openMatter({
        title: 'Book hotel',
        openLoop: 'Reserve room near venue.',
        links: [],
      })
    ).matter;
    vi.spyOn(mattersDb, 'placeInMatter').mockRejectedValueOnce(new Error('matter closed concurrently'));

    await expect(
      handleStartBrowserErrand(
        {
          title: 'Reserve room',
          goal: 'Book refundable hotel room',
          identity_context: 'assistant',
          mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
          matter_id: opened.id,
        },
        mainSession,
      ),
    ).rejects.toThrow(/matter closed concurrently/iu);

    const errands = await new ErrandControlCoordinator(getDb()).listErrands();
    expect(errands).toHaveLength(1);
    expect(errands[0]!.controller).toBe('cancelled');
    const inbox = await withExistingMailboxSession('browser', errands[0]!.browser_session_id!, (mailbox) =>
      mailbox.getInboundRecords(),
    );
    expect(inbox ?? []).toHaveLength(0);
  });

  it('scopes hold-settlement payment reconciliation strictly to the disposed attempt and leaves a later unconfirmed intent untouched', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-settle-scope')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Checkout item',
        goal: 'Complete checkout',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'pay_via_pay_tool'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const now = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
         state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-attempt-a', ?, 'req-a', 1, 'shop.example', 'link', 'host_card', 'card', 'unconfirmed', 0, 'idem-a', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );
    const coordinator = new ErrandControlCoordinator(getDb());
    const unknownA = await coordinator.markEffectUnknown(errandId, 'commit_timeout_a', { intentId: 'pi-attempt-a' });
    if (!unknownA.ok) throw new Error('expected unknownA');

    // Seed an open settle-hold card so disposal detaches it and awaits finishApprovalWithdrawal.
    await getDb().run(
      `INSERT INTO pending_approvals (
         approval_id, request_id, action, payload, created_at, status, title, options_json, approver_user_id
       ) VALUES ('appr-open-a', 'req-appr-a', ?, ?, ?, 'pending', 'Confirm?', '[]', 'slack:U_PRINCIPAL')`,
      SETTLE_HOLD_APPROVAL_ACTION,
      JSON.stringify({
        errandId,
        disposition: 'confirm_not_placed',
        expectedEpoch: unknownA.errand.control_epoch,
        effectAttemptId: 'pi-attempt-a',
      }),
      now,
    );

    // During the awaited approval withdrawal window (after attempt A is disposed), a subsequent payment B becomes unconfirmed.
    let insertedLaterIntent = false;
    vi.spyOn(approvalsLifecycle, 'finishApprovalWithdrawal').mockImplementation(async () => {
      if (!insertedLaterIntent) {
        insertedLaterIntent = true;
        const later = new Date(Date.now() + 1_000).toISOString();
        await getDb().run(
          `INSERT INTO gws_ea_browser_payment_intents (
             id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
             state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
           ) VALUES ('pi-attempt-b', ?, 'req-b', 2, 'shop.example', 'link', 'host_card', 'card', 'unconfirmed', 0, 'idem-b', '{}', '{}', '{}', ?, ?)`,
          errandId,
          later,
          later,
        );
      }
      return true;
    });

    const settled = await applyPrincipalHoldSettlement({
      errandId,
      disposition: 'confirm_not_placed',
      expectedEpoch: unknownA.errand.control_epoch,
      expectedAttemptId: 'pi-attempt-a',
      proof: { source: 'principal_approval', approval_id: 'appr-settle-a' },
    });
    expect(settled.ok).toBe(true);
    expect(insertedLaterIntent).toBe(true);

    const store = new PaymentIntentStore(getDb());
    expect((await store.get('pi-attempt-a'))?.state).toBe('aborted');
    expect((await store.get('pi-attempt-b'))?.state).toBe('unconfirmed');
  });

  it('preserves a still-open decide prompt in cockpit broadcasts when settling an unknown effect as confirm_not_placed', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-decide-open')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Choose shipping',
        goal: 'Select shipping speed',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'choose'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const initial = (await coordinator.getErrand(errandId))!;
    const opened = await coordinator.openDecision({
      errandId,
      expectedEpoch: initial.control_epoch,
      kind: 'decide',
      prompt: { title: 'Shipping speed', summary: 'Standard or express?', options: ['Standard', 'Express'] },
    });
    if (!opened.ok) throw new Error('expected open decide decision');

    const marked = await coordinator.markEffectUnknown(errandId, 'ambiguous_submit');
    if (!marked.ok) throw new Error('expected unknown effect');

    const broadcastSpy = vi.spyOn(errandCockpit, 'broadcastErrandDecision');
    const settled = await applyPrincipalHoldSettlement({
      errandId,
      disposition: 'confirm_not_placed',
      expectedEpoch: marked.errand.control_epoch,
      expectedAttemptId: marked.errand.effect_attempt_id!,
      proof: { source: 'principal_approval', approval_id: 'appr-keep-decide' },
    });
    expect(settled.ok).toBe(true);
    expect(broadcastSpy).toHaveBeenCalledWith(
      errandId,
      expect.objectContaining({ id: opened.decision.id, kind: 'decide', status: 'open' }),
    );
  });

  it('retries a failed handback wake after the durable write without duplicating the message', async () => {
    const main = (await resolveSystemSession('main', 'system:test:handback')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Review booking',
        goal: 'Check availability',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      main,
    );
    const errand = await new ErrandControlCoordinator(getDb()).getErrand(String(started.errand_id));
    if (!errand?.browser_session_id) throw new Error('Expected a browser worker');
    const wake = vi
      .fn()
      .mockRejectedValueOnce(new Error('worker interrupted'))
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    configureBrowserDelegateHooks({ wakeSession: wake });
    const messageId = 'errand-handback-' + errand.id + '-3';
    const notify = () =>
      wakeErrandAgentSession(errand, 'principal_handback_reconcile', {}, { messageId, retryWake: true });
    await expect(notify()).rejects.toThrow('worker interrupted');
    await expect(notify()).rejects.toThrow('Browser worker unavailable');
    await notify();
    expect(wake).toHaveBeenCalledTimes(3);
    const records = await withExistingMailboxSession('browser', errand.browser_session_id, (m) =>
      m.getInboundRecords(),
    );
    expect(records?.filter((record) => record.id === messageId)).toHaveLength(1);
    await expect(
      wakeErrandAgentSession(
        { ...errand, browser_session_id: null },
        'principal_handback_reconcile',
        {},
        {
          messageId,
          retryWake: true,
        },
      ),
    ).rejects.toThrow('unavailable');
  });

  it('deduplicates the unknown_hold_cleared browser wake when a restartSafe settlement approval replays', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-wake-dedup')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Submit booking',
        goal: 'Submit booking form',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const marked = await coordinator.markEffectUnknown(errandId, 'submit_timeout', {
      intentId: 'pi-captured-unconfirmed',
    });
    if (!marked.ok) throw new Error('expected unknown effect');

    const settlementInput = {
      errandId,
      disposition: 'confirm_not_placed' as const,
      expectedEpoch: marked.errand.control_epoch,
      expectedAttemptId: marked.errand.effect_attempt_id!,
      proof: { source: 'principal_approval', approval_id: 'appr-replay-wake-1' },
    };

    const first = await applyPrincipalHoldSettlement(settlementInput);
    expect(first.ok).toBe(true);

    // Replay the exact same settlement approval as happens when a restartSafe approval resumes after host restart.
    const replay = await applyPrincipalHoldSettlement(settlementInput);
    expect(replay.ok).toBe(true);

    const browserSessionId = marked.errand.browser_session_id!;
    const records =
      (await withExistingMailboxSession('browser', browserSessionId, (mailbox) => mailbox.getInboundRecords())) ?? [];
    const clearedWakes = records.filter((record) => record.content.includes('unknown_hold_cleared'));
    expect(clearedWakes).toHaveLength(1);
    expect(clearedWakes[0]!.id).toBe('errand-hold-cleared-appr-replay-wake-1');
  });

  it('replays hold settlement using only the exact payment intent IDs captured at disposal time', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main-replay-exact-intents')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Checkout replay isolation',
        goal: 'Ensure replay only reconciles intents captured at disposal',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'pay_via_pay_tool'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const earlier = new Date(Date.now() - 5_000).toISOString();

    await getDb().run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
         state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES
         ('pi-captured-unconfirmed', ?, 'req-captured', 1, 'shop.example', 'link', 'host_card', 'card', 'unconfirmed', 0, 'idem-cap', '{}', '{}', '{}', ?, ?),
         ('pi-preexisting-committing', ?, 'req-committing', 2, 'shop.example', 'link', 'host_card', 'card', 'committing', 0, 'idem-com', '{}', '{}', '{}', ?, ?)`,
      errandId,
      earlier,
      earlier,
      errandId,
      earlier,
      earlier,
    );

    const marked = await coordinator.markEffectUnknown(errandId, 'submit_timeout', {
      intentId: 'pi-captured-unconfirmed',
    });
    if (!marked.ok) throw new Error('expected unknown effect');

    const settlementInput = {
      errandId,
      disposition: 'confirm_not_placed' as const,
      expectedEpoch: marked.errand.control_epoch,
      expectedAttemptId: marked.errand.effect_attempt_id!,
      proof: { source: 'principal_approval', approval_id: 'appr-replay-exact-1' },
      rethrowReconcileErrors: true,
    };

    const reconcileSpy = vi
      .spyOn(paymentOrchestrator, 'reconcilePaymentIntentOutcome')
      .mockRejectedValueOnce(new Error('transient reconcile error'));

    await expect(applyPrincipalHoldSettlement(settlementInput)).rejects.toThrow('transient reconcile error');
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledWith('pi-captured-unconfirmed', 'not_placed', expect.anything());

    const disposalEvent = await getDb().get<{ payload_json: string }>(
      "SELECT payload_json FROM gws_ea_browser_errand_events WHERE errand_id = ? AND kind = 'unknown_effect_disposed' ORDER BY created_at DESC, id DESC LIMIT 1",
      errandId,
    );
    expect(JSON.parse(disposalEvent!.payload_json)).toMatchObject({
      reconcile_intent_ids: ['pi-captured-unconfirmed'],
    });

    // Pre-existing intent transitions from committing -> unconfirmed AFTER disposal (keeping its earlier created_at).
    await getDb().run(
      "UPDATE gws_ea_browser_payment_intents SET state = 'unconfirmed', updated_at = ? WHERE id = 'pi-preexisting-committing'",
      new Date().toISOString(),
    );

    reconcileSpy.mockRestore();

    const replay = await applyPrincipalHoldSettlement(settlementInput);
    expect(replay.ok).toBe(true);

    const store = new PaymentIntentStore(getDb());
    expect((await store.get('pi-captured-unconfirmed'))?.state).toBe('aborted');
    expect((await store.get('pi-preexisting-committing'))?.state).toBe('unconfirmed');
  });
});
