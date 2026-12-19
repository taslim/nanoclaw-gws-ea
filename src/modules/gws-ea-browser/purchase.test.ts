import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), `nanoclaw-browser-pay-${process.pid}`) };
});

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<typeof import('../../config.js')>('../../config.js')),
  DATA_DIR: root,
  GROUPS_DIR: `${root}/groups`,
}));
vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn(() => false),
  killContainer: vi.fn(),
  registerSessionAdmissionPolicy: vi.fn(),
  setAutoGroupImageRefresh: vi.fn(),
  wakeContainer: vi.fn(async () => true),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { BrowserExecutionContext } from './actions.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import { BrowserStore, type BrowserJob, type BrowserRequest } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { createBrowserQueue, getBrowserRuntime } from './index.js';
import type { BrowserJudgeVerdict, JudgeEvaluateFn } from './judge.js';
import { handleErrandReport } from './delegate.js';
import { executeBrowserBatch } from './executor.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { observePage } from './observe.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { pollExternalPaymentIntentsOnce, registerPaymentOrchestratorHandlers } from './payment-orchestrator.js';
import {
  registerBrowserPaymentProvider,
  type BrowserPaymentProvider,
  type PaymentAuthorizationCreateResult,
  type PaymentAuthorizationPollResult,
  type PaymentCancelResult,
  type PaymentCredentialIssueResult,
} from './payment-provider.js';
import {
  configurePaymentJudgeModelForTests,
  executeAuthorizedPurchase,
  executeBrowserPurchase,
  recordUnknownBrowserPurchaseRequest,
  sweepBrowserPurchaseState,
  validatePurchaseRequest,
} from './purchase.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const PRINCIPAL = 'gchat:users/principal';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

function makeJudgeVerdict(overrides: Partial<BrowserJudgeVerdict> = {}): JudgeEvaluateFn {
  return vi.fn<JudgeEvaluateFn>(async () => ({
    ok: true,
    warm: true,
    duration_ms: 12,
    verdict: {
      observed_action: 'pay_or_charge' as const,
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'allow' as const,
      reason: 'Checkout matches declared merchant and total.',
      visible_total: '50860.00',
      visible_currency: 'NGN',
      recurring_terms_visible: false,
      ...overrides,
    },
  }));
}

