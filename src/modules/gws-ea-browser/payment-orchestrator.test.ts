import fs from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { BrowserExecutionContext } from './actions.js';
import { PurchaseAuthorityStore } from './authority.js';
import { cancelBrowserJob, configureBrowserCancellation, readBrowserJob } from './cancel.js';
import { BrowserStore, type BrowserJob, type BrowserRequest } from './db.js';
import { GENERIC_FLOW_ID, type PurchaseFacts } from './fingerprint.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import {
  BROWSER_PAYMENT_STATUS_ACTION,
  buildAuthorizationRequest,
  pollExternalPaymentIntentsOnce,
  reconcilePaymentIntentOutcome,
  recoverBrowserPaymentIntents,
  registerPaymentOrchestratorHandlers,
  startPaymentIntent,
  sweepBrowserPaymentIntents,
  synthesizePaymentContext,
  validateActionHttpsUrl,
  type StartPaymentIntentHooks,
} from './payment-orchestrator.js';
import {
  listBrowserPaymentProviders,
  notifyPaymentProviderDisconnected,
  registerBrowserPaymentProvider,
  unregisterBrowserPaymentProvider,
  type BrowserPaymentProvider,
  type PaymentAuthorizationCreateResult,
  type PaymentAuthorizationPollResult,
  type PaymentCancelResult,
  type PaymentCredentialIssueResult,
} from './payment-provider.js';
import type { BoundPaymentSurface } from './payment-submit.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const PRINCIPAL = 'gchat:users/principal';

function sampleFacts(overrides: Partial<PurchaseFacts> = {}): PurchaseFacts {
  return {
    site: 'shop.example',
    flowId: GENERIC_FLOW_ID,
    origin: 'https://shop.example',
    account: 'guest',
    control: {
      label: 'Pay $24.99',
      locator: {
        role: 'button',
        name: 'Pay $24.99',
        ordinal: 0,
        count: 1,
        framePath: [],
        frameUrls: ['https://shop.example'],
      },
    },
    items: [],
    currency: 'USD',
    totalMinor: 2499,
    dueNowMinor: 2499,
    cardEnding: null,
    address: null,
    commitments: [{ kind: 'retail', terms: 'One-time purchase of $24.99', amountMinor: 2499 }],
    generic: {
      items: ['Ceramic Coffee Mug'],
      guest: true,
      contactEmail: 'buyer@example.com',
      payment: 'Link',
      paymentEntry: { kind: 'card_form', providerId: 'link' },
    },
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
      closeJob: vi.fn(async () => undefined),
      existingPageForJob: vi.fn(() => undefined),
    },
    interruptJob: vi.fn(async () => undefined),
    wakeWaiters: vi.fn(async () => undefined),
    enqueueInternal: vi.fn(async () => undefined),
  } as unknown as BrowserQueue;
}

function clearProviders(): void {
  for (const p of listBrowserPaymentProviders()) unregisterBrowserPaymentProvider(p.id);
}

