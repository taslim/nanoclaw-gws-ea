import fs from 'node:fs';
import { afterAll, afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir: td } = await import('node:os');
  const { join: jn } = await import('node:path');
  return { root: jn(td(), `nanoclaw-browser-pay-orch-${process.pid}`) };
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

import { reactionAnswer } from '../../channels/answers.js';
import { resolveQuestionRender } from '../../channels/question-render-registry.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { BrowserExecutionContext } from './actions.js';
import { cancelBrowserJob, configureBrowserCancellation, readBrowserJob } from './cancel.js';
import { BrowserStore, type BrowserJob, type BrowserRequest } from './db.js';
import { handleManageBrowserErrand } from './delegate.js';
import { ErrandControlCoordinator } from './errands.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import {
  BROWSER_PAYMENT_STATUS_ACTION,
  MAX_PAYMENT_CHANGED_INTENTS,
  buildAuthorizationRequest,
  claimWatchBookingInTx,
  executeProviderPaymentCommit,
  pollExternalPaymentIntentsOnce,
  reconcilePaymentIntentOutcome,
  reconcileRemotePaymentCancellation,
  recoverBrowserPaymentIntents,
  registerPaymentOrchestratorHandlers,
  renderExternalStatusCard,
  startPaymentIntent,
  startPaymentPoller,
  stopPaymentPoller,
  sweepBrowserPaymentIntents,
  synthesizePaymentContext,
  validateActionHttpsUrl,
  verifyCheckoutBeforePaymentCommit,
  withdrawSettleHoldApprovals,
  type StartPaymentIntentHooks,
} from './payment-orchestrator.js';
import { checkPaymentVerdictAlignment, PAYMENT_APPROVAL_TTL_MS, type PaymentFacts } from './payment-types.js';
import * as noticesModule from './notices.js';
import { sweepBrowserStartup } from './start-sweep.js';
import { log } from '../../log.js';
import {
  notifyPaymentProviderDisconnected,
  paymentProviderFailure,
  registerBrowserPaymentProvider,
  type BrowserPaymentProvider,
  type PaymentAuthorizationCreateResult,
  type PaymentAuthorizationPollResult,
  type PaymentCancelResult,
  type PaymentCredentialIssueResult,
  type PaymentOrphanLookupResult,
} from './payment-provider.js';
import type { BoundPaymentSurface } from './payment-submit.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const PRINCIPAL = 'gchat:users/principal';

function sampleFacts(overrides: Partial<PaymentFacts> = {}): PaymentFacts {
  return {
    site: 'shop.example',
    origin: 'https://shop.example',
    merchant: 'Shop Example',
    controlLabel: 'Pay $24.99',
    items: ['Ceramic Coffee Mug'],
    currency: 'USD',
    totalMinor: 2499,
    paymentEntry: { kind: 'card_form' },
    ...overrides,
  };
}

function sampleSurface(): BoundPaymentSurface {
  return {
    kind: 'card_form',
    checkoutOrigin: 'https://shop.example',
    checkoutSite: 'shop.example',
    fields: [],
    allowedDestinationSites: ['shop.example', 'stripe.com'],
  };
}

function makeFakeQueue(db = getDb()): BrowserQueue {
  return {
    store: new BrowserStore(db),
    leases: new SiteLeaseStore(db),
    runtime: {
      discardPage: async () => undefined,
      closeJob: vi.fn(async () => undefined),
      existingPageForJob: vi.fn(() => undefined),
    },
    interruptJob: vi.fn(async () => undefined),
    wakeWaiters: vi.fn(async () => undefined),
    enqueueInternal: vi.fn(async () => undefined),
  } as unknown as BrowserQueue;
}

let disposeProvider: (() => void) | undefined;

function useProvider(provider: BrowserPaymentProvider): void {
  disposeProvider = registerBrowserPaymentProvider(provider);
}

function clearProvider(): void {
  disposeProvider?.();
  disposeProvider = undefined;
}