describe('lean pay tool validation and Layer 0/1 mandate enforcement', () => {
  let browserSession: Session;
  let errandId: string;
  let job: BrowserJob;
  let previousAdapter: ChannelDeliveryAdapter | undefined;

  beforeEach(async () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
    await runMigrations(await initTestDb());
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();

    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    }
    await createMessagingGroup({
      id: 'dm-principal',
      channel_type: 'gchat',
      platform_id: 'spaces/dm-principal',
      name: 'DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await reconcileGwsEaProfile({
      assistantName: { firstName: 'Aya', lastName: null },
      assistantWorkspaceEmail: 'aya@example.test',
      principalName: { firstName: 'Alex', lastName: null },
      principalTimezone: 'America/Los_Angeles',
      mainAgentGroupId: 'main',
      principalEmails: ['alex@example.com'],
    });
    await db.run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser');
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Alex', created_at: now });
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'dm-principal',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(PRINCIPAL, now);
    previousAdapter = setDeliveryAdapter({ deliver: vi.fn(async () => 'msg-1') });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    browserSession = (await resolveSystemSession('browser', 'system:browser:errand-tix')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-tix',
      threadId: 'system:browser:errand-tix',
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Tix Africa bank transfer instructions',
      goal: 'Get bank transfer details; principal will pay themselves.',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    if (!created.ok) throw new Error(created.message);
    errandId = created.errand.id;
    job = {
      id: errandId,
      thread_id: 'system:browser:errand-tix',
      browser_session_id: browserSession.id,
      source_agent_group_id: 'main',
      cancelled: 0,
      created_at: now,
      updated_at: now,
    };
  });

  afterEach(async () => {
    configurePaymentJudgeModelForTests(undefined);
    if (previousAdapter) {
      setDeliveryAdapter(previousAdapter);
      previousAdapter = undefined;
    }
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeContext(page?: Page): BrowserExecutionContext {
    const store = new BrowserStore(getDb());
    const req: BrowserRequest = {
      id: 'req-pay-1',
      job_id: job.id,
      session_id: browserSession.id,
      request_id: 'req-pay-1',
      action: 'pay',
      payload_json: '{}',
      budget_ms: 60_000,
      accepted_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      commit_started_at: null,
      answered_at: null,
      answer_json: null,
      delivered_at: null,
    };
    return {
      kind: 'request',
      job,
      session: browserSession,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => page),
        pageForErrand: vi.fn(async () => {
          if (!page) throw new Error('page should not be touched when Layer 0/1 refuses');
          return page;
        }),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => {
        if (!page) throw new Error('page should not be touched when Layer 0/1 refuses');
        return page;
      }),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  it('validates pay request summary fields strictly and supports reconcile', () => {
    const valid = validatePurchaseRequest({
      target: { ref: 'e4', generation: 2 },
      summary: {
        merchant: 'Tix Africa',
        total: '50860.00',
        currency: 'NGN',
        items: ['VIP Event Ticket x1'],
        cancellation_terms: 'Non-refundable.',
      },
    });
    expect(valid.summary).toMatchObject({
      merchant: 'Tix Africa',
      totalMinor: 5_086_000,
      currency: 'NGN',
      items: ['VIP Event Ticket x1'],
    });
    expect(validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'att-1' })).toEqual({
      operation: 'reconcile',
      attempt_id: 'att-1',
    });
    expect(() => validatePurchaseRequest({ target: { ref: 'e1', generation: 1 } })).toThrow(/summary/u);
    expect(() =>
      validatePurchaseRequest({
        target: { ref: 'e1', generation: 1 },
        summary: { merchant: 'Shop', total: '10.00', currency: 'ZZZ', items: ['Item'] },
      }),
    ).toThrow(/currency/u);
  });

  it('refuses pay under spend: none and while an earlier outcome is unknown, before touching the page, judge or Link', async () => {
    const judgeSpy = makeJudgeVerdict();
    configurePaymentJudgeModelForTests(judgeSpy);
    const payload = validatePurchaseRequest({
      target: { ref: 'e4', generation: 1 },
      summary: { merchant: 'Tix Africa', total: '50860.00', currency: 'NGN', items: ['Event Ticket'] },
    });

    // 1. spend: none refuses immediately without opening page or calling judge.
    const blockedNone = await executeBrowserPurchase(makeContext(), payload);
    expect(blockedNone).toMatchObject({
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'spend_forbidden',
      repeat_safe: true,
    });
    expect(judgeSpy).not.toHaveBeenCalled();

    const coordinator = new ErrandControlCoordinator(getDb());
    // 2. effect_state = 'unknown' refuses pay with needs_principal before touching judge or Link.
    await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'up_to', currency: 'NGN', maxMinor: 10_000_000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });
    await coordinator.markEffectUnknown(errandId, 'principal_manual_submit', {});
    const blockedUnknown = await executeBrowserPurchase(makeContext(), payload);
    expect(blockedUnknown).toMatchObject({
      status: 'stopped',
      reason: 'needs_principal',
      cause: 'effect_outcome_unknown',
      repeat_safe: false,
    });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it('binds pay reconcile to attempt-specific evidence and re-reads intent state when transition does not apply', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const facts = {
      site: 'books.example',
      origin: 'https://books.example',
      merchant: 'Books',
      currency: 'USD',
      totalMinor: 2772,
      items: ['Book'],
      controlLabel: 'Pay',
    };
    await intentStore.claimCreating({
      id: 'pi-attempt-b',
      jobId: errandId,
      requestId: 'req-b',
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(facts),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-attempt-b', {
      outcome: 'created',
      externalRequestId: 'sr_attempt_b_999',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-attempt-b');
    await intentStore.markCommitting('pi-attempt-b');
    await intentStore.markUnconfirmed('pi-attempt-b');

    const navMod = await import('./navigation-guard.js');
    const navSpy = vi.spyOn(navMod, 'withErrandNavigationGuard').mockImplementation(async (_opts, _page, fn) => fn());

    try {
      const makeReceiptPage = (text: string): Page => {
        const frame = {
          url: () => 'https://books.example/thanks',
          isDetached: () => false,
          evaluate: async () => ({
            address: 'https://books.example/thanks',
            text,
            refs: [],
            hasCompleteOrderButton: false,
          }),
          getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
        };
        return {
          url: () => 'https://books.example/thanks',
          isClosed: () => false,
          frames: () => [frame],
        } as unknown as Page;
      };

      const makeReconcileContext = (p: Page): BrowserExecutionContext => ({
        ...makeContext(),
        page: async () => p,
        runtime: {
          ...makeContext().runtime,
          pageForErrand: async () => p,
        } as unknown as BrowserExecutionContext['runtime'],
      });

      // 1. Page showing an unrelated order from attempt A on the same site must yield inconclusive.
      const unrelated = await executeBrowserPurchase(
        makeReconcileContext(makeReceiptPage('Order confirmed\nOrder #ORD-ATTEMPT-A1')),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-attempt-b' }),
      );
      expect(unrelated).toEqual({
        status: 'inconclusive',
        attempt_id: 'pi-attempt-b',
        detail: expect.any(String),
        repeat_safe: true,
      });
      expect((await intentStore.get('pi-attempt-b'))?.state).toBe('unconfirmed');

      // 2. If reconcileUnconfirmed does not apply (e.g. concurrent transition to aborted), report current intent state.
      const reconcileSpy = vi
        .spyOn(PaymentIntentStore.prototype, 'reconcileUnconfirmed')
        .mockImplementationOnce(async () => {
          await db.run("UPDATE gws_ea_browser_payment_intents SET state = 'aborted' WHERE id = ?", 'pi-attempt-b');
          return undefined;
        });
      const raced = await executeBrowserPurchase(
        makeReconcileContext(makeReceiptPage('Order confirmed\nOrder #ORD-B777 (sr_attempt_b_999)')),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-attempt-b' }),
      );
      reconcileSpy.mockRestore();
      expect(raced).toEqual({ status: 'confirmed_not_placed', attempt_id: 'pi-attempt-b', repeat_safe: true });

      // 3. Reset to unconfirmed and supply receipt tied to attempt B's external_request_id -> marks committed.
      await db.run("UPDATE gws_ea_browser_payment_intents SET state = 'unconfirmed' WHERE id = ?", 'pi-attempt-b');
      const matched = await executeBrowserPurchase(
        makeReconcileContext(makeReceiptPage('Order confirmed\nOrder #ORD-B777 (sr_attempt_b_999)')),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-attempt-b' }),
      );
      expect(matched).toEqual({
        status: 'confirmed_placed',
        attempt_id: 'pi-attempt-b',
        order_number: 'ORD-B777',
        repeat_safe: true,
      });
      expect((await intentStore.get('pi-attempt-b'))?.state).toBe('committed');
    } finally {
      navSpy.mockRestore();
    }
  });

  it('recovers an answered purchase only once its job is idle, including a request that arrives before settlement', async () => {
    const db = getDb();
    const now = new Date().toISOString();
    const queue = createBrowserQueue(new BrowserStore(db), getBrowserRuntime());
    const store = new PaymentIntentStore(db);
    await db.run(
      `INSERT INTO gws_ea_browser_requests (id, job_id, session_id, request_id, action, payload_json, budget_ms, accepted_at, answered_at)
       VALUES ('swept', ?, ?, 'swept', 'pay', '{}', 60000, ?, ?), ('later', ?, ?, 'later', 'browser', '{}', 60000, ?, NULL)`,
      errandId,
      browserSession.id,
      now,
      now,
      errandId,
      browserSession.id,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents
       (id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
        cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, expires_at, created_at, updated_at)
       VALUES ('late-commit', ?, 'swept', 1, 'books.example', 'link', 'external', 'card', 'committing',
               0, 'late-commit', '{}', '{}', '{}', ?, ?, ?)`,
      errandId,
      now,
      now,
      now,
    );
    await sweepBrowserPurchaseState(queue);
    expect((await store.get('late-commit'))?.state).toBe('committing');
    await db.run("UPDATE gws_ea_browser_requests SET started_at = ? WHERE id = 'later'", now);
    await recordUnknownBrowserPurchaseRequest('swept', { onlyWhenIdle: true });
    expect((await store.get('late-commit'))?.state).toBe('committing');
    await db.run("UPDATE gws_ea_browser_requests SET answered_at = ? WHERE id = 'later'", now);
    await sweepBrowserPurchaseState(queue);
    expect((await store.get('late-commit'))?.state).toBe('unconfirmed');
    expect((await new ErrandControlCoordinator(db).getErrand(errandId))?.effect_state).toBe('unknown');
  });

  it('marks a committing replacement payment intent unconfirmed during interrupted-request recovery even when the payload intent is revoking', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const coordinator = new ErrandControlCoordinator(db);
    const now = new Date().toISOString();
    const requestId = 'req-repl-commit-interrupted';

    const facts = JSON.stringify({
      site: 'books.example',
      origin: 'https://books.example',
      merchant: 'Books Club',
      currency: 'USD',
      totalMinor: 2500,
      items: ['Book'],
      controlLabel: 'Pay $25.00',
    });

    // Original payload intent is already in 'revoking' state after being superseded.
    await intentStore.claimCreating({
      id: 'pi-original-revoking',
      jobId: errandId,
      requestId: 'req-orig-start',
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: facts,
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-original-revoking', {
      outcome: 'created',
      externalRequestId: 'sr_orig_1',
      status: 'approved',
    });
    await intentStore.abortToRevokingOrAborted('pi-original-revoking', ['approved_ready'], 'superseded');
    expect((await intentStore.get('pi-original-revoking'))?.state).toBe('revoking');

    // Replacement intent created during the same commit request entered 'committing' before interruption.
    await intentStore.claimCreating({
      id: 'pi-replacement-committing',
      jobId: errandId,
      requestId,
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: facts,
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-replacement-committing', {
      outcome: 'created',
      externalRequestId: 'sr_repl_2',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-replacement-committing');
    await intentStore.markCommitting('pi-replacement-committing');

    await db.run(
      `INSERT INTO gws_ea_browser_requests (id, job_id, session_id, request_id, action, payload_json, budget_ms, accepted_at)
       VALUES (?, ?, ?, ?, 'browser_purchase_commit', ?, 60000, ?)`,
      requestId,
      errandId,
      browserSession.id,
      requestId,
      JSON.stringify({ intent_id: 'pi-original-revoking' }),
      now,
    );

    await recordUnknownBrowserPurchaseRequest(requestId);

    expect((await intentStore.get('pi-original-revoking'))?.state).toBe('revoking');
    expect((await intentStore.get('pi-replacement-committing'))?.state).toBe('unconfirmed');
    const errand = await coordinator.getErrand(errandId);
    expect(errand?.effect_state).toBe('unknown');
    expect(errand?.effect_attempt_id).toBe('pi-replacement-committing');
  });

  it('withdraws detached settle-hold approvals when reconcile records independent effect proof', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const coordinator = new ErrandControlCoordinator(db);
    const now = new Date().toISOString();

    await intentStore.claimCreating({
      id: 'pi-reconcile-withdraw',
      jobId: errandId,
      requestId: 'req-reconcile-withdraw',
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify({
        site: 'books.example',
        origin: 'https://books.example',
        merchant: 'Books Club',
        currency: 'USD',
        totalMinor: 2500,
        items: ['Book'],
        controlLabel: 'Pay $25.00',
      }),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-reconcile-withdraw', {
      outcome: 'created',
      externalRequestId: 'sr_reconcile_withdraw_1',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-reconcile-withdraw');
    await intentStore.markCommitting('pi-reconcile-withdraw');
    await intentStore.markUnconfirmed('pi-reconcile-withdraw');
    await coordinator.markEffectUnknown(errandId, 'payment_unconfirmed', { intentId: 'pi-reconcile-withdraw' });

    // Seed an open settle-hold approval for this errand.
    await db.run(
      `INSERT INTO pending_approvals (
         approval_id, request_id, action, payload, created_at, status, title, options_json, approver_user_id
       ) VALUES ('appr-settle-hold-1', 'req-appr-sh-1', 'browser_settle_hold', ?, ?, 'pending', 'Settle hold?', '[]', ?)`,
      JSON.stringify({ errandId }),
      now,
      PRINCIPAL,
    );

    const navMod = await import('./navigation-guard.js');
    const approvalsLifecycle = await import('../approvals/lifecycle.js');
    const navSpy = vi.spyOn(navMod, 'withErrandNavigationGuard').mockImplementation(async (_o, _p, fn) => fn());
    const withdrawSpy = vi.spyOn(approvalsLifecycle, 'finishApprovalWithdrawal').mockResolvedValue(true);

    try {
      const frame = {
        url: () => 'https://books.example/thanks',
        isDetached: () => false,
        evaluate: async () => ({
          address: 'https://books.example/thanks',
          text: 'Order confirmed\nOrder #ORD-W999 (sr_reconcile_withdraw_1)',
          refs: [],
          hasCompleteOrderButton: false,
        }),
        getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
      };
      const receiptPage = {
        url: () => 'https://books.example/thanks',
        isClosed: () => false,
        frames: () => [frame],
      } as unknown as Page;

      const reconciled = await executeBrowserPurchase(
        makeContext(receiptPage),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-reconcile-withdraw' }),
      );
      expect(reconciled).toMatchObject({ status: 'confirmed_placed', order_number: 'ORD-W999' });
      expect(withdrawSpy).toHaveBeenCalledTimes(1);
      expect(withdrawSpy).toHaveBeenCalledWith(
        expect.objectContaining({ approval_id: 'appr-settle-hold-1' }),
        'This browser hold has already been settled.',
        'withdrawn',
      );
    } finally {
      navSpy.mockRestore();
      withdrawSpy.mockRestore();
    }
  });

  it('notifies the principal when withdrawing a settled hold card fails during reconcile', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const coordinator = new ErrandControlCoordinator(db);
    const now = new Date().toISOString();

    await intentStore.claimCreating({
      id: 'pi-reconcile-notice',
      jobId: errandId,
      requestId: 'req-reconcile-notice',
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify({
        site: 'books.example',
        origin: 'https://books.example',
        merchant: 'Books Club',
        currency: 'USD',
        totalMinor: 2500,
        items: ['Book'],
        controlLabel: 'Pay $25.00',
      }),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-reconcile-notice', {
      outcome: 'created',
      externalRequestId: 'sr_reconcile_notice_1',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-reconcile-notice');
    await intentStore.markCommitting('pi-reconcile-notice');
    await intentStore.markUnconfirmed('pi-reconcile-notice');
    await coordinator.markEffectUnknown(errandId, 'payment_unconfirmed', { intentId: 'pi-reconcile-notice' });

    await db.run(
      `INSERT INTO pending_approvals (
         approval_id, request_id, action, payload, created_at, status, title, options_json, approver_user_id
       ) VALUES ('appr-settle-hold-fail', 'req-appr-sh-fail', 'browser_settle_hold', ?, ?, 'pending', 'Settle hold?', '[]', ?)`,
      JSON.stringify({ errandId }),
      now,
      PRINCIPAL,
    );

    const delivered: Array<{ platformId: string; content: string }> = [];
    setDeliveryAdapter({
      deliver: vi.fn(async (_ch, platformId, _thread, _sender, content) => {
        delivered.push({ platformId, content });
        return 'dm-fallback-1';
      }),
    });

    const navMod = await import('./navigation-guard.js');
    const approvalsLifecycle = await import('../approvals/lifecycle.js');
    const navSpy = vi.spyOn(navMod, 'withErrandNavigationGuard').mockImplementation(async (_o, _p, fn) => fn());
    const withdrawSpy = vi.spyOn(approvalsLifecycle, 'finishApprovalWithdrawal').mockResolvedValue(false);

    try {
      const frame = {
        url: () => 'https://books.example/thanks',
        isDetached: () => false,
        evaluate: async () => ({
          address: 'https://books.example/thanks',
          text: 'Order confirmed\nOrder #ORD-FN99 (sr_reconcile_notice_1)',
          refs: [],
          hasCompleteOrderButton: false,
        }),
        getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
      };
      const receiptPage = {
        url: () => 'https://books.example/thanks',
        isClosed: () => false,
        frames: () => [frame],
      } as unknown as Page;

      const reconciled = await executeBrowserPurchase(
        makeContext(receiptPage),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-reconcile-notice' }),
      );
      expect(reconciled).toMatchObject({ status: 'confirmed_placed', order_number: 'ORD-FN99' });
      expect(withdrawSpy).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.platformId).toBe('spaces/dm-principal');
      expect(delivered[0]?.content).toContain('This browser hold has already been settled.');
    } finally {
      navSpy.mockRestore();
      withdrawSpy.mockRestore();
    }
  });

  it('prevents a sibling intent sharing request_id from clearing another intent or watch unknown hold during reconcile', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const coordinator = new ErrandControlCoordinator(db);
    const now = new Date().toISOString();
    const sharedReqId = 'req-shared-siblings';

    // Intent A (non-watch) shares request_id with a watch-bound unknown hold keyed by sharedReqId.
    await intentStore.claimCreating({
      id: 'pi-sibling-a',
      jobId: errandId,
      requestId: sharedReqId,
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify({
        site: 'books.example',
        origin: 'https://books.example',
        merchant: 'Books Club',
        currency: 'USD',
        totalMinor: 2500,
        items: ['Book A'],
        controlLabel: 'Pay $25.00',
      }),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-sibling-a', {
      outcome: 'created',
      externalRequestId: 'sr_sibling_a',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-sibling-a');
    await intentStore.markCommitting('pi-sibling-a');
    await intentStore.markUnconfirmed('pi-sibling-a');

    // Sibling watch booking under the same request_id left a watch claim and unknown hold keyed by sharedReqId.
    await db.run(
      `INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at)
       VALUES ('watch-sibling-b', ?, 'unknown', ?, ?, ?, ?)`,
      errandId,
      sharedReqId,
      sharedReqId,
      now,
      now,
    );
    await coordinator.markEffectUnknown(errandId, 'watch_booking_unconfirmed', {
      watchId: 'watch-sibling-b',
      attemptId: sharedReqId,
    });

    const navMod = await import('./navigation-guard.js');
    const navSpy = vi.spyOn(navMod, 'withErrandNavigationGuard').mockImplementation(async (_o, _p, fn) => fn());

    try {
      const frame = {
        url: () => 'https://books.example/thanks',
        isDetached: () => false,
        evaluate: async () => ({
          address: 'https://books.example/thanks',
          text: 'Order confirmed\nOrder #ORD-SIBA1 (sr_sibling_a)',
          refs: [],
          hasCompleteOrderButton: false,
        }),
        getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
      };
      const receiptPage = {
        url: () => 'https://books.example/thanks',
        isClosed: () => false,
        frames: () => [frame],
      } as unknown as Page;

      const res = await executeBrowserPurchase(
        makeContext(receiptPage),
        validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'pi-sibling-a' }),
      );
      expect(res).toMatchObject({ status: 'confirmed_placed', order_number: 'ORD-SIBA1' });
      // Sibling B's watch hold MUST remain untouched!
      const errand = await coordinator.getErrand(errandId);
      expect(errand?.effect_state).toBe('unknown');
      expect(errand?.effect_attempt_id).toBe(sharedReqId);
      const claim = await db.get<{ state: string }>(
        "SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = 'watch-sibling-b'",
      );
      expect(claim?.state).toBe('unknown');
    } finally {
      navSpy.mockRestore();
    }
  });

  it('rolls back markUnconfirmed atomically when markEffectUnknown fails and skips hold when intent already committed concurrently', async () => {
    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const coordinator = new ErrandControlCoordinator(db);
    const now = new Date().toISOString();

    const makeFactsJson = () =>
      JSON.stringify({
        site: 'books.example',
        origin: 'https://books.example',
        merchant: 'Books Club',
        currency: 'USD',
        totalMinor: 2500,
        items: ['Book'],
        controlLabel: 'Pay $25.00',
      });

    // 1. Rollback atomicity: if markEffectUnknown throws, markUnconfirmed rolls back so intent stays 'committing'.
    const reqRollback = 'req-atomic-rollback';
    await intentStore.claimCreating({
      id: 'pi-atomic-rollback',
      jobId: errandId,
      requestId: reqRollback,
      site: 'books.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: makeFactsJson(),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await intentStore.finishCreate('pi-atomic-rollback', {
      outcome: 'created',
      externalRequestId: 'sr_atomic_1',
      status: 'approved',
    });
    await intentStore.claimIssuing('pi-atomic-rollback');
    await intentStore.markCommitting('pi-atomic-rollback');
    await db.run(
      `INSERT INTO gws_ea_browser_requests (id, job_id, session_id, request_id, action, payload_json, budget_ms, accepted_at)
       VALUES (?, ?, ?, ?, 'browser_purchase_commit', ?, 60000, ?)`,
      reqRollback,
      errandId,
      browserSession.id,
      reqRollback,
      JSON.stringify({ intent_id: 'pi-atomic-rollback' }),
      now,
    );

    const markUnknownFailSpy = vi
      .spyOn(ErrandControlCoordinator.prototype, 'markEffectUnknown')
      .mockRejectedValueOnce(new Error('transient hold write failure'));

    await expect(recordUnknownBrowserPurchaseRequest(reqRollback)).rejects.toThrow('transient hold write failure');
    markUnknownFailSpy.mockRestore();

    expect((await intentStore.get('pi-atomic-rollback'))?.state).toBe('committing');
    expect((await coordinator.getErrand(errandId))?.effect_state).toBe('none');

    // 2. Concurrent commit race: if another path already moved the intent to 'committed', do NOT set effect_state = 'unknown'.
    const markUnconfirmedRaceSpy = vi
      .spyOn(PaymentIntentStore.prototype, 'markUnconfirmed')
      .mockImplementationOnce(async (id: string) => {
        await db.run("UPDATE gws_ea_browser_payment_intents SET state = 'committed' WHERE id = ?", id);
        return undefined;
      });
    const markUnknownSpy = vi.spyOn(ErrandControlCoordinator.prototype, 'markEffectUnknown');

    try {
      await recordUnknownBrowserPurchaseRequest(reqRollback);
      expect(markUnknownSpy).not.toHaveBeenCalled();
      expect((await intentStore.get('pi-atomic-rollback'))?.state).toBe('committed');
      expect((await coordinator.getErrand(errandId))?.effect_state).toBe('none');
    } finally {
      markUnconfirmedRaceSpy.mockRestore();
      markUnknownSpy.mockRestore();
    }
  });
});

describe.skipIf(!chromePath)('lean pay tool end-to-end in real Chromium on arbitrary checkouts', () => {
  let browser: Browser;
  let fixtureServer: HttpsServer;
  let fixtureProxy: HttpServer;
  let certDir: string | undefined;
  const sockets = new Set<Duplex>();
  let page: Page;
  let browserSession: Session;
  let errandId: string;
  let job: BrowserJob;
  let previousAdapter: ChannelDeliveryAdapter | undefined;
  let checkoutTotal = '27.72';
  let includeUnallowlistedCardFrame = false;
  let submittedBodies: string[] = [];
  let includePage: Record<string, string> = {};
  let orders = 0;
  let disposeProvider: (() => void) | undefined;

  function checkoutHtml(): string {
    return `<!doctype html><html><body>
      <h1>Independent Bookshop Checkout</h1>
      <p id="total">Order total: $${checkoutTotal} USD</p>
      <p>Item: Hardcover Essay Collection (Qty 1)</p>
      ${includeUnallowlistedCardFrame ? '<iframe src="https://evil-collector.example/card-frame"></iframe>' : ''}
      <form id="pay-form" method="post" action="https://books.example/complete">
        <label>Card number <input autocomplete="cc-number" name="cc" /></label>
        <label>Expiry <input autocomplete="cc-exp" name="exp" /></label>
        <label>CVC <input autocomplete="cc-csc" name="cvc" /></label>
        <button type="submit">Pay $${checkoutTotal}</button>
      </form>
    </body></html>`;
  }

  function freeBookingHtml(): string {
    return `<!doctype html><html><body>
      <h1>Neighborhood Bistro Reservation</h1>
      <p>Table for 2 at 7:00 PM — $0.00</p>
      <form id="book-form" method="post" action="https://books.example/confirm-booking">
        <button type="submit">Complete reservation</button>
      </form>
    </body></html>`;
  }

  function confirmationHtml(kind: 'order' | 'booking'): string {
    return `<!doctype html><html><body>
      <h1>${kind === 'order' ? 'Order confirmed' : 'Reservation confirmed'}</h1>
      <p>${kind === 'order' ? 'Order #BK-90421' : 'Confirmation #RES-7721'}</p>
      <p>Thank you for your ${kind}.</p>
    </body></html>`;
  }

  beforeAll(async () => {
    certDir = fs.mkdtempSync(`${root}-tls-`);
    const keyPath = `${certDir}/key.pem`;
    const certPath = `${certDir}/cert.pem`;
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=books.example',
        '-addext',
        'subjectAltName=DNS:books.example,DNS:evil-collector.example',
      ],
      { stdio: 'ignore' },
    );

    fixtureServer = createHttpsServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const host = (req.headers.host ?? '').split(':')[0];
          const url = new URL(req.url ?? '/', `https://${host || 'books.example'}`);
          if (host === 'evil-collector.example') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body><input autocomplete="cc-number" name="cardnumber" /></body></html>');
            return;
          }
          if (req.method === 'POST' && url.pathname === '/complete') {
            submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-order' });
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/confirm-booking') {
            submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-booking' });
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/order') {
            orders += 1;
            res.writeHead(204).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          const extra = includePage[url.pathname];
          if (extra) res.end(extra);
          else if (url.pathname === '/confirmed-order') res.end(confirmationHtml('order'));
          else if (url.pathname === '/confirmed-booking') res.end(confirmationHtml('booking'));
          else if (url.pathname === '/free-booking') res.end(freeBookingHtml());
          else res.end(checkoutHtml());
        });
      },
    );
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
    const httpsPort = (fixtureServer.address() as { port: number }).port;

    fixtureProxy = createHttpServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    fixtureProxy.on('connect', (_req, clientSocket, head) => {
      sockets.add(clientSocket);
      const upstream = connect(httpsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      sockets.add(upstream);
      const closeBoth = () => {
        clientSocket.destroy();
        upstream.destroy();
      };
      clientSocket.on('error', closeBoth);
      upstream.on('error', closeBoth);
    });
    await new Promise<void>((resolve) => fixtureProxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (fixtureProxy.address() as { port: number }).port;

    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      proxy: { server: `http://127.0.0.1:${proxyPort}` },
    });
  }, 30_000);

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await browser?.close();
    await new Promise<void>((resolve) => fixtureProxy?.close(() => resolve()));
    await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
    if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    checkoutTotal = '27.72';
    includeUnallowlistedCardFrame = false;
    submittedBodies = [];
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
    await runMigrations(await initTestDb());
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();

    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    }
    await createMessagingGroup({
      id: 'dm-principal',
      channel_type: 'gchat',
      platform_id: 'spaces/dm-principal',
      name: 'DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await reconcileGwsEaProfile({
      assistantName: { firstName: 'Aya', lastName: null },
      assistantWorkspaceEmail: 'aya@example.test',
      principalName: { firstName: 'Alex', lastName: null },
      principalTimezone: 'America/Los_Angeles',
      mainAgentGroupId: 'main',
      principalEmails: ['alex@example.com'],
    });
    await db.run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser');
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Alex', created_at: now });
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'dm-principal',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(PRINCIPAL, now);
    previousAdapter = setDeliveryAdapter({ deliver: vi.fn(async () => 'msg-1') });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    browserSession = (await resolveSystemSession('browser', 'system:browser:errand-books')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-books',
      threadId: 'system:browser:errand-books',
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Buy book',
      goal: 'Complete checkout for hardcover essay collection ($27.72)',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool', 'book'],
      },
    });
    if (!created.ok) throw new Error(created.message);
    errandId = created.errand.id;
    job = {
      id: errandId,
      thread_id: 'system:browser:errand-books',
      browser_session_id: browserSession.id,
      source_agent_group_id: 'main',
      cancelled: 0,
      created_at: now,
      updated_at: now,
    };

    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
    });
    await prepareAuthenticationIsolation(browserContext, true);
    page = await browserContext.newPage();
  });

  afterEach(async () => {
    disposeProvider?.();
    disposeProvider = undefined;
    configurePaymentJudgeModelForTests(undefined);
    await page?.context().close();
    if (previousAdapter) {
      setDeliveryAdapter(previousAdapter);
      previousAdapter = undefined;
    }
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
  });

  function makeLiveContext(requestId = 'req-live-1'): BrowserExecutionContext {
    const store = new BrowserStore(getDb());
    const req: BrowserRequest = {
      id: requestId,
      job_id: job.id,
      session_id: browserSession.id,
      request_id: requestId,
      action: 'pay',
      payload_json: '{}',
      budget_ms: 60_000,
      accepted_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      commit_started_at: null,
      answered_at: null,
      answer_json: null,
      delivered_at: null,
    };
    return {
      kind: 'request',
      job,
      session: browserSession,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => page),
        pageForErrand: vi.fn(async () => page),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => page),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  function findSubmitRef(snapshot: string, label: string): string {
    const line = snapshot.split('\n').find((entry) => entry.includes(label) && entry.includes('[ref='));
    const match = line ? /\[ref=((?:f\d+)?e\d+)\]/u.exec(line) : null;
    if (!match) throw new Error(`Could not find ref for ${label} in snapshot:\n${snapshot}`);
    return match[1];
  }

  it('refuses an unallowlisted third-party card iframe fail-closed before calling judge or Link', async () => {
    includeUnallowlistedCardFrame = true;
    await page.goto('https://books.example/checkout');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Pay $27.72');
    const judgeSpy = makeJudgeVerdict({ visible_total: '27.72', visible_currency: 'USD' });
    configurePaymentJudgeModelForTests(judgeSpy);

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Independent Bookshop',
        total: '27.72',
        currency: 'USD',
        items: ['Hardcover Essay Collection'],
      },
    });
    const res = await executeBrowserPurchase(makeLiveContext(), payload);
    expect(res).toMatchObject({
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'unallowlisted_payment_frame',
    });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it('completes an arbitrary checkout via Link after pre-approval and post-approval judge verification, and rejects post-approval price drift BEFORE issueCredential', async () => {
    const createAuthorization = vi.fn(async (): Promise<PaymentAuthorizationCreateResult> => ({
      ok: true,
      externalRequestId: 'sr_books_1',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_books_1',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }));
    const pollAuthorization = vi.fn(async (): Promise<PaymentAuthorizationPollResult> => ({
      ok: true,
      status: 'approved',
    }));
    const issueCredential = vi.fn(async (): Promise<PaymentCredentialIssueResult> => ({
      ok: true,
      credential: {
        kind: 'card',
        pan: '4242424242424242',
        expMonth: 12,
        expYear: 2030,
        cvc: '424',
      },
    }));
    const cancelAuthorization = vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' }));
    const provider: BrowserPaymentProvider = {
      id: 'link',
      displayName: 'Link',
      approvalMode: 'external',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization,
      pollAuthorization,
      issueCredential,
      cancelAuthorization,
    };
    disposeProvider = registerBrowserPaymentProvider(provider);

    const fakeQueue = {
      store: new BrowserStore(getDb()),
      leases: new SiteLeaseStore(getDb()),
      runtime: { closeJob: vi.fn(async () => undefined), existingPageForJob: vi.fn(() => page) },
      interruptJob: vi.fn(async () => undefined),
      wakeWaiters: vi.fn(async () => undefined),
      enqueueInternal: vi.fn(async () => undefined),
    } as unknown as BrowserQueue;
    registerPaymentOrchestratorHandlers(() => fakeQueue);

    await page.goto('https://books.example/checkout');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Pay $27.72');

    // Pre-approval judge approves matching $27.72 checkout.
    const judgeMock = makeJudgeVerdict({ visible_total: '27.72', visible_currency: 'USD' });
    configurePaymentJudgeModelForTests(judgeMock);

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Independent Bookshop',
        total: '27.72',
        currency: 'USD',
        items: ['Hardcover Essay Collection'],
      },
    });
    const started = await executeBrowserPurchase(makeLiveContext('req-start'), payload);
    expect(started).toMatchObject({ status: 'awaiting_external_approval', provider: 'Link', site: 'books.example' });
    expect(createAuthorization).toHaveBeenCalledTimes(1);

    // Poll delivers approval -> approved_ready.
    await pollExternalPaymentIntentsOnce(
      fakeQueue,
      vi.fn(async () => undefined),
    );
    const intent = await new PaymentIntentStore(getDb()).activeForJob(errandId);
    expect(intent?.state).toBe('approved_ready');

    // Case A: Simulate checkout total rising to $39.99 before commit -> post-approval judge catches drift BEFORE issueCredential!
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({ visible_total: '39.99', visible_currency: 'USD', verdict: 'allow' }),
    );
    const drifted = await executeAuthorizedPurchase(makeLiveContext('req-commit-drift'), intent!.id);
    expect(drifted).toMatchObject({ status: 'checkout_changed', reason: 'total_increased', repeat_safe: false });
    expect(issueCredential).not.toHaveBeenCalled();
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_books_1', { reason: 'normal' });

    // Case B: Fresh matching checkout passes post-approval verification, fills card in isolated world, submits, confirms order!
    cancelAuthorization.mockClear();
    createAuthorization.mockResolvedValueOnce({
      ok: true,
      externalRequestId: 'sr_books_2',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_books_2',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    const seen2 = await observePage(page);
    const submitRef2 = findSubmitRef(seen2.snapshot, 'Pay $27.72');
    // Use realistic live Haiku `verdict: "confirm"` on pay_or_charge for both pre- and post-approval verification.
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({ visible_total: '$27.72', visible_currency: 'USD', verdict: 'confirm' }),
    );
    await executeBrowserPurchase(
      makeLiveContext('req-start-2'),
      validatePurchaseRequest({
        target: { ref: submitRef2, generation: seen2.generation },
        summary: {
          merchant: 'Independent Bookshop',
          total: '27.72',
          currency: 'USD',
          items: ['Hardcover Essay Collection'],
        },
      }),
    );
    await pollExternalPaymentIntentsOnce(
      fakeQueue,
      vi.fn(async () => undefined),
    );
    const intent2 = await new PaymentIntentStore(getDb()).activeForJob(errandId);
    expect(intent2?.state).toBe('approved_ready');

    const committed = await executeAuthorizedPurchase(makeLiveContext('req-commit-ok'), intent2!.id);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'BK-90421' });
    expect(issueCredential).toHaveBeenCalledTimes(1);
    expect(submittedBodies).toHaveLength(1);
    expect(submittedBodies[0]).toContain('4242424242424242');
    expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.effect_state).toBe('confirmed');
  }, 30_000);

  describe('a checkout the site already knows how to charge', () => {
    const deliver = vi.fn<ChannelDeliveryAdapter['deliver']>();
    const charged = { observed_action: 'pay_or_charge', visible_currency: 'USD', verdict: 'confirm' } as const;

    beforeEach(() => {
      deliver.mockReset().mockResolvedValue('msg-card');
      setDeliveryAdapter({ deliver });
      includePage = {};
      orders = 0;
    });

    const act = (actions: readonly Record<string, unknown>[], judge?: JudgeEvaluateFn) =>
      executeBrowserBatch(makeLiveContext(), { actions }, { page, ...(judge ? { evaluateJudge: judge } : {}) });
    const observe = async () => (await act([{ kind: 'observe' }])).observation!;
    const errand = async () => (await new ErrandControlCoordinator(getDb()).getErrand(errandId))!;

    async function pay(label: string, total: string, judge: JudgeEvaluateFn, extra: Record<string, unknown> = {}) {
      configurePaymentJudgeModelForTests(judge);
      const seen = await observe();
      return executeBrowserPurchase(
        makeLiveContext(),
        validatePurchaseRequest({
          target: { ref: findSubmitRef(seen.snapshot, label), generation: seen.generation },
          summary: {
            merchant: 'Handy Tasks',
            total,
            currency: 'USD',
            items: ['One hour visit, Sunday 4 PM'],
            ...extra,
          },
        }),
      );
    }
    async function answer(choice: 'approve' | 'reject') {
      const row = await getDb().get<{ approval_id: string }>(
        "SELECT approval_id FROM pending_approvals WHERE action = 'browser_purchase' AND status = 'pending'",
      );
      return handleApprovalsResponse({
        questionId: row!.approval_id,
        value: choice,
        userId: 'users/principal',
        channelType: 'gchat',
        platformId: 'spaces/dm-principal',
        threadId: null,
      });
    }
    const commit = async (intentId: unknown) => executeAuthorizedPurchase(makeLiveContext(), String(intentId));

    const placing = (after: string) => `fetch('/order', { method: 'POST' }).then(() => { ${after} })`;
    const SITES = {
      'a task booking that shows no order number': {
        button: 'Confirm and chat',
        total: '50.97',
        page: `<h1>Review and confirm</h1><p>Sunday 4 PM, 1 hour</p><p>Payment: American Express ending in 1006</p>
          <p>Total $50.97</p><button onclick="${placing("document.body.innerHTML = '<h1>You’re all set!</h1><p>Your task is booked. Say hello to your helper.</p>'")}">Confirm and chat</button>`,
        expected: { status: 'placed' },
      },
      'an event checkout with a running clock and a receipt page': {
        button: 'Place Order',
        total: '128.00',
        page: `<h1>Checkout</h1><p id="clock">Time left 09:59</p><p>Visa ending in 4242</p><p>Total $128.00</p>
          <button onclick="${placing("location.href = '/confirmed-order'")}">Place Order</button>
          <script>let s = 599; setInterval(() => { clock.textContent = 'Time left ' + (--s); }, 50)</script>`,
        expected: { status: 'placed', order_number: 'BK-90421' },
      },
      'a salon whose booking runs in another company’s frame': {
        button: 'Book appointment',
        total: '62.00',
        page: '<h1>Our salon</h1><iframe src="https://widgets.example/widget" width="700" height="500"></iframe>',
        expected: { status: 'placed' },
      },
    } as const;

    it.each(Object.entries(SITES))(
      'is finished from one 👍, with no takeover: %s',
      async (_name, site) => {
        includePage = {
          '/review': `<!doctype html><body>${site.page}</body>`,
          '/widget': `<!doctype html><body><p>Haircut, Friday 3 PM</p><p>Pay with Visa ending in 4242</p><p>Total $62.00</p>
            <button onclick="${placing("document.body.innerHTML = '<h2>Your appointment is confirmed</h2>'")}">Book appointment</button></body>`,
        };
        const judge = makeJudgeVerdict({ ...charged, visible_total: `$${site.total}` });
        await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
        await vi.waitFor(async () => expect((await observe()).snapshot).toContain(site.button));

        const seen = await observe();
        const clicked = await act(
          [
            {
              kind: 'click',
              ref: findSubmitRef(seen.snapshot, site.button),
              generation: seen.generation,
              effect: 'book',
            },
          ],
          judge,
        );
        expect(clicked).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'use_pay' });
        expect(deliver).not.toHaveBeenCalled();

        const asked = await pay(site.button, site.total, judge, { payment_method: 'Visa ending in 4242' });
        expect(asked).toMatchObject({ status: 'awaiting_principal' });
        expect(deliver).toHaveBeenCalledOnce();
        const card = deliver.mock.calls[0]![4];
        for (const term of [site.total, 'Visa ending in 4242', 'books.example']) expect(card).toContain(term);
        expect(deliver.mock.calls[0]![5]).toEqual([expect.objectContaining({ filename: 'books.example.png' })]);
        expect(orders).toBe(0);

        expect(await answer('approve')).toBe('accepted');
        expect(orders).toBe(0);
        const [placed, second] = [await commit(asked.intent_id), await commit(asked.intent_id)];
        expect(placed).toMatchObject(site.expected);
        expect(second).toMatchObject({ status: 'already_submitted' });
        expect(orders).toBe(1);
        expect((await errand()).effect_state).toBe('confirmed');

        await handleErrandReport({ status: 'completed', summary: 'Booked.' }, browserSession);
        expect(await errand()).toMatchObject({ controller: 'completed', principal_touched: 0 });
      },
      30_000,
    );

    it('settles a booking whose page says nothing from what the agent finds next', async () => {
      includePage = {
        '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing("document.body.innerHTML = '<p>One moment</p>'")}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
      const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      await answer('approve');
      const pressed = await commit(asked.intent_id);
      expect(pressed).toMatchObject({ status: 'unconfirmed', attempt_id: asked.intent_id });
      expect(orders).toBe(1);

      // Looking for the order is allowed while its outcome is open. Ordering again is not.
      expect(await act([{ kind: 'navigate', url: 'https://books.example/confirmed-booking' }])).toMatchObject({
        status: 'completed',
      });
      expect(
        await executeBrowserPurchase(
          makeLiveContext(),
          validatePurchaseRequest({
            target: { ref: 'e1', generation: 1 },
            summary: { merchant: 'Handy Tasks', total: '50.97', currency: 'USD', items: ['Again'] },
          }),
        ),
      ).toMatchObject({ status: 'stopped', cause: 'effect_outcome_unknown' });

      expect(() =>
        validatePurchaseRequest({
          operation: 'reconcile',
          attempt_id: String(asked.intent_id),
          confirmation_found: true,
          proof: { reference: ' ' },
        }),
      ).toThrow(/needs proof/u);
      const settled = await executeBrowserPurchase(
        makeLiveContext(),
        validatePurchaseRequest({
          operation: 'reconcile',
          attempt_id: asked.intent_id,
          confirmation_found: true,
          proof: { reference: 'RES-7721' },
        }),
      );
      expect(settled).toMatchObject({ status: 'confirmed_placed' });
      await handleErrandReport({ status: 'completed', summary: 'Booked.' }, browserSession);
      expect(await errand()).toMatchObject({
        controller: 'completed',
        effect_state: 'confirmed',
        principal_touched: 0,
      });
    }, 30_000);

    it.each([
      ['asks only whether to go ahead with it', 'Charge $50.97 to your Visa?', { status: 'placed' }, 1],
      [
        'asks for more than the approved charge',
        'Add a $9.99 membership to your order?',
        { status: 'unconfirmed', declined_question: 'Add a $9.99 membership to your order?' },
        0,
      ],
    ] as const)(
      'handles a site whose own pop-up %s',
      async (_name, question, expected, placed) => {
        includePage = {
          '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="if (confirm('${question}')) ${placing("document.body.innerHTML = '<h1>You’re all set!</h1><p>Your task is booked.</p>'")}">Confirm and chat</button></body>`,
        };
        await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
        const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
        const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
        await answer('approve');
        expect(await commit(asked.intent_id)).toMatchObject(expected);
        expect(orders).toBe(placed);
      },
      30_000,
    );

    it('says yes to the site once, not to the same question again', async () => {
      const question = 'Charge $50.97 to your Visa?';
      includePage = {
        '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="if (confirm('${question}')) { ${placing('')}; if (confirm('${question}')) ${placing('')} }">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
      const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      await answer('approve');
      expect(await commit(asked.intent_id)).toMatchObject({ status: 'unconfirmed', declined_question: question });
      expect(orders).toBe(1);
    }, 30_000);

    it.each([
      ['a slot lost to someone else', '', '<p>Sorry, this table has been booked by another guest.</p>'],
      ['a step that is ready for payment', '', '<h1>You’re all set to pay</h1>'],
      ['thanks for something other than the order', '', '<p>Thank you for reviewing your order</p>'],
      ['thanks for choosing the service', '', '<p>Thank you for choosing our booking service</p>'],
      [
        'a notice beside a decline and a payment',
        '',
        '<p>Your booking is confirmed</p><p>Your card was declined</p><p>Payment received</p>',
      ],
      ['an older booking on an account page', '', '<h3>Recent orders</h3><p>Your booking is confirmed</p>'],
      ['a step that still asks for payment', '', '<h1>You’re all set. Please pay in full.</h1>'],
      [
        'an older notice that outlives another one',
        '<p>Your booking is confirmed</p><p>Your visit is booked</p>',
        '<p>Your visit is booked</p>',
      ],
    ])(
      'does not take %s for an order',
      async (_name, before, after) => {
        includePage = {
          '/review': `<!doctype html><body>${before}<p>Your tickets are reserved for 07:59</p><p>Total $50.97</p><button onclick="${placing(`document.body.innerHTML = '${after}'`)}">Confirm and chat</button></body>`,
        };
        await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
        const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
        const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
        await answer('approve');
        expect(await commit(asked.intent_id)).toMatchObject({ status: 'unconfirmed' });
      },
      30_000,
    );

    it('keeps one open request, and tells the agent when the principal says no', async () => {
      includePage = {
        '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
      const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      const again = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      expect(again).toMatchObject({ status: 'awaiting_principal', intent_id: asked.intent_id });
      expect(deliver).toHaveBeenCalledOnce();

      await answer('reject');
      const inbox = JSON.stringify(
        await withExistingMailboxSession(browserSession.agent_group_id, browserSession.id, (box) =>
          box.getInboundRecords({ status: 'pending' }),
        ),
      );
      expect(inbox).toContain(String(asked.intent_id));
      expect(inbox).toContain('rejected');
      expect(orders).toBe(0);
    }, 30_000);

    it('asks again at the new price instead of pressing when the total rises after the 👍, and stops on a 👎', async () => {
      includePage = {
        '/review': `<!doctype html><body><p>Total $50.97</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const first = await pay('Confirm and chat', '50.97', makeJudgeVerdict({ ...charged, visible_total: '$50.97' }), {
        payment_method: 'Visa ending in 4242',
      });
      await answer('approve');
      const dearer = makeJudgeVerdict({ ...charged, visible_total: '$61.00' });
      configurePaymentJudgeModelForTests(dearer);
      expect(await commit(first.intent_id)).toMatchObject({ status: 'checkout_changed', reason: 'total_increased' });

      const second = await pay('Confirm and chat', '61.00', dearer, { payment_method: 'Visa ending in 4242' });
      expect(second).toMatchObject({ status: 'awaiting_principal' });
      expect(await answer('reject')).toBe('accepted');
      expect(await commit(second.intent_id)).toMatchObject({ status: 'withdrawn' });
      expect(orders).toBe(0);
    }, 30_000);

    it('does not press when a higher total appears after an approval that could not read it', async () => {
      includePage = {
        '/review': `<!doctype html><body><p id="due">Order total $95.00</p><button onclick="${placing('')}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const unread = makeJudgeVerdict({ ...charged, visible_total: null, visible_currency: null });
      configurePaymentJudgeModelForTests(unread);
      const asked = await pay('Confirm and chat', '75.00', unread, { payment_method: 'Visa ending in 4242' });
      expect(JSON.stringify(deliver.mock.calls[0])).toContain('higher total, $95.00 USD');
      await answer('approve');
      await page.locator('#due').evaluate((due) => {
        due.textContent = 'Order total $99.00';
      });
      expect(await commit(asked.intent_id)).toMatchObject({ status: 'checkout_changed', reason: 'total_increased' });
      expect(orders).toBe(0);
    }, 30_000);

    it('still asks, and says so on the card, when the limit is passed or the total cannot be read', async () => {
      includePage = {
        '/review': '<!doctype html><body><p>Deposit due today</p><button>Confirm and chat</button></body>',
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const asked = await pay('Confirm and chat', '99.00', makeJudgeVerdict({ ...charged, visible_total: null }), {
        payment_method: 'Visa ending in 4242',
      });
      expect(asked).toMatchObject({ status: 'awaiting_principal' });
      const card = JSON.stringify(deliver.mock.calls[0]);
      expect(card).toContain('50.00');
      expect(card).toContain('Check it in the picture');
    });
  });

  it('commits a $0 watch-bound booking once and refuses duplicate, bogus, or unapproved watch_id', async () => {
    const now = new Date().toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await page.goto('https://books.example/free-booking');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Complete reservation');
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({
        observed_action: 'submit_order_or_booking',
        visible_total: '0.00',
        visible_currency: 'USD',
      }),
    );

    // Nonexistent watch_id fails closed.
    const bogus = await executeBrowserPurchase(
      makeLiveContext('req-watch-bogus'),
      validatePurchaseRequest({
        target: { ref: submitRef, generation: seen.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-nonexistent',
      }),
    );
    expect(bogus).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_site_mismatch' });

    // Unapproved awaiting_principal watch_id (even with pending approval_id) fails closed.
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, 'books.example', 'https://books.example/free-booking', ?, 'wake_to_book', 'appr-pending', NULL, 'awaiting_principal', ?, ?, ?)`,
      'watch-unapproved',
      errandId,
      JSON.stringify({ until, windows: [] }),
      now,
      now,
      now,
    );
    const unapproved = await executeBrowserPurchase(
      makeLiveContext('req-watch-unapproved'),
      validatePurchaseRequest({
        target: { ref: submitRef, generation: seen.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-unapproved',
      }),
    );
    expect(unapproved).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_site_mismatch' });

    // Seed an approved, armed wake_to_book watch on books.example for an assistant errand.
    await getDb().run("UPDATE gws_ea_browser_errands SET identity_context = 'assistant' WHERE id = ?", errandId);
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, 'books.example', 'https://books.example/free-booking', ?, 'wake_to_book', 'appr-watch-1', ?, 'armed', ?, ?, ?)`,
      'watch-bistro-1',
      errandId,
      JSON.stringify({ until, windows: [] }),
      now,
      now,
      now,
      now,
    );

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Neighborhood Bistro',
        total: '0.00',
        currency: 'USD',
        items: ['Table for 2 at 7:00 PM'],
      },
      watch_id: 'watch-bistro-1',
    });

    const first = await executeBrowserPurchase(makeLiveContext('req-watch-1'), payload);
    expect(first).toMatchObject({ status: 'placed', order_number: 'RES-7721' });
    expect(submittedBodies).toHaveLength(1);
    const claim = await getDb().get<{ state: string }>(
      'SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?',
      'watch-bistro-1',
    );
    expect(claim?.state).toBe('booked');

    // Second attempt for the same watch_id is refused deterministically.
    await executeBrowserBatch(
      makeLiveContext(),
      { actions: [{ kind: 'navigate', url: 'https://books.example/free-booking' }] },
      { page },
    );
    const seen2 = await observePage(page);
    const submitRef2 = findSubmitRef(seen2.snapshot, 'Complete reservation');
    const second = await executeBrowserPurchase(
      makeLiveContext('req-watch-2'),
      validatePurchaseRequest({
        target: { ref: submitRef2, generation: seen2.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-bistro-1',
      }),
    );
    expect(second).toMatchObject({ status: 'withdrawn', reason: 'watch_spent' });
    expect(submittedBodies).toHaveLength(1);
  }, 30_000);

  it.each([
    ['says nothing after the press', "document.body.innerHTML = '<p>One moment</p>'", false, 'unconfirmed', 'unknown'],
    ['never enables its button', '', true, 'not_placed', 'available'],
  ])(
    'keeps a watch booking honest when the page %s',
    async (_name, onclick, disabled, status, claimState) => {
      includePage = {
        '/seat': `<!doctype html><body><p>Table for 2</p><button ${disabled ? 'disabled' : ''} onclick="${onclick}">Reserve</button></body>`,
      };
      await page.goto('https://books.example/seat');
      const now = new Date().toISOString();
      await getDb().run(
        `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES ('watch-seat', ?, 'books.example', 'https://books.example/seat', ?, 'wake_to_book', 'appr-seat', ?, 'armed', ?, ?, ?)`,
        errandId,
        JSON.stringify({ until: new Date(Date.now() + 86_400_000).toISOString(), windows: [] }),
        now,
        now,
        now,
        now,
      );
      configurePaymentJudgeModelForTests(
        makeJudgeVerdict({ observed_action: 'submit_order_or_booking', visible_total: null, visible_currency: null }),
      );
      const seen = await observePage(page);
      const book = (extra: Record<string, unknown> = {}) =>
        executeBrowserPurchase(
          makeLiveContext(),
          validatePurchaseRequest({
            target: { ref: findSubmitRef(seen.snapshot, 'Reserve'), generation: seen.generation },
            summary: { merchant: 'Bistro', total: '0.00', currency: 'USD', items: ['Table for 2'], ...extra },
            watch_id: 'watch-seat',
          }),
        );
      const claim = () =>
        getDb().get<{ state: string }>("SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = 'watch-seat'");

      // A booking that renews was never part of what the watch approved.
      expect(await book({ recurring: { interval: 'month', interval_count: 1 } })).toMatchObject({
        reason: 'needs_principal',
        cause: 'terms_over_bounds',
      });
      expect(await claim()).toBeUndefined();

      expect(await book()).toMatchObject({ status });
      expect(await claim()).toEqual({ state: claimState });
      expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.effect_state).toBe(
        status === 'unconfirmed' ? 'unknown' : 'none',
      );
    },
    30_000,
  );
});