describe('payment-orchestrator', () => {
  let session: Session;
  let job: BrowserJob;
  let sentCards: Array<{ platformId: string; content: string }>;

  beforeEach(async () => {
    clearProviders();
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
    setDeliveryAdapter({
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
    await new SiteLeaseStore(db).acquire(job.id, 'https://shop.example/');
  });

  afterEach(async () => {
    clearProviders();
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

  function makeExternalProvider(overrides: Partial<BrowserPaymentProvider> = {}): {
    provider: BrowserPaymentProvider;
    createAuthorization: ReturnType<typeof vi.fn>;
    pollAuthorization: ReturnType<typeof vi.fn>;
    issueCredential: ReturnType<typeof vi.fn>;
    cancelAuthorization: ReturnType<typeof vi.fn>;
    findOrphanAuthorization: ReturnType<typeof vi.fn>;
  } {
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
    const issueCredential = vi.fn(async (): Promise<PaymentCredentialIssueResult> => ({
      ok: false,
      reason: 'unavailable',
      message: 'unused in unit test',
    }));
    const cancelAuthorization = vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' }));
    const findOrphanAuthorization = vi.fn(async () => undefined);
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
    registerBrowserPaymentProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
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
      options: Array<{ label: string; value: string }>;
      question: string;
    };
    expect(cardPayload.question).toContain('https://app.link.com/approve/sr_123');
    expect(cardPayload.options).toHaveLength(1);
    expect(cardPayload.options[0].value).toBe('reject');

    // Checkout hold and job view reflect awaiting_principal while waiting.
    expect(await new BrowserStore(getDb()).hasCheckoutPageHold(job.id)).toBe(true);
    const view = await readBrowserJob(job.thread_id);
    expect(view?.state).toBe('awaiting_principal');

    // External approval arrives via poll -> promotes to approved_ready, creates SpendingAuthority, enqueues commit.
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved' });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);

    const intentStore = new PaymentIntentStore(getDb());
    const intents = await getDb().all<{ id: string; state: string; authority_id: string | null }>(
      'SELECT id,state,authority_id FROM gws_ea_browser_payment_intents WHERE job_id = ?',
      job.id,
    );
    expect(intents).toHaveLength(1);
    expect(intents[0].state).toBe('approved_ready');
    expect(intents[0].authority_id).toBeTruthy();

    const authority = await new PurchaseAuthorityStore(getDb()).get(intents[0].authority_id!);
    expect(authority?.state).toBe('live');
    expect(authority?.payment_intent_id).toBe(intents[0].id);
    expect(enqueueCommit).toHaveBeenCalledWith(queue, intents[0].authority_id);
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
    registerBrowserPaymentProvider(provider);
    const { hooks, executeAuthorizedPurchase } = makeHooks();

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
    expect(answer).toEqual({ status: 'placed', order_number: 'ORD-1' });
    expect(sentCards).toHaveLength(0);
    expect(executeAuthorizedPurchase).toHaveBeenCalledTimes(1);
  });

  it('requires_action updates DM card for auto_resume and revokes non-resumable actions', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    registerBrowserPaymentProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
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

    // Non-resumable next_action revokes the authorization and cancels it in provider.
    pollAuthorization.mockResolvedValueOnce({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'recreate_required',
        displayMessage: 'Add a funding source and try again',
        actionUrl: 'https://app.link.com/add-funding',
        resolution: 'create_new_spend_request',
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

  it('host_card provider delegates to PURCHASE_APPROVAL and is never polled externally', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const pollAuthorization = vi.fn();
    registerBrowserPaymentProvider({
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

    const answer = await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
    expect(answer).toEqual({ status: 'awaiting_principal', repeat_safe: false });
    expect(requestHostCardApproval).toHaveBeenCalledTimes(1);

    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(pollAuthorization).not.toHaveBeenCalled();
  });

  it('principal Cancel button race beats late poller approval and revokes in provider', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, pollAuthorization, cancelAuthorization } = makeExternalProvider();
    registerBrowserPaymentProvider(provider);
    const { hooks, enqueueCommit } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
    const approvalRow = await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ?',
      BROWSER_PAYMENT_STATUS_ACTION,
    );
    expect(approvalRow?.approval_id).toBeTruthy();

    // Principal taps Cancel payment -> revokes in provider and moves to aborted.
    await handleApprovalsResponse({
      questionId: approvalRow!.approval_id,
      value: 'reject',
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_123', { reason: 'normal' });

    // Late poller approval must do nothing.
    pollAuthorization.mockResolvedValueOnce({ ok: true, status: 'approved' });
    await pollExternalPaymentIntentsOnce(queue, hooks.enqueueCommit);
    expect(enqueueCommit).not.toHaveBeenCalled();
    expect(await new PurchaseAuthorityStore(getDb()).liveForJob(job.id)).toBeUndefined();
  });

  it('revoking outbox retries on sweeper until provider confirms cancellation', async () => {
    const queue = makeFakeQueue();
    registerPaymentOrchestratorHandlers(() => queue);
    const { provider, cancelAuthorization } = makeExternalProvider();
    cancelAuthorization
      .mockResolvedValueOnce({ ok: false, reason: 'error', message: 'network timeout' })
      .mockResolvedValueOnce({ ok: true, status: 'cancelled' });
    registerBrowserPaymentProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext(), sampleFacts(), {}, sampleSurface(), hooks);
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
    findOrphanAuthorization.mockResolvedValueOnce('sr_orphan_99');
    registerBrowserPaymentProvider(provider);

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
    registerBrowserPaymentProvider(provider);
    const { hooks } = makeHooks();

    await startPaymentIntent(makeContext('req-disc'), sampleFacts(), {}, sampleSurface(), hooks);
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
});
