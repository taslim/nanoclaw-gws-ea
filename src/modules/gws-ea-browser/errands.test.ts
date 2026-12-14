import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import '../gws-ea-profile/index.js';
import { BrowserStore } from './db.js';
import {
  ErrandControlCoordinator,
  validateBrowserErrandMandate,
  type BrowserErrandMandate,
  type CreateErrandInput,
} from './errands.js';
import {
  browserDisclosuresMigration,
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserLegacyCleanupMigration,
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
  browserWatchAddressMigration,
  browserWatchOverhaulMigration,
  browserWatchRegionMigration,
  browserWatchReleaseMigration,
  browserWatchesMigration,
} from './migration.js';

let db: DbDriver;
let coordinator: ErrandControlCoordinator;

async function seedGroupsAndSession(
  suffix: string,
  options: { readonly groupId?: string; readonly threadId?: string } = {},
): Promise<{ readonly groupId: string; readonly sessionId: string; readonly threadId: string }> {
  const now = new Date().toISOString();
  const groupId = options.groupId ?? `group-${suffix}`;
  const sessionId = `session-${suffix}`;
  const threadId = options.threadId ?? `system:a2a:${groupId}:errand-${suffix}`;
  await db.run(
    `INSERT OR IGNORE INTO agent_groups (id, name, folder, agent_provider, created_at)
     VALUES (?, ?, ?, NULL, ?)`,
    groupId,
    groupId,
    groupId,
    now,
  );
  await createSession({
    id: sessionId,
    agent_group_id: groupId,
    messaging_group_id: null,
    thread_id: threadId,
    agent_provider: 'claude',
    status: 'active',
    container_status: 'idle',
    last_active: now,
    created_at: now,
  });
  return { groupId, sessionId, threadId };
}

function baseMandate(overrides: Partial<BrowserErrandMandate> = {}): BrowserErrandMandate {
  return {
    spend: { mode: 'up_to', currency: 'USD', maxMinor: 10000 },
    effects: ['navigate', 'fill', 'choose', 'accept_terms', 'book', 'pay_via_pay_tool'],
    ...overrides,
  };
}

function baseCreate(
  seeded: { readonly groupId: string; readonly sessionId: string; readonly threadId: string },
  overrides: Partial<CreateErrandInput> = {},
): CreateErrandInput {
  return {
    id: `errand-${seeded.sessionId}`,
    threadId: seeded.threadId,
    browserSessionId: seeded.sessionId,
    sourceAgentGroupId: seeded.groupId,
    isMainDelegator: true,
    title: 'Book event tickets',
    goal: 'Check availability and prepare checkout',
    identityContext: 'assistant',
    mandate: baseMandate(),
    ...overrides,
  };
}

beforeEach(async () => {
  db = await initTestDb();
  await runMigrations(db);
  await browserSiteLeasesMigration.up(db);
  await browserSiteLeasesProfileMigration.up(db);
  await browserQueueMigration.up(db);
  await browserPurchaseMigration.up(db);
  await browserDisclosuresMigration.up(db);
  await browserWatchesMigration.up(db);
  await browserWatchReleaseMigration.up(db);
  await browserWatchRegionMigration.up(db);
  await browserWatchAddressMigration.up(db);
  await browserPaymentIntentsMigration.up(db);
  await browserErrandsMigration.up(db);
  await browserErrandFkRepointMigration.up(db);
  await browserWatchOverhaulMigration.up(db);
  await browserLegacyCleanupMigration.up(db);
  coordinator = new ErrandControlCoordinator(db);
});

afterEach(async () => {
  await closeDb();
});

