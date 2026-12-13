import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import {
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
} from './migration.js';
import { OPERATIONAL_CODES } from './operational-codes.js';
import { derivePaymentIdempotencyKey, PaymentIntentStore, type ClaimCreatingInput } from './payment-intent-store.js';
import {
  getBrowserPaymentProvider,
  notifyPaymentProviderDisconnected,
  onPaymentProviderDisconnected,
  PAYMENT_PROVIDER_CAUSES,
  paymentProviderFailure,
  registerBrowserPaymentProvider,
  resolveActivePaymentProvider,
  type BrowserPaymentProvider,
} from './payment-provider.js';

let db: DbDriver;
let intentStore: PaymentIntentStore;
let disposeProvider: (() => void) | undefined;

function fakeProvider(overrides: Partial<BrowserPaymentProvider> & { readonly id: string }): BrowserPaymentProvider {
  return {
    displayName: overrides.displayName ?? overrides.id,
    approvalMode: overrides.approvalMode ?? 'external',
    supportedInstruments: overrides.supportedInstruments ?? ['card', 'steering_token'],
    steeringProtocols: overrides.steeringProtocols ?? ['link_pay_token'],
    isAvailable: overrides.isAvailable ?? (async () => ({ available: true })),
    createAuthorization:
      overrides.createAuthorization ??
      (async () => ({ ok: true, externalRequestId: 'sr_1', status: 'pending', approvalUrl: 'https://app.link.com/a' })),
    pollAuthorization: overrides.pollAuthorization ?? (async () => ({ ok: true, status: 'pending' })),
    issueCredential: overrides.issueCredential ?? (async () => paymentProviderFailure('issue', 'not_approved')),
    cancelAuthorization: overrides.cancelAuthorization ?? (async () => ({ ok: true, status: 'cancelled' })),
    ...overrides,
  };
}

function useProvider(provider: BrowserPaymentProvider): void {
  disposeProvider = registerBrowserPaymentProvider(provider);
}

