import fs from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), `nanoclaw-browser-outcome-${process.pid}`) };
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
import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import {
  registerBrowserPaymentProvider,
  type BrowserPaymentProvider,
  type PaymentCancelResult,
} from './payment-provider.js';
import { PAYMENT_FLOW_ID, type PaymentFacts } from './payment-types.js';
import { recordPurchaseOutcome } from './purchase-outcome.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const PRINCIPAL = 'gchat:users/principal';
const SITE = 'pottery.example';

function sampleFacts(site = SITE): PaymentFacts {
  return {
    flowId: PAYMENT_FLOW_ID,
    site,
    origin: `https://${site}`,
    merchant: 'Pottery Studio',
    controlLabel: 'Place order',
    items: ['Stoneware Bowl'],
    currency: 'USD',
    totalMinor: 4200,
    dueNowMinor: 4200,
    paymentEntry: { kind: 'card_form', providerId: 'link' },
  };
}

function makeFakeQueue(): BrowserQueue {
  const db = getDb();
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

describe('purchase-outcome reconciliation', () => {
  let mainSession: Session;
  let delegateSession: Session;
  let otherSession: Session;
  let errandId: string;
  let cancelAuthorization: ReturnType<typeof vi.fn<BrowserPaymentProvider['cancelAuthorization']>>;
  let disposeProvider: (() => void) | undefined;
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
    for (const id of ['main', 'browser', 'assistant-b', 'other']) {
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
    await ensureContainerConfig('assistant-b');
    await updateContainerConfigJson('assistant-b', 'capabilities', ['browser-delegate']);
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Alex', created_at: now });
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'dm-principal',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(PRINCIPAL, now);
    previousAdapter = setDeliveryAdapter({ deliver: vi.fn(async () => 'msg-1') });

    mainSession = (await resolveSession('main', 'dm-principal', null, 'agent-shared')).session;
    delegateSession = (await resolveSystemSession('assistant-b', 'system:test:delegate')).session;
    otherSession = (await resolveSystemSession('other', 'system:test:other')).session;

    cancelAuthorization = vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' }));
    const provider: BrowserPaymentProvider = {
      id: 'link',
      displayName: 'Link',
      approvalMode: 'external',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization: vi.fn(),
      pollAuthorization: vi.fn(),
      issueCredential: vi.fn(),
      cancelAuthorization,
    };
    disposeProvider = registerBrowserPaymentProvider(provider);

    const browserSession = (await resolveSystemSession('browser', 'system:browser:errand-outcome')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-outcome',
      threadId: 'system:browser:errand-outcome',
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Order ceramic bowl',
      goal: 'Buy the stoneware bowl',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 10_000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });
    if (!created.ok) throw new Error(created.message);
    errandId = created.errand.id;
  });

  afterEach(async () => {
    disposeProvider?.();
    disposeProvider = undefined;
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

  async function seedUnconfirmedIntent(id: string, targetErrandId = errandId): Promise<void> {
    const db = getDb();
    const store = new PaymentIntentStore(db);
    await store.claimCreating({
      id,
      jobId: targetErrandId,
      requestId: `req-${id}`,
      site: SITE,
      providerId: 'link',
      instrumentKind: 'card',
      factsJson: JSON.stringify(sampleFacts()),
      boundsJson: '{}',
      surfaceJson: '{}',
    });
    await store.finishCreate(id, {
      outcome: 'created',
      externalRequestId: `sr_${id}`,
      status: 'approved',
    });
    await store.claimIssuing(id);
    await store.markCommitting(id);
    await store.markUnconfirmed(id);
    await new ErrandControlCoordinator(db).markEffectUnknown(targetErrandId, 'payment_unconfirmed', { intentId: id });
  }

  it('reconciles unconfirmed payment as placed from email proof and confirms errand effect_state', async () => {
    await seedUnconfirmedIntent('intent-placed');
    const queue = makeFakeQueue();
    const res = await recordPurchaseOutcome(
      { thread: 'system:browser:errand-outcome', attempt_id: 'intent-placed', outcome: 'placed', source: 'email' },
      mainSession,
      () => queue,
    );
    expect(res).toEqual({
      status: 'recorded',
      thread: 'system:browser:errand-outcome',
      outcome: 'placed',
      source: 'email',
    });
    expect((await new PaymentIntentStore(getDb()).get('intent-placed'))?.state).toBe('committed');
    expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.effect_state).toBe('confirmed');
    expect(cancelAuthorization).not.toHaveBeenCalled();

    // Idempotent replay returns already_recorded.
    const replay = await recordPurchaseOutcome(
      { thread: 'system:browser:errand-outcome', attempt_id: 'intent-placed', outcome: 'placed', source: 'email' },
      mainSession,
      () => queue,
    );
    expect(replay).toMatchObject({ status: 'already_recorded', outcome: 'placed' });
  });

  it('reconciles unconfirmed payment as not_placed, revokes remote Link request, and clears unknown effect', async () => {
    await seedUnconfirmedIntent('intent-not-placed');
    const queue = makeFakeQueue();
    const res = await recordPurchaseOutcome(
      {
        thread: 'system:browser:errand-outcome',
        attempt_id: 'intent-not-placed',
        outcome: 'not_placed',
        source: 'principal',
      },
      mainSession,
      () => queue,
    );
    expect(res).toEqual({
      status: 'recorded',
      thread: 'system:browser:errand-outcome',
      outcome: 'not_placed',
      source: 'principal',
    });
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_intent-not-placed', { reason: 'normal' });
    expect((await new PaymentIntentStore(getDb()).get('intent-not-placed'))?.state).toBe('aborted');
    expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.effect_state).toBe('none');

    // A later report that it actually placed stops the errand and raises possible_duplicate.
    const conflict = await recordPurchaseOutcome(
      {
        thread: 'system:browser:errand-outcome',
        attempt_id: 'intent-not-placed',
        outcome: 'placed',
        source: 'email',
      },
      mainSession,
      () => queue,
    );
    expect(conflict).toMatchObject({ status: 'possible_duplicate', thread: 'system:browser:errand-outcome' });
    expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.controller).toBe('cancelled');
  });

  it('enforces errand ownership while letting main reconcile an errand whose group lost browser access', async () => {
    const db = getDb();
    const delegateBrowserSession = (await resolveSystemSession('browser', 'system:browser:errand-delegate')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-delegate',
      threadId: 'system:browser:errand-delegate',
      browserSessionId: delegateBrowserSession.id,
      sourceAgentGroupId: 'assistant-b',
      isMainDelegator: false,
      title: 'Delegate lookup',
      goal: 'Check pottery stock',
      identityContext: 'guest',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    await seedUnconfirmedIntent('intent-delegate', created.errand.id);
    const queue = makeFakeQueue();

    // Unrelated group refused.
    await expect(
      recordPurchaseOutcome(
        {
          thread: 'system:browser:errand-delegate',
          attempt_id: 'intent-delegate',
          outcome: 'not_placed',
          source: 'principal',
        },
        otherSession,
        () => queue,
      ),
    ).rejects.toThrow(/browser errand of yours/u);

    // Main is refused while assistant-b still holds browser access.
    await expect(
      recordPurchaseOutcome(
        {
          thread: 'system:browser:errand-delegate',
          attempt_id: 'intent-delegate',
          outcome: 'not_placed',
          source: 'principal',
        },
        mainSession,
        () => queue,
      ),
    ).rejects.toThrow(/browser errand of yours/u);

    // Delegated group can reconcile its own errand directly.
    const ownSettled = await recordPurchaseOutcome(
      {
        thread: 'system:browser:errand-delegate',
        attempt_id: 'intent-delegate',
        outcome: 'not_placed',
        source: 'principal',
      },
      delegateSession,
      () => queue,
    );
    expect(ownSettled).toMatchObject({ status: 'recorded', outcome: 'not_placed' });

    // Once assistant-b loses browser-delegate capability, main can reconcile a second unconfirmed intent on its orphaned errand.
    await seedUnconfirmedIntent('intent-delegate-orphan', created.errand.id);
    await updateContainerConfigJson('assistant-b', 'capabilities', []);
    const settled = await recordPurchaseOutcome(
      {
        thread: 'system:browser:errand-delegate',
        attempt_id: 'intent-delegate-orphan',
        outcome: 'not_placed',
        source: 'principal',
      },
      mainSession,
      () => queue,
    );
    expect(settled).toMatchObject({ status: 'recorded', outcome: 'not_placed' });
  });

  it('rejects invalid outcome, source, and unknown attempt ids', async () => {
    const queue = makeFakeQueue();
    await expect(
      recordPurchaseOutcome(
        { thread: 'system:browser:errand-outcome', attempt_id: 'missing', outcome: 'placed', source: 'email' },
        mainSession,
        () => queue,
      ),
    ).rejects.toThrow(/No matching payment intent/u);
    await expect(
      recordPurchaseOutcome(
        { thread: 'system:browser:errand-outcome', attempt_id: 'x', outcome: 'maybe', source: 'email' },
        mainSession,
        () => queue,
      ),
    ).rejects.toThrow(/placed\|not_placed/u);
    await expect(
      recordPurchaseOutcome(
        { thread: 'system:browser:errand-outcome', attempt_id: 'x', outcome: 'placed', source: 'guess' },
        mainSession,
        () => queue,
      ),
    ).rejects.toThrow(/email\|principal/u);
  });
});