describe('browserErrandsMigration', () => {
  it('backfills populated legacy browser jobs cleanly and passes foreign_key_check', async () => {
    await closeDb();
    db = await initTestDb();
    await runMigrations(db);
    await browserSiteLeasesMigration.up(db);
    await browserSiteLeasesProfileMigration.up(db);
    await browserQueueMigration.up(db);
    await browserPurchaseMigration.up(db);
    await browserPaymentIntentsMigration.up(db);

    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'research',
      name: 'research',
      folder: 'research',
      agent_provider: null,
      created_at: now,
    });
    await db.run(
      `UPDATE gws_ea_profile SET assistant_first_name = 'Juno', principal_first_name = 'Morgan', main_agent_group_id = 'main', updated_at = ? WHERE singleton = 1`,
      now,
    );
    await createSession({
      id: 'sess-active',
      agent_group_id: 'main',
      messaging_group_id: null,
      thread_id: 'system:a2a:main:legacy-1',
      agent_provider: 'claude',
      status: 'active',
      container_status: 'idle',
      last_active: now,
      created_at: now,
    });
    await createSession({
      id: 'sess-cancelled',
      agent_group_id: 'main',
      messaging_group_id: null,
      thread_id: 'system:a2a:main:legacy-2',
      agent_provider: 'claude',
      status: 'closed',
      container_status: 'idle',
      last_active: now,
      created_at: now,
    });
    await createSession({
      id: 'sess-research',
      agent_group_id: 'research',
      messaging_group_id: null,
      thread_id: 'system:a2a:research:legacy-3',
      agent_provider: 'claude',
      status: 'active',
      container_status: 'idle',
      last_active: now,
      created_at: now,
    });

    await db.run(
      `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, cancel_requested, created_at, updated_at)
       VALUES (?, ?, ?, 'main', 0, 1, ?, ?)`,
      'job-active',
      'system:a2a:main:legacy-1',
      'sess-active',
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
       VALUES (?, ?, ?, 'main', 1, ?, ?)`,
      'job-cancelled',
      'system:a2a:main:legacy-2',
      'sess-cancelled',
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
       VALUES (?, ?, ?, 'research', 0, ?, ?)`,
      'job-non-main',
      'system:a2a:research:legacy-3',
      'sess-research',
      now,
      now,
    );

    await browserErrandsMigration.up(db);

    const fkViolations = await db.all('PRAGMA foreign_key_check');
    expect(fkViolations).toEqual([]);

    const migrated = new ErrandControlCoordinator(db);
    const active = await migrated.getErrand('job-active');
    const cancelled = await migrated.getErrand('job-cancelled');
    const nonMain = await migrated.getErrand('job-non-main');
    expect(active).toMatchObject({
      id: 'job-active',
      thread_id: 'system:a2a:main:legacy-1',
      controller: 'agent',
      control_epoch: 1,
      effect_state: 'none',
      identity_context: 'principal',
      latest_facts_json: '{"cancel_requested":true}',
    });
    expect(cancelled).toMatchObject({
      id: 'job-cancelled',
      controller: 'cancelled',
    });
    expect(nonMain).toMatchObject({
      id: 'job-non-main',
      identity_context: 'assistant',
    });
  });
});

describe('ErrandControlCoordinator creation, validation, and ownership', () => {
  it('persists mandate, immutable identity_context, initial epoch, and audit event atomically', async () => {
    const seeded = await seedGroupsAndSession('create', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(seeded, { matterId: 'matter-1' }));

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.errand).toMatchObject({
      id: `errand-${seeded.sessionId}`,
      matter_id: 'matter-1',
      identity_context: 'assistant',
      controller: 'agent',
      control_epoch: 1,
      mandate_revision: 1,
      effect_state: 'none',
      private_mode: 0,
      principal_touched: 0,
      reconciliation_required: 0,
    });
    const events = await coordinator.listEvents(created.errand.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('errand_created');
  });

  it('rejects non-main delegator requests for principal context or up_to spend immediately at validation', async () => {
    const seeded = await seedGroupsAndSession('helper', { groupId: 'travel-helper' });

    const badContext = await coordinator.createErrand(
      baseCreate(seeded, {
        isMainDelegator: false,
        identityContext: 'principal',
        mandate: baseMandate({ spend: { mode: 'confirm_all' } }),
      }),
    );
    expect(badContext).toEqual({
      ok: false,
      code: 'forbidden_identity_context',
      message: expect.any(String),
    });

    const badSpend = await coordinator.createErrand(
      baseCreate(seeded, {
        isMainDelegator: false,
        identityContext: 'assistant',
        mandate: baseMandate({ spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 } }),
      }),
    );
    expect(badSpend).toEqual({
      ok: false,
      code: 'forbidden_spend_mode',
      message: expect.any(String),
    });

    const allowed = await coordinator.createErrand(
      baseCreate(seeded, {
        isMainDelegator: false,
        identityContext: 'assistant',
        mandate: baseMandate({ spend: { mode: 'confirm_all' } }),
      }),
    );
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;

    const widenSpend = await coordinator.amendMandate({
      errandId: allowed.errand.id,
      callerAgentGroupId: seeded.groupId,
      isMainDelegator: false,
      mandate: baseMandate({ spend: { mode: 'up_to', currency: 'USD', maxMinor: 2000 } }),
    });
    expect(widenSpend).toEqual({
      ok: false,
      code: 'forbidden_spend_mode',
      message: expect.any(String),
    });

    const wrongOwner = await coordinator.amendMandate({
      errandId: allowed.errand.id,
      callerAgentGroupId: 'other-group',
      isMainDelegator: false,
      mandate: baseMandate({ spend: { mode: 'none' } }),
    });
    expect(wrongOwner).toEqual({
      ok: false,
      code: 'forbidden_owner',
      message: expect.any(String),
    });

    const changeContext = await coordinator.amendMandate({
      errandId: allowed.errand.id,
      callerAgentGroupId: seeded.groupId,
      isMainDelegator: true,
      requestedIdentityContext: 'principal',
      mandate: baseMandate({ spend: { mode: 'confirm_all' } }),
    });
    expect(changeContext).toEqual({
      ok: false,
      code: 'immutable_identity_context',
      message: expect.any(String),
    });
  });

  it('rejects malformed mandates deterministically', () => {
    expect(
      validateBrowserErrandMandate({
        spend: { mode: 'up_to', currency: 'usd', maxMinor: -1 },
        effects: ['navigate'],
      }).ok,
    ).toBe(false);
    expect(
      validateBrowserErrandMandate({
        spend: { mode: 'none' },
        effects: [],
      }).ok,
    ).toBe(false);
  });
});