async function seedJob(idSuffix: string): Promise<string> {
  const now = new Date().toISOString();
  const groupId = `group-${idSuffix}`;
  const sessionId = `session-${idSuffix}`;
  const jobId = `job-${idSuffix}`;
  await createAgentGroup({ id: groupId, name: groupId, folder: groupId, agent_provider: null, created_at: now });
  await createSession({
    id: sessionId,
    agent_group_id: groupId,
    messaging_group_id: null,
    thread_id: `thread-${idSuffix}`,
    agent_provider: 'claude',
    status: 'active',
    container_status: 'idle',
    last_active: now,
    created_at: now,
  });
  await db.run(
    `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    jobId,
    `thread-${idSuffix}`,
    sessionId,
    groupId,
    now,
    now,
  );
  return jobId;
}

function baseClaim(jobId: string, overrides: Partial<ClaimCreatingInput> = {}): ClaimCreatingInput {
  return {
    id: overrides.id ?? `pi-${Math.random().toString(36).slice(2, 10)}`,
    jobId,
    requestId: overrides.requestId ?? 'req-1',
    site: overrides.site ?? 'shop.example',
    providerId: overrides.providerId ?? 'link',
    instrumentKind: overrides.instrumentKind ?? 'card',
    factsJson: overrides.factsJson ?? JSON.stringify({ site: 'shop.example', totalMinor: 4200, currency: 'USD' }),
    boundsJson: overrides.boundsJson ?? '{}',
    surfaceJson: overrides.surfaceJson ?? JSON.stringify({ kind: 'card_form' }),
    changeText: overrides.changeText,
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString(),
  };
}

beforeEach(async () => {
  db = await initTestDb();
  await runMigrations(db);
  if (!(await db.hasTable('gws_ea_browser_site_leases'))) {
    await browserSiteLeasesMigration.up(db);
    await browserSiteLeasesProfileMigration.up(db);
  }
  if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
  if (!(await db.hasTable('gws_ea_browser_authorities'))) await browserPurchaseMigration.up(db);
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) await browserPaymentIntentsMigration.up(db);
  intentStore = new PaymentIntentStore(db);
});

afterEach(async () => {
  disposeProvider?.();
  disposeProvider = undefined;
  await closeDb();
});

describe('BrowserPaymentProvider registry', () => {
  it('returns none when no provider is registered or available', async () => {
    expect(await resolveActivePaymentProvider()).toEqual({ status: 'none' });
    useProvider(
      fakeProvider({
        id: 'offline-provider',
        isAvailable: async () => ({ available: false, reason: 'not_connected', message: 'not connected' }),
      }),
    );
    expect(await resolveActivePaymentProvider()).toEqual({ status: 'none' });
  });

  it('resolves the registered provider by its id, fails closed when its availability throws, and clears on dispose', async () => {
    const provider = fakeProvider({ id: 'provider-a' });
    const dispose = registerBrowserPaymentProvider(provider);
    disposeProvider = dispose;
    expect(await resolveActivePaymentProvider()).toEqual({ status: 'available', provider });
    expect(getBrowserPaymentProvider('provider-a')).toBe(provider);
    expect(getBrowserPaymentProvider('provider-b')).toBeUndefined();

    const replacement = fakeProvider({
      id: 'provider-b',
      isAvailable: async () => {
        throw new Error('availability check crashed');
      },
    });
    useProvider(replacement);
    dispose();
    expect(getBrowserPaymentProvider('provider-b')).toBe(replacement);
    expect(await resolveActivePaymentProvider()).toEqual({ status: 'none' });

    disposeProvider?.();
    expect(getBrowserPaymentProvider('provider-b')).toBeUndefined();
    expect(await resolveActivePaymentProvider()).toEqual({ status: 'none' });
  });

  it('marks only a not-yet-issued card, a timeout and a provider error retryable', () => {
    expect(PAYMENT_PROVIDER_CAUSES.filter((cause) => paymentProviderFailure('issue', cause).retryable)).toEqual([
      'provider_error',
      'timeout',
      'card_not_issued',
    ]);
    expect(paymentProviderFailure('approve', 'not_found', 'NOT_FOUND')).toEqual({
      ok: false,
      step: 'approve',
      cause: 'not_found',
      detail: 'NOT_FOUND',
      retryable: false,
    });
  });

  it('lets evidence keep every failure cause a provider answers with', () => {
    expect(PAYMENT_PROVIDER_CAUSES.filter((cause) => !OPERATIONAL_CODES.has(cause))).toEqual([]);
  });

  it('notifies disconnect listeners and supports unsubscribing', async () => {
    const seen: string[] = [];
    const unsubscribe = onPaymentProviderDisconnected((id) => {
      seen.push(id);
    });
    await notifyPaymentProviderDisconnected('link');
    unsubscribe();
    await notifyPaymentProviderDisconnected('link');
    expect(seen).toEqual(['link']);
  });
});

describe('PaymentIntentStore lifecycle & CAS transitions', () => {
  it('walks external card happy path creating -> awaiting_approval -> requires_action -> approved_ready -> issuing -> committing -> committed', async () => {
    const jobId = await seedJob('happy-ext');
    const claimed = await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-1' }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.intent.state).toBe('creating');
    expect(claimed.intent.attempt_seq).toBe(1);
    expect(claimed.intent.idempotency_key).toBe(derivePaymentIdempotencyKey(jobId, 'req-1', 1));

    const pending = await intentStore.finishCreate('pi-1', {
      outcome: 'created',
      externalRequestId: 'sr_123',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/123',
    });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    expect(pending.intent.state).toBe('awaiting_approval');
    expect(pending.intent.external_request_id).toBe('sr_123');

    const pollable = await intentStore.listPollableExternalIntents();
    expect(pollable.map((row) => row.id)).toEqual(['pi-1']);

    const stepped = await intentStore.applyVerificationStep(pending.intent, {
      providerExpiry: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(stepped).toMatchObject({ kind: 'waiting', intent: { state: 'requires_action' } });

    const promoted = await intentStore.promoteApproved('pi-1', { authorityId: 'auth-1' });
    expect(promoted?.state).toBe('approved_ready');
    expect(promoted?.authority_id).toBe('auth-1');

    const issuing = await intentStore.claimIssuing('pi-1');
    expect(issuing?.state).toBe('issuing');

    const committing = await intentStore.markCommitting('pi-1');
    expect(committing?.state).toBe('committing');

    const committed = await intentStore.markCommitted('pi-1');
    expect(committed?.state).toBe('committed');
  });

  it('handles immediate approved return from createAuthorization without sticking in creating', async () => {
    const jobId = await seedJob('immediate-approved');
    const claimed = await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-imm' }));
    expect(claimed.ok).toBe(true);

    const finished = await intentStore.finishCreate('pi-imm', {
      outcome: 'created',
      externalRequestId: 'sr_imm',
      status: 'approved',
    });
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.intent.state).toBe('approved_ready');
  });

  it('holds host_card intents in awaiting_approval with null external_request_id and excludes them from external polling', async () => {
    const jobId = await seedJob('host-card');
    const claimed = await intentStore.claimHostCardAwaitingApproval(
      baseClaim(jobId, { id: 'pi-hc', providerId: 'ramp' }),
    );
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.intent.state).toBe('awaiting_approval');
    expect(claimed.intent.approval_mode).toBe('host_card');
    expect(claimed.intent.external_request_id).toBeNull();

    // External poller must never pick up host_card rows.
    expect(await intentStore.listPollableExternalIntents()).toEqual([]);

    const promoted = await intentStore.promoteApproved('pi-hc', { authorityId: 'auth-hc' });
    expect(promoted?.state).toBe('approved_ready');

    const issuing = await intentStore.claimIssuing('pi-hc');
    expect(issuing?.state).toBe('issuing');

    const recorded = await intentStore.recordExternalRequestIdInIssuing('pi-hc', 'ramp_sr_1');
    expect(recorded?.external_request_id).toBe('ramp_sr_1');

    const committing = await intentStore.markCommitting('pi-hc');
    expect(committing?.state).toBe('committing');
    expect((await intentStore.markCommitted('pi-hc'))?.state).toBe('committed');
  });

  it('enforces one active intent per job while permitting drift replacements under the same request_id up to cap', async () => {
    const jobId = await seedJob('drift-replace');
    const first = await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-r1', requestId: 'req-same' }));
    expect(first.ok).toBe(true);

    // Concurrent second active intent for same job must fail.
    const dup = await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-r2', requestId: 'req-same' }));
    expect(dup).toEqual({ ok: false, reason: 'active_intent_exists', activeIntentId: 'pi-r1' });

    // Move first to revoking -> no longer in active partial unique index -> replacement under same requestId succeeds.
    await intentStore.finishCreate('pi-r1', { outcome: 'created', externalRequestId: 'sr_r1', status: 'pending' });
    await intentStore.abortToRevokingOrAborted('pi-r1', ['awaiting_approval'], 'checkout_drifted');

    const second = await intentStore.claimCreating(
      baseClaim(jobId, { id: 'pi-r2', requestId: 'req-same', changeText: 'Total rose from $42 to $45' }),
      { maxChangedReplacements: 2 },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.intent.attempt_seq).toBe(2);
    expect(second.intent.idempotency_key).not.toBe(derivePaymentIdempotencyKey(jobId, 'req-same', 1));
    expect(second.intent.idempotency_key).toBe(derivePaymentIdempotencyKey(jobId, 'req-same', 2));

    // Exceeding replacement cap fails cleanly.
    await intentStore.finishCreate('pi-r2', { outcome: 'created', externalRequestId: 'sr_r2', status: 'pending' });
    await intentStore.abortToRevokingOrAborted('pi-r2', ['awaiting_approval'], 'checkout_drifted');
    const third = await intentStore.claimCreating(
      baseClaim(jobId, { id: 'pi-r3', requestId: 'req-same', changeText: 'Total rose again' }),
      { maxChangedReplacements: 2 },
    );
    expect(third.ok).toBe(true);
    await intentStore.finishCreate('pi-r3', { outcome: 'created', externalRequestId: 'sr_r3', status: 'pending' });
    await intentStore.abortToRevokingOrAborted('pi-r3', ['awaiting_approval'], 'checkout_drifted');

    const fourth = await intentStore.claimCreating(
      baseClaim(jobId, { id: 'pi-r4', requestId: 'req-same', changeText: 'Too many changes' }),
      { maxChangedReplacements: 2 },
    );
    expect(fourth).toEqual({ ok: false, reason: 'change_cap_reached' });
  });

  it('rejects late poller promotion when intent-only cancel won the race, leaving the job live', async () => {
    const jobId = await seedJob('cancel-race');
    await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-race' }));
    await intentStore.finishCreate('pi-race', { outcome: 'created', externalRequestId: 'sr_race', status: 'pending' });

    const cancelled = await intentStore.requestIntentCancel('pi-race', 'principal_cancelled');
    expect(cancelled?.state).toBe('revoking');
    expect(cancelled?.cancel_requested).toBe(1);

    // Late poller tries to promote -> CAS must reject.
    expect(await intentStore.promoteApproved('pi-race', { authorityId: 'auth-late' })).toBeUndefined();

    // Job itself stays live for intent-only cancel.
    const job = await db.get<{ cancelled: number; cancel_requested: number }>(
      'SELECT cancelled, cancel_requested FROM gws_ea_browser_jobs WHERE id = ?',
      jobId,
    );
    expect(job).toEqual({ cancelled: 0, cancel_requested: 0 });

    // Sweeper confirms revocation -> aborted.
    const aborted = await intentStore.completeRevocation('pi-race');
    expect(aborted?.state).toBe('aborted');
  });

  it('cannot re-open a verification wait after cancellation during issuance', async () => {
    const jobId = await seedJob('cancel-issuing');
    await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-cancel-issuing' }));
    await intentStore.finishCreate('pi-cancel-issuing', {
      outcome: 'created',
      externalRequestId: 'sr_issuing',
      status: 'approved',
    });
    const issuing = await intentStore.claimIssuing('pi-cancel-issuing');
    expect(issuing?.state).toBe('issuing');
    await intentStore.requestIntentCancel(issuing!.id, 'principal_cancelled');
    expect(await intentStore.applyVerificationStep(issuing!)).toBeUndefined();
    expect(await intentStore.markCommittingInTx(issuing!.id)).toBe(false);
  });

  it('carries the original five-minute deadline across repeated missing cards and refuses a late commit', async () => {
    const jobId = await seedJob('repeat-issuing');
    const id = 'pi-repeat-issuing';
    await intentStore.claimCreating(baseClaim(jobId, { id }));
    await intentStore.finishCreate(id, { outcome: 'created', externalRequestId: 'sr_repeat', status: 'approved' });
    const start = new Date();
    const deadline = new Date(start.getTime() + 300_000);
    const first = await intentStore.claimIssuing(id);
    const waiting = await intentStore.applyVerificationStep(first!, { now: start });
    expect(waiting).toMatchObject({ kind: 'waiting', intent: { expires_at: deadline.toISOString() } });
    await intentStore.promoteApproved(id);
    const second = await intentStore.claimIssuing(id);
    const again = await intentStore.applyVerificationStep(second!, { now: new Date(start.getTime() + 240_000) });
    expect(again).toMatchObject({ kind: 'waiting', intent: { expires_at: deadline.toISOString() } });
    await intentStore.promoteApproved(id);
    await intentStore.claimIssuing(id);
    expect(await intentStore.markCommittingInTx(id, deadline)).toBe(false);
  });

  it('routes finishCreate to revoking when intent or job cancel arrived while createAuthorization was in flight', async () => {
    const jobId = await seedJob('inflight-create-cancel');
    await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-inflight' }));

    const requested = await intentStore.requestIntentCancel('pi-inflight', 'principal_cancelled');
    expect(requested?.state).toBe('creating');
    expect(requested?.cancel_requested).toBe(1);

    const finished = await intentStore.finishCreate('pi-inflight', {
      outcome: 'created',
      externalRequestId: 'sr_inflight',
      status: 'pending',
    });
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.intent.state).toBe('revoking');
    expect(finished.intent.external_request_id).toBe('sr_inflight');
  });

  it('reconciles unconfirmed intents to committed on placed and revoking on not_placed', async () => {
    const jobA = await seedJob('reconcile-placed');
    await intentStore.claimCreating(baseClaim(jobA, { id: 'pi-unc-a' }));
    await intentStore.finishCreate('pi-unc-a', { outcome: 'created', externalRequestId: 'sr_a', status: 'approved' });
    await intentStore.claimIssuing('pi-unc-a');
    await intentStore.markCommitting('pi-unc-a');
    await intentStore.markUnconfirmed('pi-unc-a');

    expect((await intentStore.reconcileUnconfirmed('pi-unc-a', 'placed'))?.state).toBe('committed');

    const jobB = await seedJob('reconcile-not-placed');
    await intentStore.claimCreating(baseClaim(jobB, { id: 'pi-unc-b' }));
    await intentStore.finishCreate('pi-unc-b', { outcome: 'created', externalRequestId: 'sr_b', status: 'approved' });
    await intentStore.claimIssuing('pi-unc-b');
    await intentStore.markCommitting('pi-unc-b');
    await intentStore.markUnconfirmed('pi-unc-b');

    const revoking = await intentStore.reconcileUnconfirmed('pi-unc-b', 'not_placed');
    expect(revoking?.state).toBe('revoking');
  });

  it('atomically revokes linked live SpendingAuthority and deletes pending commits when aborting approved_ready', async () => {
    const jobId = await seedJob('revoke-authority');
    await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-auth' }));
    await intentStore.finishCreate('pi-auth', { outcome: 'created', externalRequestId: 'sr_auth', status: 'approved' });

    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_authorities(
         id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at,payment_intent_id
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      'auth-linked',
      jobId,
      'checkout',
      'live',
      '{}',
      '{}',
      '[]',
      'att-linked',
      new Date(Date.now() + 60_000).toISOString(),
      now,
      'pi-auth',
    );
    await db.run('UPDATE gws_ea_browser_payment_intents SET authority_id = ? WHERE id = ?', 'auth-linked', 'pi-auth');
    await db.run('INSERT INTO gws_ea_browser_pending_commits(authority_id,generation) VALUES(?,0)', 'auth-linked');

    const cancelled = await intentStore.requestIntentCancel('pi-auth', 'provider_disconnected');
    expect(cancelled?.state).toBe('revoking');

    const authRow = await db.get<{ state: string }>(
      'SELECT state FROM gws_ea_browser_authorities WHERE id = ?',
      'auth-linked',
    );
    const pendingRow = await db.get<{ authority_id: string }>(
      'SELECT authority_id FROM gws_ea_browser_pending_commits WHERE authority_id = ?',
      'auth-linked',
    );
    expect(authRow?.state).toBe('revoked');
    expect(pendingRow).toBeUndefined();
  });

  it('rechecks expires_at in expiry aborts, guards attachStatusCard on active waiting states, and lists unpromoted approved_ready rows', async () => {
    const jobId = await seedJob('expiry-and-attach');
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 300_000).toISOString();
    await intentStore.claimCreating(baseClaim(jobId, { id: 'pi-ext', expiresAt: past }));
    await intentStore.finishCreate('pi-ext', {
      outcome: 'created',
      externalRequestId: 'sr_ext',
      status: 'requires_action',
      expiresAt: future,
    });
    // Expiry cutoff before the extended deadline must NOT abort the intent.
    expect(
      await intentStore.abortToRevokingOrAborted('pi-ext', ['awaiting_approval', 'requires_action'], 'expired', {
        requireExpiredBefore: new Date().toISOString(),
      }),
    ).toBeUndefined();
    expect((await intentStore.get('pi-ext'))?.state).toBe('requires_action');

    // Explicit cancellation ignores deadline and transitions to revoking.
    expect((await intentStore.requestIntentCancel('pi-ext', 'principal_cancelled'))?.state).toBe('revoking');
    // attachStatusCard refuses once the intent is revoking/aborted.
    expect(await intentStore.attachStatusCard('pi-ext', 'appr-late')).toBeUndefined();

    // Unpromoted external approved_ready row is discoverable for crash recovery.
    const job2 = await seedJob('approved-no-auth');
    await intentStore.claimCreating(baseClaim(job2, { id: 'pi-ready-no-auth' }));
    await intentStore.finishCreate('pi-ready-no-auth', {
      outcome: 'created',
      externalRequestId: 'sr_ready',
      status: 'approved',
    });
    const unpromoted = await intentStore.listApprovedReadyWithoutAuthority();
    expect(unpromoted.map((r) => r.id)).toEqual(['pi-ready-no-auth']);
  });
});