describe('payment-orchestrator', () => {
  let session: Session;
  let job: BrowserJob;
  let sentCards: Array<{ platformId: string; content: string }>;

  let previousAdapter: ChannelDeliveryAdapter | undefined;

  beforeEach(async () => {
    clearProvider();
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

    sentCards = [];
    previousAdapter = setDeliveryAdapter({
      deliver: vi.fn(async (_ch, platformId, _thread, _sender, content) => {
        sentCards.push({ platformId, content });
        return `msg-${sentCards.length}`;
      }),
    });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    session = (await resolveSystemSession('browser', 'system:a2a:main:pay-test')).session;
    const store = new BrowserStore(db);
    const created = await store.jobForSession(session, true);
    if (!created) throw new Error('expected job');
    job = created;
    await new SiteLeaseStore(db).acquire(job.id, 'https://shop.example/', 'assistant');
  });

  afterEach(async () => {
    await stopPaymentPoller();
    vi.useRealTimers();
    clearProvider();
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

  function makeContext(requestId = 'req-1'): BrowserExecutionContext {
    const store = new BrowserStore(getDb());
    const req: BrowserRequest = {
      id: requestId,
      job_id: job.id,
      session_id: session.id,
      request_id: requestId,
      action: 'purchase',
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
      session,
      request: req,
      store,
      runtime: {
        discardPage: async () => undefined,
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => undefined),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => {
        throw new Error('page unused in unit test');
      }),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  function makeExternalProvider(overrides: Partial<BrowserPaymentProvider> = {}) {
    const createAuthorization = vi.fn(async (): Promise<PaymentAuthorizationCreateResult> => ({
      ok: true,
      externalRequestId: 'sr_123',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_123',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }));
    const pollAuthorization = vi.fn(async (): Promise<PaymentAuthorizationPollResult> => ({
      ok: true,
      status: 'pending',
    }));
    const issueCredential = vi.fn(async (): Promise<PaymentCredentialIssueResult> =>
      paymentProviderFailure('issue', 'unavailable'),
    );
    const cancelAuthorization = vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' }));
    const findOrphanAuthorization = vi.fn(async (): Promise<PaymentOrphanLookupResult> => ({ status: 'not_found' }));
    const provider: BrowserPaymentProvider = {
      id: 'link',
      displayName: 'Link',
      approvalMode: 'external',
      supportedInstruments: ['card', 'steering_token'],
      steeringProtocols: ['link_pay_token'],
      isAvailable: async () => ({ available: true }),
      createAuthorization,
      pollAuthorization,
      issueCredential,
      cancelAuthorization,
      findOrphanAuthorization,
      ...overrides,
    };
    return {
      provider,
      createAuthorization,
      pollAuthorization,
      issueCredential,
      cancelAuthorization,
      findOrphanAuthorization,
    };
  }

  function makeHooks(): {
    hooks: StartPaymentIntentHooks;
    requestHostCardApproval: ReturnType<typeof vi.fn>;
    executeAuthorizedPurchase: ReturnType<typeof vi.fn>;
    enqueueCommit: ReturnType<typeof vi.fn>;
  } {
    const requestHostCardApproval = vi.fn(async () => ({ status: 'awaiting_principal', repeat_safe: false }));
    const executeAuthorizedPurchase = vi.fn(async () => ({ status: 'placed', order_number: 'ORD-1' }));
    const enqueueCommit = vi.fn(async () => undefined);
    return {
      hooks: {
        requestHostCardApproval,
        executeAuthorizedPurchase,
        enqueueCommit,
      },
      requestHostCardApproval,
      executeAuthorizedPurchase,
      enqueueCommit,
    };
  }

  it('validates HTTPS action URLs strictly and synthesizes >=100-char host context', () => {
    expect(validateActionHttpsUrl('https://app.link.com/verify?t=1')).toEqual({
      url: 'https://app.link.com/verify?t=1',
      host: 'app.link.com',
    });
    expect(validateActionHttpsUrl('http://app.link.com/verify')).toBeUndefined();
    expect(validateActionHttpsUrl('https://127.0.0.1/verify')).toBeUndefined();
    expect(validateActionHttpsUrl('https://localhost/verify')).toBeUndefined();
    expect(validateActionHttpsUrl('https://user:pass@app.link.com/verify')).toBeUndefined();
    expect(validateActionHttpsUrl('https://app.link.com/verify\nmalicious')).toBeUndefined();

    const facts = sampleFacts();
    const ctx = synthesizePaymentContext(facts, { amountMinor: 2499, currency: 'USD' });
    expect(ctx.length).toBeGreaterThanOrEqual(100);
    expect(ctx).toContain('shop.example');
    expect(ctx).toContain('$24.99');

    const req = buildAuthorizationRequest('intent-1', 'idem-1', facts, sampleSurface(), {
      amountMinor: 2499,
      currency: 'USD',
    });
    expect(req.currency).toBe('usd');
    expect(req.instrumentKind).toBe('card');
  });

  it('external approval happy path: Cancel-only DM card hides URL from container, poller promotes to authority & enqueues commit', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    expect(answer).toEqual({
      status: 'awaiting_external_approval',
      provider: 'Link',
      site: 'shop.example',
      repeat_safe: false,
    });
    // Container response must never contain approval_url or action_url.
    expect(JSON.stringify(answer)).not.toContain('app.link.com');

    // Principal DM receives Cancel-only card with approval_url.
    expect(sentCards).toHaveLength(1);
    const cardPayload = JSON.parse(sentCards[0].content) as {
      title: string;
      options: Array<{ label: string; value: string }>;
      question: string;
    };
    expect(cardPayload.title).toBe('shop.example · $24.99 USD');
    expect(cardPayload.question).toContain('Ceramic Coffee Mug');
    expect(cardPayload.question).not.toMatch(/Tap Cancel|as I read|Site:|Amount:/u);
    expect(cardPayload.question).toContain('https://app.link.com/approve/sr_123');
    expect(cardPayload.options).toHaveLength(1);
    expect(cardPayload.options[0]).toMatchObject({ value: 'reject', reaction: 'thumbs_down' });

    // Checkout hold and job view reflect awaiting_principal with non-secret open_payment details.
    expect(await new BrowserStore(getDb()).hasCheckoutPageHold(job.id)).toBe(true);
    const view = await readBrowserJob(job.thread_id);
    expect(view?.state).toBe('awaiting_principal');
    expect(view?.open_payment).toMatchObject({
      site: 'shop.example',
      provider: 'link',
      state: 'awaiting_approval',
      total: '$24.99',
    });

    // External approval arrives via poll -> promotes to approved_ready and enqueues commit directly by intent id.
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved' });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);

    const intentStore = new PaymentIntentStore(getDb());
    const intents = await getDb().all<{ id: string; state: string }>(
      'SELECT id,state FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(intents).toHaveLength(1);
    expect(intents[0].state).toBe('approved_ready');
    expect(enqueueCommit).toHaveBeenCalledWith(queue, intents[0].id);
    expect(await intentStore.listPollableExternalIntents()).toHaveLength(0);
  });

  it('immediate-approved createAuthorization executes commit directly without posting a DM approval card', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider } = makeExternalProvider({
      createAuthorization: vi.fn(async () => ({
        ok: true as const,
        externalRequestId: 'sr_auto',
        status: 'approved' as const,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      })),
    });
    useProvider(provider);
    const { hooks, executeAuthorizedPurchase } = makeHooks();

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    expect(answer).toEqual({ status: 'placed', order_number: 'ORD-1' });
    expect(sentCards).toHaveLength(0);
    expect(executeAuthorizedPurchase).toHaveBeenCalledTimes(1);
  });

  it('keeps an unusually long merchant domain visible and counts all items on a compact card', async () => {
    const { provider } = makeExternalProvider();
    useProvider(provider);
    const site = 'long'.repeat(13) + '.example';
    const facts = sampleFacts({
      site,
      merchant: site,
      items: Array.from({ length: 20 }, (_, i) => 'Item ' + i + ' ' + 'x'.repeat(110)),
    });
    await new SiteLeaseStore(getDb()).acquire(job.id, 'https://' + site + '/', 'assistant');
    await startPaymentIntent(makeContext(), facts, sampleSurface(), makeHooks().hooks);
    const card = JSON.parse(sentCards[0].content) as { title: string; question: string };
    expect(card.title).toBe('Payment · $24.99 USD');
    expect(card.question).toContain(site);
    expect(card.question).toContain('15 more (20 items in all)');
    expect(card.question).toContain('https://app.link.com/approve/sr_123');
  });

  it('refuses unshowable obligations before seeking any external approval', async () => {
    const { provider, createAuthorization } = makeExternalProvider();
    useProvider(provider);
    const facts = sampleFacts({
      cancellationTerms: 'x'.repeat(2600),
    });
    const result = await startPaymentIntent(makeContext(), facts, sampleSurface(), makeHooks().hooks);
    expect(result).toMatchObject({ status: 'facts_incomplete', repeat_safe: false });
    expect(createAuthorization).not.toHaveBeenCalled();
  });

  it('leaves room for verification and a link before creating an authorization', async () => {
    const { provider, createAuthorization } = makeExternalProvider();
    useProvider(provider);
    const facts = sampleFacts({
      items: Array.from({ length: 5 }, () => 'x'.repeat(260)),
    });
    const result = await startPaymentIntent(makeContext(), facts, sampleSurface(), makeHooks().hooks);
    expect(result).toMatchObject({ status: 'facts_incomplete', repeat_safe: false });
    expect(createAuthorization).not.toHaveBeenCalled();
    expect(sentCards).toHaveLength(0);
  });

  it('revokes an authorization if the returned URL cannot fit the full card', async () => {
    const { provider, createAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    createAuthorization.mockResolvedValueOnce({
      ok: true,
      externalRequestId: 'sr_long',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/' + 'x'.repeat(2100),
    });
    const result = await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), makeHooks().hooks);
    expect(result).toMatchObject({ status: 'withdrawn', reason: 'card_delivery_failed' });
    expect(cancelAuthorization).toHaveBeenCalledExactlyOnceWith('sr_long', { reason: 'normal' });
    expect(sentCards).toHaveLength(0);
  });

  it('keeps a cancellable verification card and sends an oversized verification link privately once', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();
    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    const actionUrl = 'https://app.link.com/stepup/' + 'z'.repeat(2200);
    const nextAction = {
      type: 'step_up',
      actionUrl,
      displayMessage: 'Confirm your card in Link',
      resolution: 'auto_resume' as const,
      expiresAt: null,
    };
    for (let index = 0; index < 2; index++) {
      pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'requires_action', nextAction });
      await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    }
    const cards = sentCards.filter((card) => card.content.includes('"type":"ask_question"'));
    expect(cards).toHaveLength(2);
    const latest = JSON.parse(cards[1].content) as { question: string };
    expect(latest).toMatchObject({ options: [{ value: 'reject', reaction: 'thumbs_down' }] });
    expect(latest.question).toContain(nextAction.displayMessage);
    expect(latest.question).not.toContain('https:');
    expect(sentCards.filter((card) => card.content.includes(actionUrl))).toEqual([
      { platformId: 'spaces/dm-principal', content: expect.stringContaining('Finish this step in Link') },
    ]);
    expect(cancelAuthorization).not.toHaveBeenCalled();
  });

  it('requires_action updates DM card for auto_resume and revokes non-resumable actions', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    expect(sentCards).toHaveLength(1);

    // Resumable next_action posts updated verification DM card.
    pollAuthorization.mockResolvedValueOnce({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'funding_step_up',
        displayMessage: 'Confirm your bank card in Link',
        actionUrl: 'https://app.link.com/stepup/1',
        resolution: 'auto_resume',
        expiresAt: null,
      },
    });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    const questionCards = sentCards.filter((card) => {
      try {
        return (JSON.parse(card.content) as { type?: string }).type === 'ask_question';
      } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
      }
    });
    expect(questionCards).toHaveLength(2);
    expect(questionCards[1].content).toContain('https://app.link.com/stepup/1');
    const verification = JSON.parse(questionCards[1].content) as { title: string; question: string };
    expect(verification.title).toBe('shop.example · $24.99 USD');
    expect(verification.question).toContain('Confirm your bank card in Link');
    expect(verification.question).toContain('automatically');
    expect(verification).toMatchObject({ options: [{ value: 'reject', reaction: 'thumbs_down' }] });
    expect(verification.question).not.toMatch(/Ceramic Coffee Mug|approve\/sr_|One-time purchase|Cancel payment/u);
    const previous = sentCards.find((c) => c.content.includes('"operation":"edit"'));
    expect(previous?.content).toContain('shop.example');
    expect(previous?.content).toContain('Ceramic Coffee Mug');
    expect(previous?.content).not.toMatch(/https:|Approve in Link/u);

    // Non-resumable next_action revokes the authorization and cancels it in provider.
    pollAuthorization.mockResolvedValueOnce({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'recreate_required',
        displayMessage: 'Add a funding source and try again',
        actionUrl: 'https://app.link.com/add-funding',
        resolution: 'create_new_spend_request',
        expiresAt: null,
      },
    });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'normal' });
    const row = await getDb().get<{ state: string }>(
      'SELECT state FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(row?.state).toBe('aborted');
  });

  it('limits verification at creation and keeps one prompt for repeated polls', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-12T17:00:00Z') });
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, createAuthorization, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();
    const nextAction = {
      type: 'step_up',
      displayMessage: 'Verify',
      actionUrl: 'https://app.link.com/verify-now',
      resolution: 'auto_resume',
      expiresAt: null,
    } as const;
    const before = Date.now();
    createAuthorization.mockResolvedValueOnce({
      ok: true,
      externalRequestId: 'sr_verify',
      status: 'requires_action',
      nextAction,
      expiresAt: new Date(before + 600_000).toISOString(),
    });
    const outcome = await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    expect(outcome).toMatchObject({ status: 'requires_action', repeat_safe: false });
    expect(JSON.stringify(outcome)).not.toContain('verify-now');
    const intent = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    expect(Date.parse(intent!.expires_at!)).toBeGreaterThanOrEqual(before + 300_000);
    expect(Date.parse(intent!.expires_at!)).toBeLessThanOrEqual(Date.now() + 300_000);
    pollAuthorization.mockResolvedValue({ ok: true, status: 'requires_action', nextAction });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(sentCards).toHaveLength(1);
    expect(sentCards[0].content).toContain('verify-now');
    expect(enqueueCommit).not.toHaveBeenCalled();

    const earlier = new Date(before + 60_000).toISOString();
    pollAuthorization.mockResolvedValue({ ok: true, status: 'requires_action', nextAction, expiresAt: earlier });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    const updated = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    expect(updated?.status_card_approval_id).not.toBe(intent?.status_card_approval_id);
    const pending = await getDb().all<{ expires_at: string; question: string }>(
      "SELECT expires_at,question FROM pending_approvals WHERE action = ? AND status = 'pending'",
      BROWSER_PAYMENT_STATUS_ACTION,
    );
    expect(pending).toEqual([{ expires_at: earlier, question: expect.stringContaining('verify-now') }]);
    const delivered = sentCards.find((card) =>
      card.content.includes(`"questionId":"${updated?.status_card_approval_id}"`),
    );
    expect(delivered?.content).toContain('by Dec 12, 2026, 9:01 AM Los Angeles time');
    const count = sentCards.length;
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(sentCards).toHaveLength(count);
    const shortest = new Date(before + 30_000).toISOString();
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'pending', expiresAt: shortest });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(
      await getDb().all(
        "SELECT expires_at,question FROM pending_approvals WHERE action = ? AND status = 'pending'",
        BROWSER_PAYMENT_STATUS_ACTION,
      ),
    ).toEqual([{ expires_at: shortest, question: expect.stringContaining('verify-now') }]);
  });

  it('keeps the earliest verification deadline and ignores approval returned after expiry', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();
    const store = new PaymentIntentStore(getDb());
    const now = Date.now();
    const deadline = new Date(now + 60_000).toISOString();
    const nextAction = {
      type: 'step_up',
      displayMessage: 'Verify',
      actionUrl: 'https://app.link.com/verify',
      resolution: 'auto_resume',
      expiresAt: deadline,
    } as const;
    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'requires_action', nextAction });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect((await store.activeForJob(job.id))?.expires_at).toBe(deadline);
    pollAuthorization.mockResolvedValueOnce({
      ok: true,
      status: 'requires_action',
      nextAction: { ...nextAction, expiresAt: null },
      expiresAt: new Date(now + 600_000).toISOString(),
    });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect((await store.activeForJob(job.id))?.expires_at).toBe(deadline);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      pollAuthorization.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.parse(deadline));
        return { ok: true, status: 'approved' };
      });
      await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
      expect(enqueueCommit).not.toHaveBeenCalled();
      await sweepBrowserPaymentIntents(queue);
      expect(cancelAuthorization).toHaveBeenCalledTimes(1);
      expect(await store.activeForJob(job.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops when an approved poll shortens the provider expiry to the present', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();
    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'requires_action' });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved', expiresAt: new Date().toISOString() });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(enqueueCommit).not.toHaveBeenCalled();
    expect(cancelAuthorization).toHaveBeenCalledTimes(1);
    expect(await new PaymentIntentStore(getDb()).activeForJob(job.id)).toBeUndefined();
  });

  it('host_card provider delegates to PURCHASE_APPROVAL and is never polled externally', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const pollAuthorization = vi.fn();
    useProvider({
      id: 'corp-card',
      displayName: 'CorpCard',
      approvalMode: 'host_card',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization: vi.fn(),
      pollAuthorization,
      issueCredential: vi.fn(),
      cancelAuthorization: vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' })),
    });
    const { hooks, requestHostCardApproval } = makeHooks();

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    expect(answer).toEqual({ status: 'awaiting_principal', repeat_safe: false });
    expect(requestHostCardApproval).toHaveBeenCalledTimes(1);

    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(pollAuthorization).not.toHaveBeenCalled();
  });

  it('a principal’s 👎 beats a late approval and revokes the request in Link', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    const approvalRow = await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ?',
      BROWSER_PAYMENT_STATUS_ACTION,
    );
    expect(approvalRow?.approval_id).toBeTruthy();

    // Start an approval poll BEFORE pressing Cancel so the poll holds a stale snapshot while Cancel lands.
    let releasePoll!: (value: { readonly ok: true; readonly status: 'approved' }) => void;
    let pollStarted!: () => void;
    const pollStartedPromise = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    pollAuthorization.mockImplementationOnce(() => {
      pollStarted();
      return new Promise((resolve) => {
        releasePoll = resolve;
      });
    });
    const inFlightPoll = pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    await pollStartedPromise;

    // A thumb on the persisted card must revoke the request even while Link's poll is in flight.
    const render = await resolveQuestionRender(approvalRow!.approval_id);
    assert.isDefined(render);
    expect(reactionAnswer('👍', render.options)).toBeUndefined();
    const value = reactionAnswer('👎', render.options);
    assert(value === 'reject');
    const response = {
      questionId: approvalRow!.approval_id,
      value,
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    };
    expect(await handleApprovalsResponse({ ...response, userId: 'users/other' })).toBe('refused');
    expect(cancelAuthorization).not.toHaveBeenCalled();
    expect(await handleApprovalsResponse({ ...response, userId: 'users/principal' })).toBe('accepted');
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'normal' });

    // Release the late approved poll response -> promotion CAS must refuse and enqueue no commit.
    releasePoll({ ok: true, status: 'approved' });
    await inFlightPoll;
    expect(enqueueCommit).not.toHaveBeenCalled();
    expect(await new PaymentIntentStore(getDb()).activeForJob(job.id)).toBeUndefined();
  });

  it('revoking outbox retries on sweeper until provider confirms cancellation', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization } = makeExternalProvider();
    cancelAuthorization
      .mockResolvedValueOnce(paymentProviderFailure('revoke', 'timeout'))
      .mockResolvedValueOnce({ ok: true, status: 'cancelled' });
    useProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    const intent = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    await new PaymentIntentStore(getDb()).requestIntentCancel(intent!.id, 'principal_cancelled');

    // First sweep fails -> stays revoking.
    await sweepBrowserPaymentIntents(queue);
    expect((await new PaymentIntentStore(getDb()).get(intent!.id))?.state).toBe('revoking');

    // Second sweep succeeds -> moves to aborted.
    await sweepBrowserPaymentIntents(queue);
    expect((await new PaymentIntentStore(getDb()).get(intent!.id))?.state).toBe('aborted');
    expect(cancelAuthorization).toHaveBeenCalledTimes(2);
  });

  it('startup recovery revokes orphaned creating/issuing rows and unconfirms committing rows without cancelling', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization, findOrphanAuthorization } = makeExternalProvider();
    findOrphanAuthorization.mockResolvedValueOnce({ status: 'found', externalRequestId: 'sr_orphan_99' });
    useProvider(provider);

    const intentStore = new PaymentIntentStore(getDb());
    const claimed = await intentStore.claimCreating({
      id: 'intent-orphan',
      jobId: job.id,
      requestId: 'req-orphan',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    expect(claimed.ok).toBe(true);

    await recoverBrowserPaymentIntents(queue);
    expect(findOrphanAuthorization).not.toHaveBeenCalled();
    expect((await intentStore.get('intent-orphan'))?.state).toBe('revoking');
    await sweepBrowserPaymentIntents(queue);
    expect(findOrphanAuthorization).toHaveBeenCalledWith('intent-orphan');
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_orphan_99', { reason: 'normal' });
    expect((await intentStore.get('intent-orphan'))?.state).toBe('aborted');

    // Now test crashed committing row: must unconfirm without revoking external authorization.
    cancelAuthorization.mockClear();
    const c2 = await intentStore.claimCreating({
      id: 'intent-commit-crash',
      jobId: job.id,
      requestId: 'req-crash',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    expect(c2.ok).toBe(true);
    await intentStore.finishCreate('intent-commit-crash', {
      outcome: 'created',
      externalRequestId: 'sr_live',
      status: 'approved',
    });
    await intentStore.claimIssuing('intent-commit-crash');
    await intentStore.markCommitting('intent-commit-crash');

    await recoverBrowserPaymentIntents(queue);
    expect(cancelAuthorization).not.toHaveBeenCalled();
    expect((await intentStore.get('intent-commit-crash'))?.state).toBe('unconfirmed');

    // Reconciling unconfirmed -> not_placed automatically revokes in provider!
    await reconcilePaymentIntentOutcome('intent-commit-crash', 'not_placed', getDb(), queue);
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_live', { reason: 'normal' });
    expect((await intentStore.get('intent-commit-crash'))?.state).toBe('aborted');
  });

  it('provider disconnect and job cancel revoke active intents cleanly, deferring only in-flight intents', async () => {
    const queue = makeFakeQueue();
    configureBrowserCancellation(queue);
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext('req-disc'), sampleFacts(), sampleSurface(), hooks);
    await notifyPaymentProviderDisconnected('link');
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'disconnect' });

    // New intent in issuing -> cancelBrowserJob defers with in_progress and sets cancel_requested = 1.
    cancelAuthorization.mockClear();
    const intentStore = new PaymentIntentStore(getDb());
    const claimed = await intentStore.claimCreating({
      id: 'intent-issuing',
      jobId: job.id,
      requestId: 'req-issuing',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    expect(claimed.ok).toBe(true);
    await intentStore.finishCreate('intent-issuing', {
      outcome: 'created',
      externalRequestId: 'sr_issuing',
      status: 'approved',
    });
    await intentStore.claimIssuing('intent-issuing');

    const cancelled = await cancelBrowserJob(job.thread_id);
    expect(cancelled.status).toBe('in_progress');
    const after = await intentStore.get('intent-issuing');
    expect(after?.state).toBe('issuing');
    expect(after?.cancel_requested).toBe(1);
  });

  it('discloses recurring cadence and cancellation terms on external status card and context', () => {
    const facts: PaymentFacts = {
      ...sampleFacts(),
      cancellationTerms: 'Free cancellation until 24h before arrival; non-refundable after.',
      paymentEntry: { kind: 'card_form', recurring: { interval: 'month', intervalCount: 1 } },
    };
    const terms = { amountMinor: 2499, currency: 'USD', recurring: { interval: 'month' as const, intervalCount: 1 } };
    const card = renderExternalStatusCard({
      providerName: 'Link',
      facts,
      terms,
      approvalUrl: 'https://app.link.com/approve/sr_terms',
    });
    expect(card).toContain('Repeats every month.');
    expect(card).toContain('Cancellation terms:');
    expect(card).toContain('Free cancellation until 24h before arrival');

    const ctx = synthesizePaymentContext(facts, terms);
    expect(ctx).toContain('every month');
    expect(ctx).toContain('Free cancellation until 24h before arrival');
    expect(MAX_PAYMENT_CHANGED_INTENTS).toBe(3);
  });

  const restartAction = {
    type: 'funding_missing',
    displayMessage: 'Add a funding card in Link before retrying',
    actionUrl: 'https://app.link.com/add-card',
    resolution: 'create_new_spend_request_after_completion',
    expiresAt: null,
  } as const;

  it.each(['local', 'provider', 'action'] as const)('expires a restart response at the %s deadline', async (source) => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();
    const notices = vi.spyOn(noticesModule, 'writeBrowserNotice').mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    const store = new PaymentIntentStore(getDb());
    const intent = await store.activeForJob(job.id);
    pollAuthorization.mockImplementationOnce(async () => {
      if (source === 'local') vi.setSystemTime(Date.parse(intent!.expires_at!));
      const now = new Date().toISOString();
      return {
        ok: true,
        status: 'requires_action',
        nextAction: { ...restartAction, expiresAt: source === 'action' ? now : null },
        expiresAt: source === 'provider' ? now : undefined,
      };
    });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(await store.get(intent!.id)).toMatchObject({ state: 'aborted', abort_reason: 'expired' });
    expect(cancelAuthorization).toHaveBeenCalledTimes(1);
    expect(enqueueCommit).not.toHaveBeenCalled();
    expect(notices.mock.calls.map((call) => JSON.parse(call[2]) as unknown)).toEqual([
      expect.objectContaining({ status: 'expired' }),
    ]);
    expect(sentCards.some((card) => card.content.includes(restartAction.actionUrl))).toBe(false);
  });

  it('delivers restart instructions once in the principal DM when editing a deleted card fails', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();
    await startPaymentIntent(makeContext(), sampleFacts(), sampleSurface(), hooks);
    const delivered: typeof sentCards = [];
    const adapter = setDeliveryAdapter({
      deliver: vi.fn(async (_ch, platformId, _thread, _sender, content) => {
        if (content.includes('"operation":"edit"')) throw new Error('message deleted');
        delivered.push({ platformId, content });
        return 'dm-1';
      }),
    });
    const attempts = vi.spyOn(adapter, 'deliver');
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'requires_action', nextAction: restartAction });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(attempts.mock.calls[0][4]).toContain('"operation":"edit"');
    expect(delivered).toEqual([
      { platformId: 'spaces/dm-principal', content: expect.stringContaining(restartAction.actionUrl) },
    ]);
    expect(cancelAuthorization).toHaveBeenCalledTimes(1);
  });

  it('non-resumable requires_action preserves verification instructions on withdrawn card and includes actionable browser notice context', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    const writtenNotices: string[] = [];
    vi.spyOn(noticesModule, 'writeBrowserNotice').mockImplementation(async (_session, _id, eventJson) => {
      writtenNotices.push(eventJson);
    });

    await startPaymentIntent(makeContext('req-nr'), sampleFacts(), sampleSurface(), hooks);
    pollAuthorization.mockResolvedValueOnce({
      ok: true,
      status: 'requires_action',
      nextAction: restartAction,
    });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'normal' });
    expect(sentCards.find((c) => c.content.includes(restartAction.actionUrl))?.content).toContain(
      restartAction.displayMessage,
    );
    expect(sentCards.filter((card) => card.content.includes(restartAction.actionUrl))).toHaveLength(1);

    const restartNotice = writtenNotices.find((c) => c.includes('requires_action_restart'));
    expect(restartNotice).toBeTruthy();
    expect(restartNotice).toContain('"provider":"Link"');
    expect(restartNotice).toContain('"resolution":"create_new_spend_request_after_completion"');
    expect(restartNotice).toContain('complete a verification step');
    expect(restartNotice).not.toContain('https://app.link.com/add-card');
  });

  it('createAuthorization error runs orphan lookup, retains revoking on inconclusive lookup, and retries on sweep', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, createAuthorization, findOrphanAuthorization, cancelAuthorization } = makeExternalProvider();
    createAuthorization.mockResolvedValueOnce(paymentProviderFailure('approve', 'timeout'));
    findOrphanAuthorization
      .mockResolvedValueOnce({ status: 'inconclusive', reason: 'timeout' })
      .mockResolvedValueOnce({ status: 'found', externalRequestId: 'sr_delayed_orphan' });
    useProvider(provider);
    const { hooks } = makeHooks();

    const answer = await startPaymentIntent(makeContext('req-err-orphan'), sampleFacts(), sampleSurface(), hooks);
    expect(answer).toEqual({ status: 'payment_declined', provider: 'Link', reason: 'timeout', repeat_safe: false });

    const rows = await getDb().all<{ id: string; state: string; external_request_id: string | null }>(
      'SELECT id,state,external_request_id FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('revoking');
    expect(rows[0].external_request_id).toBeNull();

    // Sweeper retries orphan lookup, discovers sr_delayed_orphan, cancels it, and settles to aborted.
    await sweepBrowserPaymentIntents(queue);
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_delayed_orphan', { reason: 'normal' });
    expect((await new PaymentIntentStore(getDb()).get(rows[0].id))?.state).toBe('aborted');
  });

  it('answers a create the provider refused for its sign-in as card_needed with the cause, logs it once, and looks up no orphan', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, createAuthorization, findOrphanAuthorization } = makeExternalProvider();
    createAuthorization.mockResolvedValueOnce(paymentProviderFailure('approve', 'auth_refused', 'NOT_AUTHENTICATED'));
    useProvider(provider);
    const warn = vi.spyOn(log, 'warn');
    const { hooks } = makeHooks();

    const answer = await startPaymentIntent(makeContext('req-signed-out'), sampleFacts(), sampleSurface(), hooks);

    expect(answer).toEqual({
      status: 'card_needed',
      site: 'shop.example',
      reason: 'auth_refused',
      detail: expect.any(String),
      repeat_safe: true,
    });
    expect(findOrphanAuthorization).not.toHaveBeenCalled();
    const rows = await getDb().all<{ id: string; state: string; abort_reason: string | null }>(
      'SELECT id,state,abort_reason FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(rows).toEqual([{ id: expect.any(String), state: 'aborted', abort_reason: 'auth_refused' }]);
    expect(warn.mock.calls.filter(([message]) => message === 'Payment authorization create failed')).toEqual([
      [
        'Payment authorization create failed',
        {
          intentId: rows[0].id,
          provider: 'link',
          step: 'approve',
          cause: 'auth_refused',
          detail: 'NOT_AUTHENTICATED',
          retryable: false,
        },
      ],
    ]);
  });

  it('logs a failed poll once with its step and cause and keeps polling the intent', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();
    await startPaymentIntent(makeContext('req-poll-fails'), sampleFacts(), sampleSurface(), hooks);
    const intentStore = new PaymentIntentStore(getDb());
    const intent = await intentStore.activeForJob(job.id);
    const warn = vi.spyOn(log, 'warn');

    pollAuthorization.mockResolvedValueOnce(paymentProviderFailure('approve', 'provider_error', 'UNKNOWN'));
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);

    expect(warn.mock.calls.filter(([message]) => message === 'External payment intent poll failed')).toEqual([
      [
        'External payment intent poll failed',
        {
          intentId: intent!.id,
          provider: 'link',
          step: 'approve',
          cause: 'provider_error',
          detail: 'UNKNOWN',
          retryable: true,
        },
      ],
    ]);
    expect((await intentStore.get(intent!.id))?.state).toBe('awaiting_approval');
    expect((await intentStore.listPollableExternalIntents()).map((row) => row.id)).toEqual([intent!.id]);
  });

  it('declines a create refused before it reached the provider without looking up an orphan', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, createAuthorization, findOrphanAuthorization } = makeExternalProvider();
    createAuthorization.mockResolvedValueOnce(paymentProviderFailure('approve', 'invalid_request', 'INVALID_INPUT'));
    useProvider(provider);
    const { hooks } = makeHooks();

    const answer = await startPaymentIntent(makeContext('req-invalid'), sampleFacts(), sampleSurface(), hooks);

    expect(answer).toEqual({
      status: 'payment_declined',
      provider: 'Link',
      reason: 'invalid_request',
      repeat_safe: false,
    });
    expect(findOrphanAuthorization).not.toHaveBeenCalled();
    const rows = await getDb().all<{ state: string; abort_reason: string | null }>(
      'SELECT state,abort_reason FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(rows).toEqual([{ state: 'aborted', abort_reason: 'invalid_request' }]);
  });

  it('logs a poll that keeps failing the same way once, and again when its cause changes or it fails after a success', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();
    await startPaymentIntent(makeContext('req-poll-repeats'), sampleFacts(), sampleSurface(), hooks);
    const warn = vi.spyOn(log, 'warn');
    const loggedCauses = () =>
      warn.mock.calls
        .filter(([message]) => message === 'External payment intent poll failed')
        .map(([, fields]) => (fields as { cause: string }).cause);

    pollAuthorization
      .mockResolvedValueOnce(paymentProviderFailure('approve', 'provider_error', 'UNKNOWN'))
      .mockResolvedValueOnce(paymentProviderFailure('approve', 'provider_error', 'UNKNOWN'))
      .mockResolvedValueOnce(paymentProviderFailure('approve', 'timeout'))
      .mockResolvedValueOnce({ ok: true, status: 'pending' })
      .mockResolvedValueOnce(paymentProviderFailure('approve', 'timeout'));
    for (let pass = 0; pass < 5; pass += 1) await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);

    expect(loggedCauses()).toEqual(['provider_error', 'timeout', 'timeout']);
  });

  it('unhandled throw after claimCreating aborts intent and releases site lease instead of wedging job', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, createAuthorization } = makeExternalProvider();
    createAuthorization.mockRejectedValueOnce(new Error('boom'));
    useProvider(provider);
    const { hooks } = makeHooks();

    await expect(startPaymentIntent(makeContext('req-throw'), sampleFacts(), sampleSurface(), hooks)).rejects.toThrow(
      'boom',
    );
    expect(await new PaymentIntentStore(getDb()).activeForJob(job.id)).toBeUndefined();
    const lease = await getDb().get('SELECT state FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id);
    expect(lease).toBeUndefined();
  });

  it('status card cancel during in-flight issuing sets cancel_requested without sending premature withdrawn notice', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext('req-mid-commit'), sampleFacts(), sampleSurface(), hooks);
    const approvalRow = await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ?',
      BROWSER_PAYMENT_STATUS_ACTION,
    );
    // Simulate concurrent approval + claimIssuing racing ahead of status-card detachment.
    const active = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    await new PaymentIntentStore(getDb()).promoteApproved(active!.id);
    await new PaymentIntentStore(getDb()).claimIssuing(active!.id);

    const writtenNotices: string[] = [];
    vi.spyOn(noticesModule, 'writeBrowserNotice').mockImplementation(async (_session, _id, eventJson) => {
      writtenNotices.push(eventJson);
    });

    await handleApprovalsResponse({
      questionId: approvalRow!.approval_id,
      value: 'reject',
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
    const after = await new PaymentIntentStore(getDb()).get(active!.id);
    expect(after?.state).toBe('issuing');
    expect(after?.cancel_requested).toBe(1);

    expect(writtenNotices.some((c) => c.includes('"status":"withdrawn"'))).toBe(false);
  });

  it('host_card intents use PAYMENT_APPROVAL_TTL_MS and sweeper aborts expired intents cleanly', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    useProvider({
      id: 'corp-card',
      displayName: 'CorpCard',
      approvalMode: 'host_card',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization: vi.fn(),
      pollAuthorization: vi.fn(),
      issueCredential: vi.fn(),
      cancelAuthorization: vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' })),
    });
    const { hooks } = makeHooks();
    const beforeMs = Date.now();
    await startPaymentIntent(makeContext('req-hc'), sampleFacts(), sampleSurface(), hooks);
    const active = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    expect(active).toBeDefined();
    const deltaMs = Date.parse(active!.expires_at!) - beforeMs;
    expect(deltaMs).toBeGreaterThanOrEqual(PAYMENT_APPROVAL_TTL_MS - 5_000);

    await getDb().run(
      'UPDATE gws_ea_browser_payment_intents SET expires_at = ? WHERE id = ?',
      new Date(Date.now() - 60_000).toISOString(),
      active!.id,
    );
    await sweepBrowserPaymentIntents(queue);
    expect((await new PaymentIntentStore(getDb()).get(active!.id))?.state).toBe('aborted');
  });

  it('sweepBrowserStartup orders payment recovery cleanly and settles cancellations', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);

    const intentStore = new PaymentIntentStore(getDb());

    // 1. Crashed creating intent with active purchase lease & cancel_requested = 1 on job.
    await new SiteLeaseStore(getDb()).holdForPurchase(job.id, 'shop.example', 'assistant');
    await intentStore.claimCreating({
      id: 'intent-startup-create',
      jobId: job.id,
      requestId: 'req-startup-1',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true }),
      job.id,
    );

    await sweepBrowserStartup(queue);
    expect((await intentStore.get('intent-startup-create'))?.state).toBe('revoking');
    await sweepBrowserPaymentIntents(queue);
    expect((await intentStore.get('intent-startup-create'))?.state).toBe('aborted');
    const leaseAfter = await getDb().get('SELECT state FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id);
    expect(leaseAfter).toBeUndefined();
    const jobAfter = await new BrowserStore(getDb()).getJob(job.id);
    expect(jobAfter?.cancelled).toBe(1);

    // 2. Crashed committing intent -> transitions to unconfirmed and marks errand effect_state unknown without revoking provider.
    await getDb().run(
      "UPDATE gws_ea_browser_errands SET controller = 'agent', latest_facts_json = '{}' WHERE id = ?",
      job.id,
    );
    await intentStore.claimCreating({
      id: 'intent-startup-committing',
      jobId: job.id,
      requestId: 'req-startup-2',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    await intentStore.finishCreate('intent-startup-committing', {
      outcome: 'created',
      externalRequestId: 'sr_committing_crash',
      status: 'approved',
    });
    await intentStore.claimIssuing('intent-startup-committing');
    await intentStore.markCommitting('intent-startup-committing');

    await sweepBrowserStartup(queue);
    expect((await intentStore.get('intent-startup-committing'))?.state).toBe('unconfirmed');
    expect(cancelAuthorization).not.toHaveBeenCalled();
    const errandAfter = await new ErrandControlCoordinator(getDb()).getErrand(job.id);
    expect(errandAfter?.effect_state).toBe('unknown');
  });

  it('post-approval verification aborts and revokes BEFORE issueCredential when checkout drifts or mandate narrows', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, issueCredential, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);

    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.amendMandate({
      errandId: job.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });

    const intentStore = new PaymentIntentStore(db);
    const facts = sampleFacts({ totalMinor: 2499 });
    await intentStore.claimCreating({
      id: 'intent-drift',
      jobId: job.id,
      requestId: 'req-drift',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(facts),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    await intentStore.finishCreate('intent-drift', {
      outcome: 'created',
      externalRequestId: 'sr_drift_1',
      status: 'approved',
    });
    const intent = (await intentStore.get('intent-drift'))!;

    const fakePage = {
      url: () => 'https://shop.example/checkout',
      isClosed: () => false,
      frames: () => [],
      screenshot: vi.fn(async () => Buffer.from('fake-jpeg')),
    } as unknown as Parameters<typeof executeProviderPaymentCommit>[1];

    // 1. Cart total rise detected by judge -> aborts commit BEFORE calling provider.issueCredential() and revokes Link authorization!
    const result = await executeProviderPaymentCommit(makeContext('req-drift'), fakePage, intent, {
      verifyCheckout: async () => ({
        ok: false,
        status: 'checkout_changed',
        reason: 'total_increased',
        detail: 'Cart total rose from $24.99 to $39.99 during approval.',
      }),
    });
    expect(result).toMatchObject({ status: 'checkout_changed', reason: 'total_increased', repeat_safe: false });
    expect(issueCredential).not.toHaveBeenCalled();
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_drift_1', { reason: 'normal' });
    expect((await intentStore.get('intent-drift'))?.state).toBe('aborted');

    // 2. verifyCheckoutBeforePaymentCommit itself refuses spend: none deterministically before touching DOM or judge.
    await coordinator.amendMandate({
      errandId: job.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    const judgeSpy = vi.fn();
    const denied = await verifyCheckoutBeforePaymentCommit(makeContext('req-drift-2'), fakePage, intent, facts, {
      judgeModel: judgeSpy,
    });
    expect(denied).toMatchObject({ ok: false, status: 'stopped', reason: 'spend_forbidden' });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it('reconcileRemotePaymentCancellation and mandate narrowing cancel Link SpendRequests and surface settled orphans as effect unknown', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization, findOrphanAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.amendMandate({
      errandId: job.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });
    const mainSession = (await resolveSession('main', 'dm-principal', null, 'agent-shared')).session;

    // 1. Mandate narrowing to spend: none cancels pending Link SpendRequest remotely.
    await startPaymentIntent(makeContext('req-narrow-1'), sampleFacts(), sampleSurface(), hooks);
    const amended = await handleManageBrowserErrand(
      {
        errand_id: job.id,
        operation: 'amend',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      },
      mainSession,
    );
    expect(amended).toMatchObject({
      status: 'amended',
      revoked_intent_ids: [expect.any(String)],
    });
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'normal' });

    // 2. Orphan lookup returning already_terminal (with non-cancelled status) surfaces alreadySubmitted=true and marks intent unconfirmed.
    cancelAuthorization.mockResolvedValueOnce({ ok: true, status: 'already_terminal' });
    findOrphanAuthorization.mockResolvedValueOnce({ status: 'found', externalRequestId: 'sr_already_paid' });
    const intentStore = new PaymentIntentStore(db);
    await intentStore.claimCreating({
      id: 'intent-orphan-settled',
      jobId: job.id,
      requestId: 'req-orphan-settled',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    const orphanRow = (await intentStore.get('intent-orphan-settled'))!;
    const reconciled = await reconcileRemotePaymentCancellation(db, orphanRow, job.id);
    expect(reconciled).toMatchObject({ cancelled: false, alreadySubmitted: true });
    expect((await intentStore.get('intent-orphan-settled'))?.state).toBe('unconfirmed');
  });

  it('poller isolates per-intent throws, releases lease on not_found, notifies browser on disconnect, and stopPaymentPoller drains', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    const writtenNotices: string[] = [];
    vi.spyOn(noticesModule, 'writeBrowserNotice').mockImplementation(async (_session, _id, eventJson) => {
      writtenNotices.push(eventJson);
    });

    // Poller not_found releases site lease and tells the browser which payment app declined.
    await startPaymentIntent(makeContext('req-nf'), sampleFacts(), sampleSurface(), hooks);
    pollAuthorization.mockResolvedValueOnce(paymentProviderFailure('approve', 'not_found', 'NOT_FOUND'));
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(await getDb().get('SELECT state FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toBeUndefined();
    expect(writtenNotices.map((c) => JSON.parse(c) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ status: 'payment_declined', provider: 'Link', reason: 'not_found' }),
    );

    // Per-intent throw does not prevent poller from finishing cleanly.
    await new SiteLeaseStore(getDb()).acquire(job.id, 'https://shop.example/', 'assistant');
    await startPaymentIntent(makeContext('req-iso'), sampleFacts(), sampleSurface(), hooks);
    pollAuthorization.mockRejectedValueOnce(new Error('transient provider crash'));
    await expect(pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit)).resolves.toBeUndefined();

    // Provider disconnect notifies browser container and releases lease even if cancel returns auth_refused.
    cancelAuthorization.mockResolvedValueOnce(paymentProviderFailure('revoke', 'auth_refused', 'NOT_AUTHENTICATED'));
    await notifyPaymentProviderDisconnected('link');
    expect(writtenNotices.some((c) => c.includes('"reason":"provider_disconnected"'))).toBe(true);
    expect(await getDb().get('SELECT state FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toBeUndefined();

    // stopPaymentPoller clears the background timer and prevents further scheduled ticks.
    vi.useFakeTimers();
    pollAuthorization.mockClear();
    startPaymentPoller(queue, hooks.enqueueCommit);
    await stopPaymentPoller();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollAuthorization).not.toHaveBeenCalled();
  });

  it('hardens checkPaymentVerdictAlignment across live Haiku confirm verdicts, European totals, symbols, and unread totals', () => {
    const baseVerdict = {
      observed_action: 'pay_or_charge' as const,
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'confirm' as const,
      reason: 'Checkout matches declared merchant and total.',
      recurring_terms_visible: false,
    };

    expect(checkPaymentVerdictAlignment(undefined, { currency: 'USD', totalMinor: 2499 })).toMatchObject({
      ok: false,
      reason: 'judge_unavailable',
    });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '€1.234,50', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 123_450 },
      ),
    ).toEqual({ ok: true, totalVerified: true });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '€1.234,51', visible_currency: 'EUR' },
        { currency: 'EUR', totalMinor: 123_450 },
      ),
    ).toMatchObject({ ok: false, reason: 'total_increased' });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '$1,234.50.', visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 123_450 },
      ),
    ).toEqual({ ok: true, totalVerified: true });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '₦50,860', visible_currency: 'NGN' },
        { currency: 'NGN', totalMinor: 5_086_000 },
      ),
    ).toEqual({ ok: true, totalVerified: true });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '£24.99', visible_currency: null },
        { currency: 'USD', totalMinor: 2499 },
      ),
    ).toMatchObject({ ok: false, reason: 'currency_drift' });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: 'TBD at checkout', visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 2499 },
      ),
    ).toEqual({ ok: true, totalVerified: false });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: null, visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 2772 },
      ),
    ).toEqual({ ok: true, totalVerified: false });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '   ', visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 2772 },
      ),
    ).toEqual({ ok: true, totalVerified: false });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '$27.72', visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 2772 },
      ),
    ).toEqual({ ok: true, totalVerified: true });
    expect(
      checkPaymentVerdictAlignment(
        { ...baseVerdict, visible_total: '$27.73', visible_currency: 'USD' },
        { currency: 'USD', totalMinor: 2772 },
      ),
    ).toMatchObject({ ok: false, reason: 'total_increased' });
  });

  it('does not recreate an unconfirmed hold after principal settles not_placed when provider cancel returns already_terminal', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks } = makeHooks();

    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    await intentStore.claimCreating({
      id: 'intent-settled-not-placed',
      jobId: job.id,
      requestId: 'req-settled-not-placed',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(sampleSurface()),
    });
    await intentStore.finishCreate('intent-settled-not-placed', {
      outcome: 'created',
      externalRequestId: 'sr_settled_np',
      status: 'approved',
    });
    await intentStore.claimIssuing('intent-settled-not-placed');
    await intentStore.markCommitting('intent-settled-not-placed');
    await intentStore.markUnconfirmed('intent-settled-not-placed');

    // Remote cancel returns already_terminal and poll cannot confirm cancellation (e.g. still approved).
    cancelAuthorization.mockResolvedValueOnce({ ok: true, status: 'already_terminal' });
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved' });

    await reconcilePaymentIntentOutcome('intent-settled-not-placed', 'not_placed', db, queue);

    const afterReconcile = await intentStore.get('intent-settled-not-placed');
    expect(afterReconcile?.state).toBe('revoking');
    expect(afterReconcile?.abort_reason).toBe('reconciled_not_placed');
    expect(await intentStore.hasUnconfirmedOnSite('shop.example')).toBe(false);

    // Retry payment at the same site must NOT hit waiting_on_earlier.
    const retry = await startPaymentIntent(makeContext('req-retry-site'), sampleFacts(), sampleSurface(), hooks);
    expect(retry).toMatchObject({ status: 'awaiting_external_approval', site: 'shop.example' });

    // Once the provider later reports the old authorization expired, the sweeper finishes cleanup to aborted.
    cancelAuthorization.mockResolvedValueOnce({ ok: true, status: 'already_terminal' });
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'expired' });
    await sweepBrowserPaymentIntents(queue);
    expect((await intentStore.get('intent-settled-not-placed'))?.state).toBe('aborted');
  });

  it('retries bound approved_ready intents on normal poll ticks after a failed enqueueCommit', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization } = makeExternalProvider();
    useProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();

    await startPaymentIntent(makeContext('req-enqueue-retry'), sampleFacts(), sampleSurface(), hooks);
    const intent = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    expect(intent).toBeDefined();

    // First approval poll binds authority_id in DB, then enqueueCommit throws transiently.
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved' });
    enqueueCommit.mockRejectedValueOnce(new Error('transient queue failure'));
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);

    const bound = await new PaymentIntentStore(getDb()).get(intent!.id);
    expect(bound?.state).toBe('approved_ready');
    expect(bound?.authority_id).toBe(intent!.id);
    expect(enqueueCommit).toHaveBeenCalledTimes(1);

    // Next normal poll tick must retry enqueueCommit for the bound approved_ready row without a host restart.
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(enqueueCommit).toHaveBeenCalledTimes(2);
    expect(enqueueCommit).toHaveBeenLastCalledWith(queue, intent!.id);
  });

  it('refuses watch booking claim when recurring payment terms are present', async () => {
    const db = getDb();
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES ('watch-rec-1', ?, 'shop.example', 'https://shop.example/checkout', ?, 'wake_to_book', 'appr-w1', ?, 'armed', ?, ?, ?)`,
      job.id,
      JSON.stringify({ until: new Date(Date.now() + 86_400_000).toISOString(), windows: [] }),
      now,
      now,
      now,
      now,
    );

    const claimed = await db.transaction(() =>
      claimWatchBookingInTx(db, {
        errandId: job.id,
        watchId: 'watch-rec-1',
        attemptId: 'att-rec-1',
        requestId: 'req-rec-1',
        expectedSite: 'shop.example',
        recurring: { interval: 'month', intervalCount: 1 },
      }),
    );
    expect(claimed).toBe(false);
    const row = await db.get('SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?', 'watch-rec-1');
    expect(row).toBeUndefined();
  });

  it('does not use a shared frame URL containing the attempt/provider ID to pick a receipt when the frame lists multiple orders', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider } = makeExternalProvider({
      issueCredential: vi.fn(async () => ({
        ok: true as const,
        credential: {
          kind: 'steering_token' as const,
          protocol: 'link_pay_token' as const,
          token: 'lpt_test_123',
        },
      })),
    });
    useProvider(provider);

    const db = getDb();
    const intentStore = new PaymentIntentStore(db);
    const navMod = await import('./navigation-guard.js');
    const submitMod = await import('./payment-submit.js');
    const privacyMod = await import('./page-privacy.js');
    const holdMod = await import('./submission-hold.js');
    const settlingMod = await import('./vendor/settling.js');

    const guardSpy = vi.spyOn(navMod, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async (_policy: unknown, fn: () => Promise<void>) => fn(),
    } as unknown as Awaited<ReturnType<typeof navMod.ensureLeanNavigationGuard>>);
    const lptSpy = vi.spyOn(submitMod, 'injectSteeringToken').mockResolvedValue({ status: 'exchanged' });
    const settleSecretsSpy = vi.spyOn(submitMod, 'settleFilledPaymentSecrets').mockResolvedValue(true);
    const secretsSpy = vi.spyOn(privacyMod, 'registerPagePaymentSecrets').mockResolvedValue(['lpt_test_123']);
    const holdSpy = vi.spyOn(holdMod, 'holdOnPaymentDestinations').mockResolvedValue(() => undefined);
    const settleActionSpy = vi.spyOn(settlingMod, 'settleAfterAction').mockImplementation((async (
      _p: unknown,
      action: () => Promise<unknown>,
    ) => {
      await action();
      return undefined;
    }) as never);

    try {
      const runCommitWithPostText = async (
        intentId: string,
        extId: string,
        postUrl: string,
        postText: string,
      ): Promise<Record<string, unknown>> => {
        const facts = sampleFacts({ totalMinor: 2499 });
        const surface = {
          kind: 'steering_token' as const,
          protocol: 'link_pay_token' as const,
          merchantAccountId: 'acct_123',
          checkoutOrigin: 'https://shop.example',
          checkoutSite: 'shop.example',
          frameId: 'frame-1',
          loaderId: 'loader-1',
          frameUrl: 'https://shop.example/checkout',
          origin: 'https://shop.example',
          inputBackendNodeId: 42,
        };
        await intentStore.claimCreating({
          id: intentId,
          jobId: job.id,
          requestId: `req-${intentId}`,
          site: 'shop.example',
          providerId: 'link',
          instrumentKind: 'steering_token',
          factsJson: JSON.stringify(facts),
          boundsJson: '{}',
          surfaceJson: JSON.stringify(surface),
        });
        await intentStore.finishCreate(intentId, {
          outcome: 'created',
          externalRequestId: extId,
          status: 'approved',
        });
        const intent = (await intentStore.get(intentId))!;

        let pressed = false;
        let docToken: string | undefined;
        const mainFrame = {
          url: () => (pressed ? postUrl : 'https://shop.example/checkout'),
          isDetached: () => false,
          parentFrame: () => null,
          evaluate: async (script: string) => {
            const match = /const stampToken = ("[^"]+"|null);/u.exec(script);
            const stamped = match && match[1] !== 'null' ? (JSON.parse(match[1]) as string) : null;
            if (stamped && !pressed) docToken = stamped;
            return {
              address: pressed ? postUrl : 'https://shop.example/checkout',
              text: pressed ? postText : 'Checkout\nTotal: $24.99',
              refs: [],
              hasCompleteOrderButton: false,
              ...(pressed ? {} : docToken ? { documentToken: docToken } : {}),
            };
          },
          getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
        };
        const fakePage = {
          url: () => (pressed ? postUrl : 'https://shop.example/checkout'),
          isClosed: () => false,
          frames: () => [mainFrame],
          on: () => undefined,
          once: () => undefined,
        } as unknown as Parameters<typeof executeProviderPaymentCommit>[1];
        const fakePress = {
          evaluate: async () => true,
          isEnabled: async () => true,
          click: vi.fn(async () => {
            pressed = true;
          }),
          dispose: vi.fn(async () => undefined),
        };
        const ctx: BrowserExecutionContext = {
          ...makeContext(`req-${intentId}`),
          remaining: () => 2_000,
        };
        return executeProviderPaymentCommit(ctx, fakePage, intent, {
          verifyCheckout: async () => ({
            ok: true,
            press: fakePress as never,
            surface,
            digest: {
              navigationEpoch: 1,
              documentLoaderId: 'loader-1',
              frameUrl: 'https://shop.example/checkout',
              tag: 'button',
              role: 'button',
              accessibleName: 'Pay',
              href: '',
              formAction: '',
              textContentHash: 'h',
              box: { x: 0, y: 0, width: 100, height: 40 },
              digest: 'd',
            },
          }),
        });
      };

      // 1. Frame URL carries the provider ID, but frame lists TWO orders and neither recordText binds to the attempt -> must NOT pick ORD-OLD-11111.
      const ambiguous = await runCommitWithPostText(
        'pi-multi-url-1',
        'sr_multi_url_1',
        'https://shop.example/orders?ref=sr_multi_url_1',
        'Order confirmed\n\nOrder #ORD-OLD-11111\n\nOrder #ORD-NEW-22222',
      );
      expect(ambiguous).toMatchObject({ status: 'unconfirmed', attempt_id: 'pi-multi-url-1' });

      // Clear unknown hold before second scenario.
      await db.run(
        "UPDATE gws_ea_browser_errands SET effect_state = 'none', effect_attempt_id = NULL WHERE id = ?",
        job.id,
      );
      await db.run("UPDATE gws_ea_browser_payment_intents SET state = 'aborted' WHERE id = 'pi-multi-url-1'");

      // 2. Same multi-order URL, but the SECOND receipt's own recordText carries the provider ID -> selects ORD-NEW-33333, never ORD-OLD-11111.
      const bound = await runCommitWithPostText(
        'pi-multi-url-2',
        'sr_multi_url_2',
        'https://shop.example/orders?ref=sr_multi_url_2',
        'Order confirmed\n\nOrder #ORD-OLD-11111\n\nOrder #ORD-NEW-33333\nRef: sr_multi_url_2',
      );
      expect(bound).toMatchObject({ status: 'placed', order_number: 'ORD-NEW-33333' });
    } finally {
      guardSpy.mockRestore();
      lptSpy.mockRestore();
      settleSecretsSpy.mockRestore();
      secretsSpy.mockRestore();
      holdSpy.mockRestore();
      settleActionSpy.mockRestore();
    }
  });

  it.each([
    {
      kind: 'card' as const,
      credential: { kind: 'card' as const, pan: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2030 },
      surface: sampleSurface(),
    },
    {
      kind: 'steering_token' as const,
      credential: { kind: 'steering_token' as const, protocol: 'link_pay_token' as const, token: 'lpt_test_123' },
      surface: {
        kind: 'steering_token' as const,
        protocol: 'link_pay_token' as const,
        merchantAccountId: 'acct_123',
        checkoutOrigin: 'https://shop.example',
        checkoutSite: 'shop.example',
        frameId: 'frame-1',
        loaderId: 'loader-1',
        frameUrl: 'https://shop.example/checkout',
        origin: 'https://shop.example',
        inputBackendNodeId: 42,
      },
    },
  ])('withdraws a $kind payment whose page could not be held, before its commit is claimed', async (payment) => {
    const { surface } = payment;
    registerPaymentOrchestratorHandlers(() => makeFakeQueue());
    const { provider } = makeExternalProvider({
      issueCredential: vi.fn(async () => ({
        ok: true as const,
        credential: payment.credential,
      })),
    });
    useProvider(provider);
    const intentStore = new PaymentIntentStore(getDb());
    await intentStore.claimCreating({
      id: 'intent-unheld',
      jobId: job.id,
      requestId: 'req-unheld',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: payment.kind,
      factsJson: JSON.stringify(sampleFacts({ totalMinor: 2499 })),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(surface),
    });
    await intentStore.finishCreate('intent-unheld', {
      outcome: 'created',
      externalRequestId: 'sr_unheld',
      status: 'approved',
    });
    const navMod = await import('./navigation-guard.js');
    const privacyMod = await import('./page-privacy.js');
    const submitMod = await import('./payment-submit.js');
    let stateWhenHeld: string | undefined;
    const registered = vi.spyOn(privacyMod, 'registerPagePaymentSecrets').mockResolvedValue([]);
    const spies = [
      vi.spyOn(navMod, 'ensureLeanNavigationGuard').mockResolvedValue({
        holdSubmissions: async () => {
          stateWhenHeld = (await intentStore.get('intent-unheld'))?.state;
          throw new Error('A frame of this page cannot be limited');
        },
      } as unknown as Awaited<ReturnType<typeof navMod.ensureLeanNavigationGuard>>),
      registered,
      vi.spyOn(submitMod, 'settleFilledPaymentSecrets').mockResolvedValue(true),
    ];
    const page = {
      url: () => 'https://shop.example/checkout',
      isClosed: () => false,
      frames: () => [],
      on: () => undefined,
      once: () => undefined,
    } as unknown as Parameters<typeof executeProviderPaymentCommit>[1];
    try {
      await expect(
        executeProviderPaymentCommit(makeContext('req-unheld'), page, (await intentStore.get('intent-unheld'))!, {
          verifyCheckout: async () => ({
            ok: true,
            press: { evaluate: async () => true, dispose: async () => undefined } as never,
            surface,
            digest: {} as never,
          }),
        }),
      ).rejects.toThrow('cannot be limited');
      expect(registered).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(stateWhenHeld).toBe('issuing');
    expect((await intentStore.get('intent-unheld'))?.state).toBe('aborted');
  });

  it.each([
    { fill: 'changed' as const, reason: 'fill_failed' },
    { fill: 'focus_hijacked' as const, reason: 'focus_hijacked' },
    { fill: 'throws' as const, reason: 'pre_press_error' },
  ])('records a payment never pressed ($reason) before its page is cleared or closed', async ({ fill, reason }) => {
    const surface = sampleSurface();
    registerPaymentOrchestratorHandlers(() => makeFakeQueue());
    const { provider } = makeExternalProvider({
      issueCredential: vi.fn(async () => ({
        ok: true as const,
        credential: { kind: 'card' as const, pan: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2030 },
      })),
    });
    useProvider(provider);
    const db = getDb();
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES ('watch-np', ?, 'shop.example', 'https://shop.example/checkout', ?, 'wake_to_book', 'appr-np', ?, 'armed', ?, ?, ?)`,
      job.id,
      JSON.stringify({ until: new Date(Date.now() + 86_400_000).toISOString(), windows: [] }),
      now,
      now,
      now,
      now,
    );
    const intentStore = new PaymentIntentStore(db);
    await intentStore.claimCreating({
      id: 'intent-np',
      jobId: job.id,
      requestId: 'req-np',
      site: 'shop.example',
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts({ totalMinor: 2499, watchId: 'watch-np' })),
      boundsJson: '{}',
      surfaceJson: JSON.stringify(surface),
    });
    await intentStore.finishCreate('intent-np', {
      outcome: 'created',
      externalRequestId: 'sr_np',
      status: 'approved',
    });
    const navMod = await import('./navigation-guard.js');
    const privacyMod = await import('./page-privacy.js');
    const submitMod = await import('./payment-submit.js');
    const statesWhenCleaned: Array<readonly [string | undefined, string | undefined]> = [];
    const clean = async (): Promise<void> => {
      const claim = await db.get<{ state: string }>(
        "SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = 'watch-np'",
      );
      statesWhenCleaned.push([(await intentStore.get('intent-np'))?.state, claim?.state]);
    };
    const spies = [
      vi.spyOn(navMod, 'ensureLeanNavigationGuard').mockResolvedValue({
        holdSubmissions: async () => undefined,
        allowSubmissions: () => undefined,
      } as unknown as Awaited<ReturnType<typeof navMod.ensureLeanNavigationGuard>>),
      vi.spyOn(privacyMod, 'registerPagePaymentSecrets').mockResolvedValue(['4242424242424242']),
      vi.spyOn(submitMod, 'fillNativePaymentGroup').mockImplementation(async () => {
        if (fill === 'throws') throw new Error('Target closed');
        return fill;
      }),
      vi.spyOn(submitMod, 'settleFilledPaymentSecrets').mockImplementation(async () => {
        await clean();
        return true;
      }),
    ];
    const page = {
      url: () => 'https://shop.example/checkout',
      isClosed: () => false,
      frames: () => [],
      on: () => undefined,
      once: () => undefined,
    } as unknown as Parameters<typeof executeProviderPaymentCommit>[1];
    const context = makeContext('req-np');
    Object.assign(context.runtime, { discardPage: clean });
    try {
      expect(
        await executeProviderPaymentCommit(context, page, (await intentStore.get('intent-np'))!, {
          verifyCheckout: async () => ({
            ok: true,
            press: { evaluate: async () => true, dispose: async () => undefined } as never,
            surface,
            digest: {} as never,
          }),
        }),
      ).toMatchObject({ status: 'not_placed', reason, repeat_safe: false });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(statesWhenCleaned.length).toBeGreaterThan(0);
    for (const states of statesWhenCleaned) expect(states).toEqual(['revoking', 'available']);
    expect((await intentStore.get('intent-np'))?.state).toBe('aborted');
  });

  it('notifies the principal when withdrawing a settled browser hold approval card fails or throws', async () => {
    const approvalsLifecycle = await import('../approvals/lifecycle.js');
    const withdrawSpy = vi
      .spyOn(approvalsLifecycle, 'finishApprovalWithdrawal')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('message deleted'));

    const delivered: Array<{ platformId: string; content: string }> = [];
    setDeliveryAdapter({
      deliver: vi.fn(async (_ch, platformId, _thread, _sender, content) => {
        delivered.push({ platformId, content });
        return 'dm-notice-1';
      }),
    });

    const baseApproval = {
      approval_id: 'appr-sh-1',
      request_id: 'req-sh-1',
      session_id: null,
      agent_group_id: 'browser',
      action: 'browser_settle_hold',
      payload: JSON.stringify({ errandId: job.id }),
      created_at: new Date().toISOString(),
      status: 'pending' as const,
      title: 'Confirm browser purchase outcome',
      question: 'Confirm whether this order went through.',
      options_json: '[]',
      approver_user_id: PRINCIPAL,
      expires_at: null,
      platform_message_id: null,
      channel_type: null,
      platform_id: null,
      instance: null,
    };

    try {
      await withdrawSettleHoldApprovals([
        { ...baseApproval, approval_id: 'appr-sh-ok' },
        { ...baseApproval, approval_id: 'appr-sh-false' },
        { ...baseApproval, approval_id: 'appr-sh-throw' },
      ]);

      expect(withdrawSpy).toHaveBeenCalledTimes(3);
      // Only the 2 failed withdrawals fall back to notifying the principal DM.
      expect(delivered).toHaveLength(2);
      for (const msg of delivered) {
        expect(msg.platformId).toBe('spaces/dm-principal');
        expect(msg.content).toContain('This browser hold has already been settled.');
      }
    } finally {
      withdrawSpy.mockRestore();
    }
  });
});