describe('ErrandControlCoordinator takeover, CAS admission, and unknown-effect retry lock', () => {
  it('enforces epoch fencing, drain gates, exclusive profile leases, and unknown-effect lock across false-negative reconciliation', async () => {
    const main = await seedGroupsAndSession('main-1', { groupId: 'main' });
    const sibling = await seedGroupsAndSession('main-2', { groupId: 'main' });

    const created = await coordinator.createErrand(baseCreate(main, { identityContext: 'principal' }));
    const sibCreated = await coordinator.createErrand(baseCreate(sibling, { identityContext: 'principal' }));
    expect(created.ok && sibCreated.ok).toBe(true);
    if (!created.ok || !sibCreated.ok) return;

    const errandId = created.errand.id;
    const siblingId = sibCreated.errand.id;

    // Principal context commits are escalate-only without explicit principal confirmation.
    const unconfirmedBook = await coordinator.admit({
      errandId,
      expectedEpoch: 1,
      actor: 'agent',
      effect: 'book',
    });
    expect(unconfirmedBook).toMatchObject({ admitted: false, reason: 'principal_confirmation_required' });

    const confirmedBook = await coordinator.admit({
      errandId,
      expectedEpoch: 1,
      actor: 'agent',
      effect: 'book',
      confirmedByPrincipal: true,
    });
    expect(confirmedBook).toMatchObject({ admitted: true });

    // Start judge in flight, then request takeover.
    await coordinator.markJudgeInFlight(errandId, true);
    const claim = await coordinator.requestTakeControl(errandId, 1);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.errand.controller).toBe('principal_claiming');
    expect(claim.errand.control_epoch).toBe(2);

    // Stale epoch is refused by admit.
    expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect: 'navigate' })).toMatchObject({
      admitted: false,
      reason: 'stale_epoch',
      currentEpoch: 2,
    });

    // Cannot confirm principal control while judge or input drain is unfinished.
    expect(await coordinator.confirmPrincipalControl(errandId, 2)).toMatchObject({
      ok: false,
      reason: 'judge_in_flight',
    });
    await coordinator.markJudgeInFlight(errandId, false);
    expect(await coordinator.confirmPrincipalControl(errandId, 2)).toMatchObject({
      ok: false,
      reason: 'input_draining',
    });
    await coordinator.markInputDrained(errandId);

    const granted = await coordinator.confirmPrincipalControl(errandId, 2);
    expect(granted.ok).toBe(true);
    if (!granted.ok) return;
    expect(granted.errand).toMatchObject({
      controller: 'principal',
      private_mode: 1,
      principal_profile_lease: 'principal',
    });

    // Sibling errand on the same persistent profile queues as waiting_for_profile.
    const sibAdmit = await coordinator.admit({
      errandId: siblingId,
      expectedEpoch: 1,
      actor: 'agent',
      effect: 'navigate',
    });
    expect(sibAdmit).toMatchObject({
      admitted: false,
      reason: 'waiting_for_profile',
      leaseHolderErrandId: errandId,
    });
    expect((await coordinator.getErrand(siblingId))?.waiting_for_profile).toBe(1);

    // Principal submits manually -> persists effect_state = 'unknown'.
    const touched = await coordinator.recordPrincipalInteraction(errandId, 2, { possibleSubmission: true });
    expect(touched.ok).toBe(true);
    expect((await coordinator.getErrand(errandId))?.effect_state).toBe('unknown');

    // Handback enters reconciling and wakes waiting sibling profile errands.
    const handback = await coordinator.handbackContinue(errandId, 2);
    expect(handback.ok).toBe(true);
    if (!handback.ok) return;
    expect(handback.errand).toMatchObject({
      controller: 'reconciling',
      control_epoch: 3,
      private_mode: 0,
      reconciliation_required: 1,
      principal_profile_lease: null,
      effect_state: 'unknown',
    });
    expect(handback.releasedWaitingErrandIds).toEqual([siblingId]);

    // During reconciling, only observe is admitted.
    expect(await coordinator.admit({ errandId, expectedEpoch: 3, actor: 'agent', effect: 'navigate' })).toMatchObject({
      admitted: false,
      reason: 'reconciliation_required',
    });
    expect(await coordinator.admit({ errandId, expectedEpoch: 3, actor: 'agent', effect: 'observe' })).toMatchObject({
      admitted: true,
    });

    // False-negative reconciliation returns controller to agent, but effect_state stays 'unknown' and blocks retry.
    const reconciled = await coordinator.exitReconciliation(errandId, 3, { kind: 'no_confirmation_visible' });
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) return;
    expect(reconciled.errand).toMatchObject({
      controller: 'agent',
      effect_state: 'unknown',
      principal_touched: 0,
    });

    expect(
      await coordinator.admit({
        errandId,
        expectedEpoch: 3,
        actor: 'payment_commit',
        effect: 'pay_via_pay_tool',
      }),
    ).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });
    expect(
      await coordinator.admit({
        errandId,
        expectedEpoch: 3,
        actor: 'agent',
        effect: 'book',
        confirmedByPrincipal: true,
      }),
    ).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });

    // Explicit principal disposition confirming no charge unlocks retry cleanly.
    const disposed = await coordinator.disposeUnknownEffect(errandId, 3, 'did_not_submit');
    expect(disposed.ok).toBe(true);
    expect(
      await coordinator.admit({
        errandId,
        expectedEpoch: 3,
        actor: 'payment_commit',
        effect: 'pay_via_pay_tool',
      }),
    ).toMatchObject({ admitted: true });
  });

  it('aborts principal_claiming cleanly back to prior controller and enforces pre-press payment intent guard', async () => {
    const main = await seedGroupsAndSession('abort', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;

    // Seed matching active pre-press Link payment intent.
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-1', ?, 'req-1', 1, 'tix.africa', 'link', 'external', 'card', 'awaiting_approval', 0, 'idem-1', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );

    const opened = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Choose payment method' },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // Take control races against the open decision and wins epoch 2.
    const claim = await coordinator.requestTakeControl(errandId, 1);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.errand.claim_return_to).toBe('awaiting_decision');

    // Stale chat decision answer loses CAS.
    const staleAnswer = await coordinator.answerDecision({
      errandId,
      decisionId: opened.decision.id,
      expectedEpoch: 1,
      answer: { choice: 'bank_transfer' },
    });
    expect(staleAnswer).toMatchObject({ ok: false, reason: 'stale_epoch' });

    await coordinator.markInputDrained(errandId);
    // Confirm is blocked while pre-press payment intent is still awaiting_approval.
    expect(await coordinator.confirmPrincipalControl(errandId, 2)).toMatchObject({
      ok: false,
      reason: 'active_pre_press_payment',
      intentId: 'pi-1',
    });

    // Principal declines Link revocation -> clean return to awaiting_decision.
    const aborted = await coordinator.abortPrincipalClaim(errandId, 2, 'kept_link_payment');
    expect(aborted.ok).toBe(true);
    if (!aborted.ok) return;
    expect(aborted.errand.controller).toBe('awaiting_decision');
  });

  it('narrows spend atomically by revoking pre-press intents, superseding open decisions, and cancelling armed watches', async () => {
    const main = await seedGroupsAndSession('narrow', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;
    const now = new Date().toISOString();

    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-narrow', ?, 'req-1', 1, 'tix.africa', 'link', 'external', 'card', 'approved_ready', 0, 'idem-n', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, status, created_at, updated_at, next_check_at
       ) VALUES ('watch-1', ?, 'tix.africa', 'https://tix.africa/e', '{}', 'wake_to_book', 'armed', ?, ?, ?)`,
      errandId,
      now,
      now,
      now,
    );
    const opened = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm purchase' },
    });
    expect(opened.ok).toBe(true);

    const narrowed = await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: baseMandate({ spend: { mode: 'none' } }),
    });
    expect(narrowed.ok).toBe(true);
    if (!narrowed.ok) return;
    expect(narrowed.revokedIntentIds).toEqual(['pi-narrow']);
    expect(narrowed.cancelledWatchIds).toEqual(['watch-1']);
    expect(narrowed.supersededDecisionIds).toHaveLength(1);

    const intent = await db.get<{ state: string; cancel_requested: number }>(
      "SELECT state, cancel_requested FROM gws_ea_browser_payment_intents WHERE id = 'pi-narrow'",
    );
    expect(intent).toEqual({ state: 'revoking', cancel_requested: 1 });
    const watch = await db.get<{ status: string }>("SELECT status FROM gws_ea_browser_watches WHERE id = 'watch-1'");
    expect(watch).toEqual({ status: 'cancelled' });

    // Under spend: none, submit_unpaid / guarantee / accept_terms / pay are refused deterministically.
    for (const effect of ['pay_via_pay_tool', 'submit_unpaid', 'guarantee', 'accept_terms'] as const) {
      expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect })).toMatchObject({
        admitted: false,
        reason: 'spend_forbidden',
      });
    }
  });

  it('freezes on disconnect and interrupts on host crash without ever returning control to agent', async () => {
    const main = await seedGroupsAndSession('freeze', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main, { identityContext: 'principal' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;

    await coordinator.requestTakeControl(errandId, 1);
    await coordinator.markInputDrained(errandId);
    await coordinator.confirmPrincipalControl(errandId, 2);

    const frozen = await coordinator.freezeOnDisconnect(errandId, 2);
    expect(frozen.ok).toBe(true);
    if (!frozen.ok) return;
    expect(frozen.errand).toMatchObject({ controller: 'principal_frozen', control_epoch: 3 });

    // Watches and agents are denied while frozen.
    expect(await coordinator.admit({ errandId, expectedEpoch: 3, actor: 'watch', effect: 'wake' })).toMatchObject({
      admitted: false,
      reason: 'not_agent_controlled',
      controller: 'principal_frozen',
    });

    // Startup crash recovery transitions principal* -> principal_interrupted and clears profile lease.
    const interruptedIds = await coordinator.markInterruptedOnCrash();
    expect(interruptedIds).toContain(errandId);
    expect(await coordinator.getErrand(errandId)).toMatchObject({
      controller: 'principal_interrupted',
      principal_profile_lease: null,
    });
    expect(await coordinator.admit({ errandId, expectedEpoch: 3, actor: 'agent', effect: 'navigate' })).toMatchObject({
      admitted: false,
      reason: 'not_agent_controlled',
      controller: 'principal_interrupted',
    });
  });

  it('stamps control_epoch on queued browser requests in BrowserStore', async () => {
    const main = await seedGroupsAndSession('req-epoch', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main, { id: main.threadId }));
    expect(created.ok).toBe(true);
    const store = new BrowserStore(db);
    const job = await store.getJob(main.threadId);
    const session = await db.get<{
      id: string;
      agent_group_id: string;
      messaging_group_id: string | null;
      thread_id: string | null;
      agent_provider: string;
      status: 'active' | 'closed';
      container_status: 'idle' | 'running';
      last_active: string;
      created_at: string;
    }>('SELECT * FROM sessions WHERE id = ?', main.sessionId);
    expect(job && session).toBeTruthy();
    if (!job || !session) return;

    const accepted = await store.accept(job, session, 'req-epoch-1', 'browser', { op: 'observe' }, 5000, 4);
    expect(accepted).toBe(true);
    const pending = await store.pending(job.id);
    expect(pending[0]?.control_epoch).toBe(4);
  });
});
