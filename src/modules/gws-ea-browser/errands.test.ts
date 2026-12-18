import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import '../gws-ea-profile/index.js';
import { BrowserStore } from './db.js';
import {
  ErrandControlCoordinator,
  hasCancelRequested,
  hasErrandCredentialFilled,
  mergeErrandFactsJson,
  parseErrandMandate,
  validateBrowserErrandMandate,
  type BrowserErrandMandate,
  type CreateErrandInput,
} from './errands.js';
import {
  browserDisclosuresMigration,
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserConfirmationMigration,
  browserHandbackMigration,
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
import { configureErrandControlHooks, resetErrandControlHooks, sweepBrowserErrandHolds } from './takeover-approval.js';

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
  await browserHandbackMigration.up(db);
  await browserConfirmationMigration.up(db);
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
  it('isolates a failed handback acknowledgement and retries only that wake with its original ID', async () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    async function takeControl(suffix: string): Promise<string> {
      const created = await coordinator.createErrand(baseCreate(await seedGroupsAndSession(suffix)));
      if (!created.ok) throw new Error(created.message);
      const { id } = created.errand;
      await coordinator.requestTakeControl(id, 1, now);
      await coordinator.markInputDrained(id, now);
      expect(await coordinator.confirmPrincipalControl(id, 2, { now })).toMatchObject({ ok: true });
      return id;
    }
    for (const suffix of ['first', 'second']) {
      const id = await takeControl(suffix);
      expect(await coordinator.handbackContinue(id, 2, now)).toMatchObject({ ok: true });
    }
    const held = await takeControl('held');
    await coordinator.freezeOnDisconnect(held, 2, now);

    await db.exec(`
      CREATE TRIGGER fail_handback_ack BEFORE UPDATE OF pending_handback_epoch ON gws_ea_browser_errands
      WHEN OLD.pending_handback_epoch IS NOT NULL AND NEW.pending_handback_epoch IS NULL
      BEGIN SELECT RAISE(ABORT, 'interrupted acknowledgement'); END
    `);
    const wakes: { id: string; messageId: string | undefined }[] = [];
    configureErrandControlHooks({
      onWakeErrandAgent: async ({ id }, _reason, _payload, messageId) => {
        wakes.push({ id, messageId });
        // Restore writes for the second wake regardless of SQLite's scan order.
        if (wakes.length === 2) await db.exec('DROP TRIGGER fail_handback_ack');
      },
    });
    try {
      const later = new Date('2026-12-14T13:00:00.000Z');
      expect(await sweepBrowserErrandHolds(later)).toEqual([held]);
      expect(wakes).toHaveLength(2);
      const [failed, delivered] = wakes;
      expect(failed.messageId).toBe(`errand-handback-${failed.id}-3`);
      expect((await coordinator.getErrand(failed.id))?.pending_handback_epoch).toBe(3);
      expect((await coordinator.getErrand(delivered.id))?.pending_handback_epoch).toBeNull();

      await sweepBrowserErrandHolds(later);
      expect(wakes).toEqual([failed, delivered, failed]);
      expect((await coordinator.getErrand(failed.id))?.pending_handback_epoch).toBeNull();
    } finally {
      resetErrandControlHooks();
    }
  });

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
    expect(await coordinator.handbackContinue(errandId, 3)).toMatchObject({ ok: false, reason: 'stale_epoch' });
    expect(await coordinator.getErrand(errandId)).toMatchObject({
      controller: 'principal_interrupted',
      control_epoch: 4,
      hold_expires_at: null,
      principal_profile_lease: null,
    });
    expect(await coordinator.admit({ errandId, expectedEpoch: 4, actor: 'agent', effect: 'navigate' })).toMatchObject({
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

  it('falls back to agent on abortPrincipalClaim when decision was superseded or expired', async () => {
    const first = await seedGroupsAndSession('abort-superseded', { groupId: 'main' });
    const created1 = await coordinator.createErrand(baseCreate(first));
    if (!created1.ok) throw new Error(created1.message);
    const e1 = created1.errand.id;

    const d1 = await coordinator.openDecision({
      errandId: e1,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm?' },
    });
    if (!d1.ok) throw new Error(d1.reason);
    const claim1 = await coordinator.requestTakeControl(e1, 1);
    if (!claim1.ok) throw new Error(claim1.reason);
    expect(claim1.errand.claim_return_to).toBe('awaiting_decision');

    // Amending mandate narrows spend and supersedes the open decision; claim_return_to resets to agent.
    const amended = await coordinator.amendMandate({
      errandId: e1,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: baseMandate({ spend: { mode: 'none' } }),
    });
    expect(amended.ok).toBe(true);
    expect((await coordinator.getErrand(e1))?.claim_return_to).toBe('agent');

    const aborted1 = await coordinator.abortPrincipalClaim(e1, claim1.errand.control_epoch, 'kept_payment');
    expect(aborted1.ok).toBe(true);
    if (aborted1.ok) expect(aborted1.errand.controller).toBe('agent');

    // Second errand: open decision expires while principal_claiming -> abort marks decision expired and returns to agent.
    const second = await seedGroupsAndSession('abort-expired', { groupId: 'main' });
    const created2 = await coordinator.createErrand(baseCreate(second));
    if (!created2.ok) throw new Error(created2.message);
    const e2 = created2.errand.id;
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExp = new Date('2026-12-14T10:05:00.000Z');
    const tAfter = new Date('2026-12-14T10:06:00.000Z');

    const d2 = await coordinator.openDecision({
      errandId: e2,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm before timeout' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!d2.ok) throw new Error(d2.reason);
    const claim2 = await coordinator.requestTakeControl(e2, 1, t0);
    if (!claim2.ok) throw new Error(claim2.reason);

    const aborted2 = await coordinator.abortPrincipalClaim(e2, claim2.errand.control_epoch, 'kept_payment', tAfter);
    expect(aborted2.ok).toBe(true);
    if (aborted2.ok) expect(aborted2.errand.controller).toBe('agent');
    const decRow = await db.get<{ status: string }>(
      'SELECT status FROM gws_ea_browser_decisions WHERE id = ?',
      d2.decision.id,
    );
    expect(decRow?.status).toBe('expired');
  });

  it('transitions confirmed effect back to unknown on new principal possibleSubmission and fences recordIndependentEffectProof', async () => {
    const main = await seedGroupsAndSession('eff-attempt', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;

    // Cannot record independent proof while effect_state is 'none'.
    expect(await coordinator.recordIndependentEffectProof(errandId, { source: 'mail' })).toEqual({
      ok: false,
      reason: 'invalid_state',
    });

    await coordinator.requestTakeControl(errandId, 1);
    await coordinator.markInputDrained(errandId);
    await coordinator.confirmPrincipalControl(errandId, 2);

    const t1 = new Date('2026-12-14T10:00:01.000Z');
    const t2 = new Date('2026-12-14T10:00:02.000Z');
    const t3 = new Date('2026-12-14T10:00:03.000Z');

    const firstTouch = await coordinator.recordPrincipalInteraction(errandId, 2, {
      possibleSubmission: true,
      now: t1,
    });
    expect(firstTouch.ok).toBe(true);
    if (!firstTouch.ok) return;
    const firstAttemptId = firstTouch.errand.effect_attempt_id;
    expect(firstTouch.errand.effect_state).toBe('unknown');
    expect(firstAttemptId).toMatch(/^eff-/u);

    // Proof rejects stale epoch and stale attempt id, accepts matching attempt + epoch.
    expect(
      await coordinator.recordIndependentEffectProof(errandId, { source: 'mail' }, t2, {
        expectedEpoch: 99,
      }),
    ).toEqual({ ok: false, reason: 'stale_epoch' });
    expect(
      await coordinator.recordIndependentEffectProof(errandId, { source: 'mail' }, t2, {
        expectedEpoch: 2,
        expectedEffectAttemptId: 'eff-wrong',
      }),
    ).toEqual({ ok: false, reason: 'stale_attempt' });

    const confirmed = await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'mail', receiptId: 'r-1' },
      t2,
      { expectedEpoch: 2, expectedEffectAttemptId: firstAttemptId! },
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.errand.effect_state).toBe('confirmed');
    expect(confirmed.errand.effect_proof_json).toContain('r-1');

    // A second possibleSubmission from 'confirmed' MUST reset to 'unknown', mint a new attempt id, and clear proof.
    const secondTouch = await coordinator.recordPrincipalInteraction(errandId, 2, {
      possibleSubmission: true,
      now: t3,
    });
    expect(secondTouch.ok).toBe(true);
    if (!secondTouch.ok) return;
    expect(secondTouch.errand.effect_state).toBe('unknown');
    expect(secondTouch.errand.effect_proof_json).toBeNull();
    expect(secondTouch.errand.effect_attempt_id).toMatch(/^eff-/u);
    expect(secondTouch.errand.effect_attempt_id).not.toBe(firstAttemptId);

    const events = await coordinator.listEvents(errandId);
    const submissionEvents = events.filter((e) => e.kind === 'principal_possible_submission');
    expect(submissionEvents).toHaveLength(2);
    expect(JSON.parse(submissionEvents[1]!.payload_json)).toMatchObject({
      prior_effect_state: 'confirmed',
      effect_attempt_id: secondTouch.errand.effect_attempt_id,
    });

    // Old attempt id is rejected against the new attempt.
    expect(
      await coordinator.recordIndependentEffectProof(errandId, { source: 'late-mail' }, new Date(), {
        expectedEffectAttemptId: firstAttemptId!,
      }),
    ).toEqual({ ok: false, reason: 'stale_attempt' });

    // Disposing did_not_submit clears effect_attempt_id and resets effect_state to 'none'.
    const disposed = await coordinator.disposeUnknownEffect(errandId, 2, 'did_not_submit');
    expect(disposed.ok).toBe(true);
    if (disposed.ok) {
      expect(disposed.errand.effect_state).toBe('none');
      expect(disposed.errand.effect_attempt_id).toBeNull();
      expect(disposed.errand.effect_proof_json).toBeNull();
    }
  });

  it.each(['sweep', 'reply', 'abort takeover'] as const)(
    'expires a browser confirmation at its one-use deadline, including previously undated rows (%s)',
    async (path) => {
      const main = await seedGroupsAndSession('bound', { groupId: 'main' });
      const created = await coordinator.createErrand(baseCreate(main));
      if (!created.ok) throw new Error(created.message);
      const errandId = created.errand.id;
      const at = new Date('2026-12-17T18:08:48.626Z');
      const deadline = new Date(at.getTime() + 600_000);
      const opened = await coordinator.openDecision({
        errandId,
        expectedEpoch: 1,
        kind: 'judge_confirm',
        prompt: { title: 'Reserve Tickets' },
        binding: { expires_at: deadline.toISOString() },
        now: at,
      });
      if (!opened.ok) throw new Error(opened.reason);
      const decisionId = opened.decision.id;
      expect.soft(opened.decision.expires_at).toBe(deadline.toISOString());
      // Simulate a request opened by a host that stored only the binding deadline.
      await db.run('UPDATE gws_ea_browser_decisions SET expires_at = NULL WHERE id = ?', decisionId);
      if (path === 'sweep') {
        expect(await coordinator.expireOpenDecisions(deadline)).toHaveLength(1);
        expect(await coordinator.expireOpenDecisions(deadline)).toHaveLength(0);
      } else if (path === 'reply') {
        expect(
          await coordinator.answerDecision({
            errandId,
            expectedEpoch: 1,
            decisionId,
            answer: { choice: 'Approve' },
            now: deadline,
          }),
        ).toEqual({ ok: false, reason: 'decision_not_open' });
      } else {
        await coordinator.requestTakeControl(errandId, 1, at);
        await coordinator.abortPrincipalClaim(errandId, 2, 'cancelled', deadline);
      }
      expect((await coordinator.getDecision(decisionId))?.status).toBe('expired');
      expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
      expect((await coordinator.listUndeliveredDecisionWakes()).map((d) => d.id)).toEqual([decisionId]);
    },
  );

  it.each([
    { first: 'Approve', second: 'Approve', offsetMs: 0 },
    { first: 'Approve', second: 'Deny', offsetMs: 0 },
    { first: 'Deny', second: 'Approve', offsetMs: -1000 },
  ])(
    'orders confirmations by insertion when the clock stalls or reverses ($first then $second)',
    async ({ first, second, offsetMs }) => {
      const main = await seedGroupsAndSession('confirmation-order', { groupId: 'main' });
      const created = await coordinator.createErrand(baseCreate(main));
      if (!created.ok) throw new Error(created.message);
      const errandId = created.errand.id;
      const at = new Date('2026-12-17T18:08:48.626Z');
      const next = new Date(at.getTime() + offsetMs);
      const expiresAt = new Date(at.getTime() + 600_000).toISOString();
      const confirm = async (id: string, choice: string, now: Date) => {
        const opened = await coordinator.openDecision({
          id,
          errandId,
          expectedEpoch: 1,
          kind: 'judge_confirm',
          prompt: { title: 'Reserve Tickets' },
          binding: { expires_at: expiresAt },
          now,
        });
        if (!opened.ok) throw new Error(opened.reason);
        const answered = await coordinator.answerDecision({
          errandId,
          decisionId: id,
          expectedEpoch: 1,
          answer: { choice },
          now,
        });
        if (!answered.ok) throw new Error(answered.reason);
      };
      await confirm('dec-z', first, at);
      await confirm('dec-a', second, next);

      expect(await coordinator.latestJudgeConfirmation(errandId)).toMatchObject({ id: 'dec-a', expires_at: expiresAt });
      expect((await coordinator.getDecision('dec-z'))?.status).toBe(first === 'Approve' ? 'superseded' : 'answered');
      expect(await coordinator.consumeAnsweredJudgeConfirmDecision('dec-z', next)).toBe(false);
      expect(await coordinator.consumeAnsweredJudgeConfirmDecision('dec-a', next)).toBe(second === 'Approve');
      expect(await coordinator.consumeAnsweredJudgeConfirmDecision('dec-a', next)).toBe(false);
    },
  );

  async function approvedBooking() {
    const group = await seedGroupsAndSession('dispatch', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(group));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;
    const scope = { errandId, expectedEpoch: 1 };
    const opened = await coordinator.openDecision({
      ...scope,
      kind: 'judge_confirm',
      prompt: { title: 'Reserve tickets' },
      binding: { expires_at: new Date(Date.now() + 60_000).toISOString() },
    });
    if (!opened.ok) throw new Error(opened.reason);
    const decisionId = opened.decision.id;
    expect((await coordinator.answerDecision({ ...scope, decisionId, answer: { choice: 'Approve' } })).ok).toBe(true);
    const input = { ...scope, decisionId, mandateRevision: 1, effect: 'book' } as const;
    return input;
  }

  it.each(['existing', 'concurrent'] as const)(
    'keeps booking and payment holds separate (%s payment)',
    async (timing) => {
      const input = await approvedBooking();
      const { errandId, decisionId } = input;
      const now = new Date().toISOString();
      const seedPayment = (state: 'awaiting_approval' | 'unconfirmed') =>
        db.run(
          `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-1', ?, 'req-1', 1, 'tix.africa', 'link', 'external', 'card', ?, 0, 'idem-1', '{}', '{}', '{}', ?, ?)`,
          errandId,
          state,
          now,
          now,
        );

      if (timing === 'concurrent') {
        const result = await coordinator.runApprovedInput(input, async (authorized) => {
          expect(await authorized()).toBe(true);
          await seedPayment('unconfirmed');
          await coordinator.markEffectUnknown(errandId, 'provider_reconciliation', { intentId: 'pi-1' });
          expect(await authorized()).toBe(false);
          return 'activated';
        });
        expect(result).toBe('uncertain');
        const pending = (await coordinator.getErrand(errandId))!;
        expect(pending.effect_attempt_id).toMatch(/^input-/u);
        expect(
          (
            await coordinator.disposeUnknownEffect(errandId, 1, 'did_not_submit', undefined, undefined, {
              expectedAttemptId: 'pi-1',
            })
          ).ok,
        ).toBe(false);
        expect(
          (
            await coordinator.disposeUnknownEffect(errandId, 1, 'did_not_submit', undefined, undefined, {
              expectedAttemptId: pending.effect_attempt_id!,
            })
          ).ok,
        ).toBe(true);
        expect(await coordinator.getErrand(errandId)).toMatchObject({
          effect_state: 'unknown',
          effect_attempt_id: 'pi-1',
        });
        return;
      }
      await seedPayment('awaiting_approval');
      const dispatch = vi.fn(async () => 'activated' as const);
      expect(await coordinator.runApprovedInput(input, dispatch)).toBe('changed');
      expect(dispatch).not.toHaveBeenCalled();
      expect((await coordinator.getDecision(decisionId))?.status).toBe('answered');
      await db.run("UPDATE gws_ea_browser_payment_intents SET state='aborted' WHERE id='pi-1'");
      expect(await coordinator.runApprovedInput(input, dispatch)).toBe('activated');
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it.each(['uncertain', 'crash', 'changed', 'activated', 'replaced', 'takeover'] as const)(
    'reserves exactly one input and fences settlement and late receipts (%s)',
    async (outcome) => {
      const input = await approvedBooking();
      const { errandId, decisionId } = input;
      const request = {
        errandId,
        expectedEpoch: input.expectedEpoch,
        actor: 'agent',
        effect: 'book',
        confirmedByPrincipal: true,
      } as const;
      const competing = new ErrandControlCoordinator(db);
      const proof = JSON.stringify({ source: 'prior receipt' });
      if (outcome === 'activated')
        await db.run(
          "UPDATE gws_ea_browser_errands SET effect_state='confirmed',effect_attempt_id='prior',effect_proof_json=? WHERE id=?",
          proof,
          errandId,
        );
      let attemptId = '';
      const dispatched = coordinator.runApprovedInput(input, async (authorized) => {
        const held = await competing.getErrand(errandId);
        expect(held?.effect_state).toBe('unknown');
        if (!held?.effect_attempt_id) throw new Error('Expected durable booking hold.');
        attemptId = held.effect_attempt_id;
        expect(await authorized()).toBe(true);
        expect((await competing.getDecision(decisionId))?.status).toBe('superseded');
        expect(await competing.admit(request)).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });
        expect((await competing.admit({ ...request, effect: 'observe' })).admitted).toBe(true);
        expect(
          await competing.runApprovedInput(input, async () => {
            throw new Error('Duplicate dispatch');
          }),
        ).toBe('changed');
        expect(
          (
            await competing.disposeUnknownEffect(errandId, 1, 'did_not_submit', undefined, undefined, {
              expectedAttemptId: attemptId,
            })
          ).ok,
        ).toBe(false);
        if (outcome === 'crash') throw new Error('Lost receipt');
        if (outcome === 'replaced' || outcome === 'takeover') {
          if (outcome === 'replaced')
            await competing.markEffectUnknown(errandId, 'separate event', { attemptId: 'newer' });
          else expect((await competing.requestTakeControl(errandId, 1)).ok).toBe(true);
          expect(await authorized()).toBe(false);
          return 'activated';
        }
        return outcome;
      });
      if (outcome === 'crash') await expect(dispatched).rejects.toThrow('Lost receipt');
      else expect(await dispatched).toBe(outcome === 'replaced' || outcome === 'takeover' ? 'uncertain' : outcome);
      const current = await competing.getErrand(errandId);
      if (outcome === 'activated') {
        expect(current).toMatchObject({
          effect_state: 'confirmed',
          effect_attempt_id: 'prior',
          effect_proof_json: proof,
        });
      } else if (outcome === 'changed') {
        expect(current).toMatchObject({ effect_state: 'none', effect_attempt_id: null });
      } else {
        expect(current).toMatchObject({
          effect_state: 'unknown',
          effect_attempt_id: outcome === 'replaced' ? 'newer' : attemptId,
        });
        if (outcome === 'replaced' || outcome === 'takeover') return;
        expect((await competing.admit(request)).admitted).toBe(false);
        expect(
          (
            await competing.disposeUnknownEffect(errandId, 1, 'did_not_submit', undefined, undefined, {
              expectedAttemptId: attemptId,
            })
          ).ok,
        ).toBe(true);
      }
      expect((await competing.admit(request)).admitted).toBe(true);
      expect(await competing.consumeAnsweredJudgeConfirmDecision(decisionId)).toBe(false);
    },
  );

  it('does not extend a malformed grant after a clock reversal', async () => {
    const main = await seedGroupsAndSession('invalid-replacement', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const request = { errandId: created.errand.id, expectedEpoch: 1 };
    const confirmation = { ...request, kind: 'judge_confirm', prompt: { title: 'Reserve Tickets' } } as const;
    const at = new Date('2026-12-17T18:08:48.626Z');
    const opened = await coordinator.openDecision({ ...confirmation, now: at });
    if (!opened.ok) throw new Error(opened.reason);
    const denied = await coordinator.answerDecision({
      ...request,
      decisionId: opened.decision.id,
      answer: { choice: 'Deny' },
      now: at,
    });
    if (!denied.ok) throw new Error(denied.reason);
    const now = new Date(at.getTime() - 1000);
    const invalid = await coordinator.openDecision({ ...confirmation, now, binding: { expires_at: 'invalid' } });
    if (!invalid.ok) throw new Error(invalid.reason);
    expect(await coordinator.expireOpenDecisions(now)).toHaveLength(1);
    expect((await coordinator.getDecision(invalid.decision.id))?.status).toBe('expired');
  });

  it('rejects stale stop-only and bound decisions after a mandate edit in the same epoch', async () => {
    const main = await seedGroupsAndSession('stale-stop', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;
    const amended = await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: main.groupId,
      isMainDelegator: true,
      goal: 'Check availability only',
    });
    if (!amended.ok) throw new Error(amended.message);
    const decision = {
      errandId,
      expectedEpoch: created.errand.control_epoch,
      kind: 'judge_confirm',
      prompt: { title: 'Reserve Tickets' },
    } as const;
    const stale = created.errand.mandate_revision;
    const current = amended.errand.mandate_revision;
    const binding = { expires_at: new Date(Date.now() + 600_000).toISOString() };
    for (const revisions of [
      { expectedMandateRevision: stale },
      { expectedMandateRevision: stale, binding: { ...binding, mandate_revision: current } },
      { expectedMandateRevision: current, binding: { ...binding, mandate_revision: stale } },
    ]) {
      expect(await coordinator.openDecision({ ...decision, ...revisions })).toEqual({
        ok: false,
        reason: 'invalid_state',
      });
    }
    expect(await coordinator.getOpenDecision(errandId)).toBeUndefined();
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    expect(await coordinator.openDecision({ ...decision, expectedMandateRevision: current })).toMatchObject({
      ok: true,
      decision: { mandate_revision: current, binding_json: null },
    });
  });

  it('will not consume a confirmation after its binding expires during page verification', async () => {
    const main = await seedGroupsAndSession('consumption', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;
    const expires = new Date(Date.now() + 600_000);
    const opened = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'judge_confirm',
      prompt: { title: 'Reserve Tickets' },
      binding: { expires_at: expires.toISOString() },
      expiresAt: new Date(expires.getTime() + 60_000).toISOString(),
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect.soft(opened.decision.expires_at).toBe(expires.toISOString());
    expect(
      (
        await coordinator.answerDecision({
          errandId,
          decisionId: opened.decision.id,
          expectedEpoch: 1,
          answer: { choice: 'Approve' },
        })
      ).ok,
    ).toBe(true);
    expect(await coordinator.consumeAnsweredJudgeConfirmDecision(opened.decision.id, expires)).toBe(false);
  });

  it('rejects expired and malformed decision deadlines in answerDecision and supports idempotent same-answer replay until wake delivered', async () => {
    const main = await seedGroupsAndSession('dec-exp', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExp = new Date('2026-12-14T10:05:00.000Z');
    const tAfter = new Date('2026-12-14T10:06:00.000Z');

    const dExp = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Pick' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!dExp.ok) throw new Error(dExp.reason);

    // At expiry closes the decision, returns the errand to agent, and queues an expiry wake.
    expect(
      await coordinator.answerDecision({
        errandId,
        decisionId: dExp.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'yes' },
        now: tExp,
      }),
    ).toEqual({ ok: false, reason: 'decision_not_open' });
    expect((await coordinator.getDecision(dExp.decision.id))?.status).toBe('expired');
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    expect((await coordinator.listUndeliveredDecisionWakes()).map((d) => d.id)).toEqual([dExp.decision.id]);
    await coordinator.markDecisionWakeDelivered(dExp.decision.id, tExp);

    // Past expiry also closes and returns the errand to agent.
    const dAfter = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Pick after' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!dAfter.ok) throw new Error(dAfter.reason);
    expect(
      await coordinator.answerDecision({
        errandId,
        decisionId: dAfter.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'yes' },
        now: tAfter,
      }),
    ).toEqual({ ok: false, reason: 'decision_not_open' });
    expect((await coordinator.getDecision(dAfter.decision.id))?.status).toBe('expired');
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    await coordinator.markDecisionWakeDelivered(dAfter.decision.id, tAfter);

    // Malformed expires_at also fails closed and unstrands the errand.
    const dMalformed = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Pick malformed' },
      expiresAt: 'not-a-timestamp',
      now: t0,
    });
    if (!dMalformed.ok) throw new Error(dMalformed.reason);
    expect(
      await coordinator.answerDecision({
        errandId,
        decisionId: dMalformed.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'yes' },
        now: t0,
      }),
    ).toEqual({ ok: false, reason: 'decision_not_open' });
    expect((await coordinator.getDecision(dMalformed.decision.id))?.status).toBe('expired');
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    await coordinator.markDecisionWakeDelivered(dMalformed.decision.id, t0);

    // Valid future expiry answers cleanly.
    const dValid = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Pick valid' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!dValid.ok) throw new Error(dValid.reason);
    const answered = await coordinator.answerDecision({
      errandId,
      decisionId: dValid.decision.id,
      expectedEpoch: 1,
      answer: { choice: 'yes' },
      now: t0,
    });
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.decision.wake_delivered_at).toBeNull();
    expect((await coordinator.listUndeliveredAnsweredDecisions()).map((d) => d.id)).toEqual([dValid.decision.id]);

    // Same-answer replay succeeds while wake_delivered_at is NULL, while different answer is rejected.
    expect(
      await coordinator.answerDecision({
        errandId,
        decisionId: dValid.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'no' },
        now: t0,
      }),
    ).toEqual({ ok: false, reason: 'invalid_state' });
    const replayed = await coordinator.answerDecision({
      errandId,
      decisionId: dValid.decision.id,
      expectedEpoch: 1,
      answer: { choice: 'yes' },
      now: t0,
    });
    expect(replayed.ok).toBe(true);

    // Once wake is delivered, replay is rejected and listUndeliveredAnsweredDecisions is empty.
    await coordinator.markDecisionWakeDelivered(dValid.decision.id, t0);
    expect(await coordinator.listUndeliveredAnsweredDecisions()).toEqual([]);
    expect(
      await coordinator.answerDecision({
        errandId,
        decisionId: dValid.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'yes' },
        now: t0,
      }),
    ).toEqual({ ok: false, reason: 'invalid_state' });
  });

  it('revokes pre-press intents when pay_via_pay_tool is removed and supersedes decisions when effects narrow', async () => {
    const main = await seedGroupsAndSession('effects-narrow', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main));
    if (!created.ok) throw new Error(created.message);
    const errandId = created.errand.id;
    const now = new Date().toISOString();

    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-paytool', ?, 'req-pt', 1, 'tix.africa', 'link', 'external', 'card', 'approved_ready', 0, 'idem-pt', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );
    const dec = await coordinator.openDecision({
      errandId,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Book now?' },
    });
    expect(dec.ok).toBe(true);

    // Remove pay_via_pay_tool while keeping identical spend cap -> revokes pre-press intent and supersedes open decision.
    const amended = await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: baseMandate({
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'book'],
      }),
    });
    expect(amended.ok).toBe(true);
    if (!amended.ok) return;
    expect(amended.revokedIntentIds).toEqual(['pi-paytool']);
    expect(amended.supersededDecisionIds).toHaveLength(1);
    expect(amended.errand.controller).toBe('agent');
    const intent = await db.get<{ state: string; abort_reason: string }>(
      "SELECT state, abort_reason FROM gws_ea_browser_payment_intents WHERE id = 'pi-paytool'",
    );
    expect(intent).toEqual({ state: 'revoking', abort_reason: 'mandate_narrowed' });
  });

  it('pre-checks profile lease conflicts in requestTakeControl and enforces hold expiry + fenced cancelErrand', async () => {
    const first = await seedGroupsAndSession('lease-1', { groupId: 'main' });
    const second = await seedGroupsAndSession('lease-2', { groupId: 'main' });
    const c1 = await coordinator.createErrand(baseCreate(first, { identityContext: 'principal' }));
    const c2 = await coordinator.createErrand(baseCreate(second, { identityContext: 'principal' }));
    if (!c1.ok || !c2.ok) throw new Error('setup failed');

    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExpired = new Date('2026-12-14T13:00:00.000Z');

    await coordinator.requestTakeControl(c1.errand.id, 1, t0);
    await coordinator.markInputDrained(c1.errand.id, t0);
    await coordinator.confirmPrincipalControl(c1.errand.id, 2, { now: t0, holdTtlMs: 60_000 });

    // Steady-state lease conflict fails before mutating controller or bumping control_epoch.
    const conflict = await coordinator.requestTakeControl(c2.errand.id, 1, t0);
    expect(conflict).toEqual({
      ok: false,
      reason: 'profile_leased_by_other',
      leaseHolderErrandId: c1.errand.id,
    });
    const c2Row = await coordinator.getErrand(c2.errand.id);
    expect(c2Row).toMatchObject({ controller: 'agent', control_epoch: 1 });

    // Pause c1 and verify resumeFromPause refuses after hold expiry; same for freeze.
    const paused = await coordinator.pausePrincipalControl(c1.errand.id, 2, t0);
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.errand.controller).toBe('principal_paused');
    expect(await coordinator.resumeFromPause(c1.errand.id, paused.errand.control_epoch, tExpired)).toEqual({
      ok: false,
      reason: 'invalid_state',
    });

    // Fenced cancelErrand rejects unexpired hold and stale epoch, succeeds on expired hold.
    expect(
      await coordinator.cancelErrand({
        errandId: c1.errand.id,
        callerAgentGroupId: 'main',
        isPrincipal: true,
        allowedControllers: new Set(['principal_paused', 'principal_frozen']),
        requireExpiredHold: true,
        now: t0,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_state' });

    expect(
      await coordinator.cancelErrand({
        errandId: c1.errand.id,
        callerAgentGroupId: 'main',
        isPrincipal: true,
        expectedEpoch: 99,
        now: tExpired,
      }),
    ).toMatchObject({ ok: false, code: 'stale_epoch' });

    const expiredCancel = await coordinator.cancelErrand({
      errandId: c1.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
      allowedControllers: new Set(['principal_paused', 'principal_frozen']),
      requireExpiredHold: true,
      now: tExpired,
    });
    expect(expiredCancel.ok).toBe(true);
    if (expiredCancel.ok) {
      expect(expiredCancel.errand.controller).toBe('cancelled');
      expect(expiredCancel.errand.control_epoch).toBe(paused.errand.control_epoch + 1);
    }

    // Resume from freeze also refuses expired holds.
    const claimed2 = await coordinator.requestTakeControl(c2.errand.id, 1, t0);
    expect(claimed2.ok).toBe(true);
    if (!claimed2.ok) return;
    await coordinator.markInputDrained(c2.errand.id, t0);
    const confirmed2 = await coordinator.confirmPrincipalControl(c2.errand.id, claimed2.errand.control_epoch, {
      now: t0,
      holdTtlMs: 60_000,
    });
    expect(confirmed2.ok).toBe(true);
    if (!confirmed2.ok) return;
    const frozen = await coordinator.freezeOnDisconnect(c2.errand.id, confirmed2.errand.control_epoch, t0);
    expect(frozen.ok).toBe(true);
    if (!frozen.ok) return;
    expect(frozen.errand.controller).toBe('principal_frozen');
    expect(await coordinator.resumeFromFreeze(c2.errand.id, frozen.errand.control_epoch, tExpired)).toEqual({
      ok: false,
      reason: 'invalid_state',
    });
  });

  it('preserves possibleSubmission when finishing frozen/paused errands or cancelling, and keeps existing effect when omitted', async () => {
    const main = await seedGroupsAndSession('possible-sub', { groupId: 'main' });
    const frozenErrand = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 'ps-frozen', browserSessionId: null, identityContext: 'guest' }),
    );
    const pausedErrand = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 'ps-paused', browserSessionId: null, identityContext: 'guest' }),
    );
    const pausedNoFlag = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 'ps-paused-none', browserSessionId: null, identityContext: 'guest' }),
    );
    const cancelFlag = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 'ps-cancel-flag', browserSessionId: null, identityContext: 'guest' }),
    );
    const cancelNoFlag = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 'ps-cancel-none', browserSessionId: null, identityContext: 'guest' }),
    );
    if (!frozenErrand.ok || !pausedErrand.ok || !pausedNoFlag.ok || !cancelFlag.ok || !cancelNoFlag.ok) {
      throw new Error('seed failed');
    }

    const t0 = new Date('2026-12-14T10:00:00.000Z');
    for (const row of [
      frozenErrand.errand,
      pausedErrand.errand,
      pausedNoFlag.errand,
      cancelFlag.errand,
      cancelNoFlag.errand,
    ]) {
      await coordinator.requestTakeControl(row.id, 1, t0);
      await coordinator.markInputDrained(row.id, t0);
      await coordinator.confirmPrincipalControl(row.id, 2, { now: t0 });
    }

    // Frozen errand finished with possibleSubmission: true records unknown effect and accepts independent proof.
    const frozen = await coordinator.freezeOnDisconnect(frozenErrand.errand.id, 2, t0);
    if (!frozen.ok) throw new Error(frozen.reason);
    const finishedFrozen = await coordinator.handbackFinished(frozenErrand.errand.id, frozen.errand.control_epoch, t0, {
      possibleSubmission: true,
    });
    expect(finishedFrozen.ok).toBe(true);
    if (!finishedFrozen.ok) return;
    expect(finishedFrozen.errand.controller).toBe('completed');
    expect(finishedFrozen.errand.effect_state).toBe('unknown');
    expect(finishedFrozen.errand.effect_attempt_id).toMatch(/^eff-/u);
    const frozenProof = await coordinator.recordIndependentEffectProof(
      frozenErrand.errand.id,
      { source: 'merchant_confirmation', reference: 'conf-frozen' },
      t0,
      {
        expectedEpoch: finishedFrozen.errand.control_epoch,
        expectedEffectAttemptId: finishedFrozen.errand.effect_attempt_id ?? undefined,
      },
    );
    expect(frozenProof.ok).toBe(true);

    // Paused errand finished with possibleSubmission: true records unknown effect; omitted preserves 'none'.
    const paused = await coordinator.pausePrincipalControl(pausedErrand.errand.id, 2, t0);
    if (!paused.ok) throw new Error(paused.reason);
    const finishedPaused = await coordinator.handbackFinished(pausedErrand.errand.id, paused.errand.control_epoch, t0, {
      possibleSubmission: true,
    });
    expect(finishedPaused.ok).toBe(true);
    if (!finishedPaused.ok) return;
    expect(finishedPaused.errand.effect_state).toBe('unknown');

    const paused2 = await coordinator.pausePrincipalControl(pausedNoFlag.errand.id, 2, t0);
    if (!paused2.ok) throw new Error(paused2.reason);
    const finishedPausedNone = await coordinator.handbackFinished(
      pausedNoFlag.errand.id,
      paused2.errand.control_epoch,
      t0,
    );
    expect(finishedPausedNone.ok).toBe(true);
    if (!finishedPausedNone.ok) return;
    expect(finishedPausedNone.errand.effect_state).toBe('none');

    // Principal cancellation with possibleSubmission: true records unknown effect, stale epoch mutates neither, omitted preserves existing effect.
    const staleCancel = await coordinator.cancelErrand({
      errandId: cancelFlag.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
      expectedEpoch: 1,
      possibleSubmission: true,
      now: t0,
    });
    expect(staleCancel).toMatchObject({ ok: false, code: 'stale_epoch' });
    expect((await coordinator.getErrand(cancelFlag.errand.id))?.effect_state).toBe('none');

    const cancelledWithFlag = await coordinator.cancelErrand({
      errandId: cancelFlag.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
      expectedEpoch: 2,
      possibleSubmission: true,
      now: t0,
    });
    expect(cancelledWithFlag.ok).toBe(true);
    if (!cancelledWithFlag.ok) return;
    expect(cancelledWithFlag.errand.controller).toBe('cancelled');
    expect(cancelledWithFlag.errand.effect_state).toBe('unknown');
    expect(cancelledWithFlag.errand.effect_attempt_id).toMatch(/^eff-/u);
    expect(
      (
        await coordinator.recordIndependentEffectProof(
          cancelFlag.errand.id,
          { source: 'merchant_confirmation', reference: 'conf-cancel' },
          t0,
          {
            expectedEpoch: cancelledWithFlag.errand.control_epoch,
            expectedEffectAttemptId: cancelledWithFlag.errand.effect_attempt_id ?? undefined,
          },
        )
      ).ok,
    ).toBe(true);

    const cancelledNoFlag = await coordinator.cancelErrand({
      errandId: cancelNoFlag.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
      expectedEpoch: 2,
      now: t0,
    });
    expect(cancelledNoFlag.ok).toBe(true);
    if (!cancelledNoFlag.ok) return;
    expect(cancelledNoFlag.errand.effect_state).toBe('none');
  });

  it('cancels armed watches and revokes pre-press intents on errands created without an explicit id when spend narrows to none', async () => {
    const main = await seedGroupsAndSession('generated-id-watch', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main, { id: undefined }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // Generated errand id differs from the thread_id.
    expect(created.errand.id).toMatch(/^errand-/u);
    expect(created.errand.id).not.toBe(main.threadId);

    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, status, created_at, updated_at, next_check_at
       ) VALUES ('watch-generated-id', ?, 'tix.africa', 'https://tix.africa/e', '{}', 'wake_to_book', 'armed', ?, ?, ?)`,
      created.errand.id,
      now,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-generated-id', ?, 'req-generated', 1, 'tix.africa', 'link', 'external', 'card', 'approved_ready', 0, 'idem-generated', '{}', '{}', '{}', ?, ?)`,
      created.errand.id,
      now,
      now,
    );

    const narrowed = await coordinator.amendMandate({
      errandId: created.errand.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: baseMandate({ spend: { mode: 'none' } }),
    });
    expect(narrowed.ok).toBe(true);
    if (!narrowed.ok) return;
    expect(narrowed.cancelledWatchIds).toEqual(['watch-generated-id']);
    expect(narrowed.revokedIntentIds).toEqual(['pi-generated-id']);
    expect(
      await db.get<{ status: string }>("SELECT status FROM gws_ea_browser_watches WHERE id = 'watch-generated-id'"),
    ).toEqual({ status: 'cancelled' });
    expect(
      await db.get<{ state: string }>("SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-generated-id'"),
    ).toEqual({ state: 'revoking' });
  });

  it('expires overdue open decisions via expireOpenDecisions, rebinds undelivered wakes on abortPrincipalClaim, and supports deferred terminal teardown', async () => {
    const main = await seedGroupsAndSession('exp-rebind-teardown', { groupId: 'main' });
    const e1 = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 't-exp-1', browserSessionId: null, identityContext: 'principal' }),
    );
    const e2 = await coordinator.createErrand(
      baseCreate(main, { id: undefined, threadId: 't-exp-2', browserSessionId: null, identityContext: 'principal' }),
    );
    if (!e1.ok || !e2.ok) throw new Error('seed failed');

    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExp = new Date('2026-12-14T10:05:00.000Z');
    const tLater = new Date('2026-12-14T10:06:00.000Z');

    // Open a decision with deadline and expire it proactively via expireOpenDecisions.
    const opened = await coordinator.openDecision({
      errandId: e1.errand.id,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm slot?' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!opened.ok) throw new Error(opened.reason);
    const expired = await coordinator.expireOpenDecisions(tLater);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.decision.id).toBe(opened.decision.id);
    expect(expired[0]?.decision.status).toBe('expired');
    expect(expired[0]?.errand.controller).toBe('agent');

    // Undelivered decision wake survives claim + abortPrincipalClaim via epoch rebinding.
    const claimed = await coordinator.requestTakeControl(e1.errand.id, 1, tLater);
    expect(claimed.ok).toBe(true);
    const aborted = await coordinator.abortPrincipalClaim(e1.errand.id, 2, 'principal_kept_payment', tLater);
    expect(aborted.ok).toBe(true);
    const rebound = await coordinator.getDecision(opened.decision.id);
    expect(rebound?.control_epoch).toBe(2);
    expect(rebound?.wake_delivered_at).toBeNull();
    await coordinator.markDecisionWakeDelivered(opened.decision.id, tLater);

    // Deferred terminal teardown retains principal_profile_lease until completeTerminalTeardown runs.
    const claimAgain = await coordinator.requestTakeControl(e1.errand.id, 2, tLater);
    if (!claimAgain.ok) throw new Error(claimAgain.reason);
    await coordinator.markInputDrained(e1.errand.id, tLater);
    const confirmed = await coordinator.confirmPrincipalControl(e1.errand.id, claimAgain.errand.control_epoch, {
      now: tLater,
    });
    if (!confirmed.ok) throw new Error(confirmed.reason);

    // e2 attempts admission while e1 holds profile -> waiting_for_profile.
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: e1.errand.id });

    // e1 finishes with deferTeardown: true -> profile lease stays held and e2 stays blocked until completeTerminalTeardown.
    const deferredFinish = await coordinator.handbackFinished(e1.errand.id, confirmed.errand.control_epoch, tLater, {
      deferTeardown: true,
    });
    expect(deferredFinish.ok).toBe(true);
    if (!deferredFinish.ok) return;
    expect(deferredFinish.errand.controller).toBe('completed');
    expect(deferredFinish.errand.input_draining).toBe(1);
    expect(deferredFinish.errand.principal_profile_lease).toBe('principal');
    expect(deferredFinish.releasedWaitingErrandIds).toEqual([]);
    expect((await coordinator.listPendingTerminalTeardowns()).map((r) => r.id)).toEqual([e1.errand.id]);
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: e1.errand.id });

    const finalized = await coordinator.completeTerminalTeardown(e1.errand.id, tLater);
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) return;
    expect(finalized.errand.input_draining).toBe(0);
    expect(finalized.errand.principal_profile_lease).toBeNull();
    expect(finalized.releasedWaitingErrandIds).toEqual([e2.errand.id]);
    expect(await coordinator.listPendingTerminalTeardowns()).toEqual([]);
    // Waiter stays durably recoverable until wake delivery is acknowledged.
    expect((await coordinator.getErrand(e2.errand.id))?.waiting_for_profile).toBe(1);
    expect((await coordinator.listUnblockedProfileWaiters()).map((r) => r.id)).toEqual([e2.errand.id]);
    await coordinator.acknowledgeProfileWaitersWoken([e2.errand.id], tLater);
    expect((await coordinator.getErrand(e2.errand.id))?.waiting_for_profile).toBe(0);
    expect(await coordinator.listUnblockedProfileWaiters()).toEqual([]);
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: true });
  });

  it('preserves waiting_for_profile on acknowledge if another errand re-leased the profile, and fences epoch-scoped markInputDrained', async () => {
    const main = await seedGroupsAndSession('ack-wait-fence', { groupId: 'main' });
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const e1 = await coordinator.createErrand(
      baseCreate(main, {
        id: 'errand-wait-holder',
        threadId: 'thr-wait-holder',
        browserSessionId: null,
        identityContext: 'principal',
        now: t0,
      }),
    );
    const e2 = await coordinator.createErrand(
      baseCreate(main, {
        id: 'errand-wait-sibling',
        threadId: 'thr-wait-sibling',
        browserSessionId: null,
        identityContext: 'principal',
        now: t0,
      }),
    );
    if (!e1.ok || !e2.ok) throw new Error('create failed');

    // Epoch-fenced markInputDrained ignores stale epochs.
    await coordinator.requestTakeControl(e1.errand.id, 1, t0);
    await coordinator.markInputDrained(e1.errand.id, t0, 1);
    expect((await coordinator.getErrand(e1.errand.id))?.input_draining).toBe(1);
    await coordinator.markInputDrained(e1.errand.id, t0, 2);
    expect((await coordinator.getErrand(e1.errand.id))?.input_draining).toBe(0);

    await coordinator.confirmPrincipalControl(e1.errand.id, 2, { now: t0 });
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: e1.errand.id });

    // While e1 still holds the principal lease, e2 is not unblocked and acknowledge must not clear its waiting flag.
    expect(await coordinator.listUnblockedProfileWaiters()).toEqual([]);
    await coordinator.acknowledgeProfileWaitersWoken([e2.errand.id], t0);
    expect((await coordinator.getErrand(e2.errand.id))?.waiting_for_profile).toBe(1);
  });

  it('fences disposeUnknownEffect by expectedAttemptId, withdraws open settle-hold approvals, and preserves host flags in latest_facts_json', async () => {
    const main = await seedGroupsAndSession('attempt-fence', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main, { id: 'errand-attempt-fence' }));
    if (!created.ok) throw new Error(created.message);

    // Preserve cancel_requested and credential_filled across recordErrandReport and completeErrand.
    await coordinator.markCredentialFilled(created.errand.id);
    await db.run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true, credential_filled: true }),
      created.errand.id,
    );
    await coordinator.recordErrandReport({
      errandId: created.errand.id,
      reportJson: JSON.stringify({ status: 'update', summary: 'Working' }),
      factsJson: JSON.stringify({ step: 1, cancel_requested: false, credential_filled: false }),
    });
    expect(JSON.parse((await coordinator.getErrand(created.errand.id))!.latest_facts_json!)).toEqual({
      step: 1,
      cancel_requested: true,
      credential_filled: true,
    });

    // markEffectUnknown assigns a distinct effect_attempt_id; disposeUnknownEffect enforces expectedAttemptId and detaches open cards.
    const u1 = await coordinator.markEffectUnknown(created.errand.id, 'commit_timeout_1');
    if (!u1.ok) throw new Error(u1.reason);
    const attempt1 = u1.errand.effect_attempt_id!;
    expect(attempt1).toMatch(/^eff-/u);

    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO pending_approvals (approval_id, request_id, action, payload, created_at, status, title, options_json)
       VALUES ('appr-stale-1', 'req-stale-1', 'browser_settle_hold', ?, ?, 'pending', 'Confirm?', '[]')`,
      JSON.stringify({
        errandId: created.errand.id,
        disposition: 'confirm_not_placed',
        expectedEpoch: u1.errand.control_epoch,
        effectAttemptId: attempt1,
      }),
      now,
    );

    expect(
      await coordinator.disposeUnknownEffect(
        created.errand.id,
        u1.errand.control_epoch,
        'did_not_submit',
        new Date(),
        undefined,
        { expectedAttemptId: 'eff-wrong' },
      ),
    ).toEqual({ ok: false, reason: 'stale_attempt' });

    const disposed = await coordinator.disposeUnknownEffect(
      created.errand.id,
      u1.errand.control_epoch,
      'did_not_submit',
      new Date(),
      { approval_id: 'appr-live-1' },
      { expectedAttemptId: attempt1 },
    );
    expect(disposed.ok).toBe(true);
    if (disposed.ok) {
      expect(disposed.withdrawnSettleApprovals?.map((row) => row.approval_id)).toEqual(['appr-stale-1']);
    }
    expect(
      await db.get('SELECT approval_id FROM pending_approvals WHERE approval_id = ?', 'appr-stale-1'),
    ).toBeUndefined();

    const completed = await coordinator.completeErrand({
      errandId: created.errand.id,
      reportJson: JSON.stringify({ status: 'completed', summary: 'Done' }),
      factsJson: JSON.stringify({ confirmation: 'OK-1', cancel_requested: false }),
    });
    expect(completed.ok).toBe(true);
    expect(JSON.parse((await coordinator.getErrand(created.errand.id))!.latest_facts_json!)).toEqual({
      confirmation: 'OK-1',
      cancel_requested: true,
      credential_filled: true,
    });
  });

  it('returns stale_epoch without appending events when recordPrincipalInteraction matches zero rows', async () => {
    const main = await seedGroupsAndSession('record-zero-rows', { groupId: 'main' });
    const t0 = new Date('2026-12-14T11:00:00.000Z');
    const created = await coordinator.createErrand(
      baseCreate(main, { id: 'errand-zero-rows', threadId: 'thr-zero-rows', now: t0 }),
    );
    if (!created.ok) throw new Error(created.message);

    const claim = await coordinator.requestTakeControl(created.errand.id, 1, t0);
    if (!claim.ok) throw new Error(claim.reason);
    await coordinator.markInputDrained(created.errand.id, t0, claim.errand.control_epoch);
    const confirmed = await coordinator.confirmPrincipalControl(created.errand.id, claim.errand.control_epoch, {
      now: t0,
    });
    if (!confirmed.ok) throw new Error(confirmed.reason);

    const zeroUpdateDb: DbDriver = {
      ...db,
      transaction: (fn) => db.transaction(fn),
      get: (sql, ...params) => db.get(sql, ...params),
      all: (sql, ...params) => db.all(sql, ...params),
      exec: (sql) => db.exec(sql),
      hasTable: (table) => db.hasTable(table),
      close: () => db.close(),
      run: async (sql, ...params) => {
        if (sql.includes('UPDATE gws_ea_browser_errands')) {
          return { changes: 0 };
        }
        return db.run(sql, ...params);
      },
    };
    const zeroCoordinator = new ErrandControlCoordinator(zeroUpdateDb);

    const possibleResult = await zeroCoordinator.recordPrincipalInteraction(
      created.errand.id,
      confirmed.errand.control_epoch,
      { possibleSubmission: true, now: t0 },
    );
    expect(possibleResult).toEqual({ ok: false, reason: 'stale_epoch' });

    const touchOnlyResult = await zeroCoordinator.recordPrincipalInteraction(
      created.errand.id,
      confirmed.errand.control_epoch,
      { possibleSubmission: false, now: t0 },
    );
    expect(touchOnlyResult).toEqual({ ok: false, reason: 'stale_epoch' });

    const events = await db.all<{ kind: string }>(
      `SELECT kind FROM gws_ea_browser_errand_events
       WHERE errand_id = ? AND kind = 'principal_possible_submission'`,
      created.errand.id,
    );
    expect(events).toEqual([]);
  });

  it('preserves the latest persisted mandate when amendMandate omits mandate for a title/goal-only edit', async () => {
    const main = await seedGroupsAndSession('amend-title-only', { groupId: 'main' });
    const t0 = new Date('2026-12-14T11:10:00.000Z');
    const created = await coordinator.createErrand(
      baseCreate(main, {
        id: 'errand-title-only',
        threadId: 'thr-title-only',
        title: 'Initial title',
        goal: 'Initial goal',
        mandate: baseMandate({
          spend: { mode: 'up_to', currency: 'USD', maxMinor: 10000 },
          effects: ['navigate', 'fill', 'pay_via_pay_tool'],
        }),
        now: t0,
      }),
    );
    if (!created.ok) throw new Error(created.message);

    // Simulate a concurrent mandate narrowing committed before the title/goal-only edit.
    const narrowed = await coordinator.amendMandate({
      errandId: created.errand.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: baseMandate({ spend: { mode: 'none' }, effects: ['navigate'] }),
      now: t0,
    });
    expect(narrowed.ok).toBe(true);
    if (!narrowed.ok) return;

    const titleGoalEdit = await coordinator.amendMandate({
      errandId: created.errand.id,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Refined title',
      goal: 'Refined goal',
      now: t0,
    });
    expect(titleGoalEdit.ok).toBe(true);
    if (!titleGoalEdit.ok) return;

    expect(titleGoalEdit.errand.title).toBe('Refined title');
    expect(titleGoalEdit.errand.goal).toBe('Refined goal');
    expect(titleGoalEdit.errand.mandate_revision).toBe(narrowed.errand.mandate_revision + 1);
    expect(parseErrandMandate(titleGoalEdit.errand.mandate_json)).toEqual({
      spend: { mode: 'none' },
      effects: ['navigate'],
    });
  });

  it('strips agent-supplied cancel_requested and credential_filled flags from mergeErrandFactsJson and recordErrandReport', async () => {
    expect(
      mergeErrandFactsJson(null, JSON.stringify({ step: 1, cancel_requested: true, credential_filled: true })),
    ).toBe(JSON.stringify({ step: 1 }));
    expect(
      mergeErrandFactsJson(
        JSON.stringify({ credential_filled: true }),
        JSON.stringify({ step: 2, cancel_requested: true, credential_filled: false }),
      ),
    ).toBe(JSON.stringify({ step: 2, credential_filled: true }));
    expect(
      mergeErrandFactsJson(
        JSON.stringify({ cancel_requested: true }),
        JSON.stringify({ step: 3, cancel_requested: false, credential_filled: true }),
      ),
    ).toBe(JSON.stringify({ step: 3, cancel_requested: true }));

    const main = await seedGroupsAndSession('strip-host-flags', { groupId: 'main' });
    const created = await coordinator.createErrand(baseCreate(main, { id: 'errand-strip-host-flags' }));
    if (!created.ok) throw new Error(created.message);

    await coordinator.recordErrandReport({
      errandId: created.errand.id,
      reportJson: JSON.stringify({ status: 'update', summary: 'Forged cancel flag' }),
      factsJson: JSON.stringify({ step: 1, cancel_requested: true, credential_filled: true }),
    });
    const after = (await coordinator.getErrand(created.errand.id))!;
    expect(hasCancelRequested(after.latest_facts_json)).toBe(false);
    expect(hasErrandCredentialFilled(after.latest_facts_json)).toBe(false);
    expect(JSON.parse(after.latest_facts_json!)).toEqual({ step: 1 });
  });

  it('allows disposeUnknownEffect on a cancelled errand with unknown effect while rejecting terminal errands without unknown effect', async () => {
    const mainA = await seedGroupsAndSession('dispose-cancelled-a', { groupId: 'main' });
    const mainB = await seedGroupsAndSession('dispose-cancelled-b', { groupId: 'main' });
    const mainC = await seedGroupsAndSession('dispose-cancelled-c', { groupId: 'main' });
    const createdA = await coordinator.createErrand(
      baseCreate(mainA, { id: 'errand-cancelled-unknown-a', threadId: 'thr-cancelled-unknown-a' }),
    );
    if (!createdA.ok) throw new Error(createdA.message);

    // Cancel errand A, then mark effect unknown (as happens when provider reconciliation reports alreadySubmitted).
    const cancelledA = await coordinator.cancelErrand({
      errandId: createdA.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
    });
    expect(cancelledA.ok).toBe(true);
    if (!cancelledA.ok) return;

    // Without unknown effect, disposing a cancelled errand is rejected.
    expect(
      await coordinator.disposeUnknownEffect(createdA.errand.id, cancelledA.errand.control_epoch, 'did_not_submit'),
    ).toEqual({ ok: false, reason: 'invalid_state' });

    const markedA = await coordinator.markEffectUnknown(
      createdA.errand.id,
      'errand_cancelled_after_provider_settlement',
      { intentId: 'pi-settled-a' },
    );
    expect(markedA.ok).toBe(true);
    if (!markedA.ok) return;

    // Disposing did_not_submit clears effect_state and keeps controller='cancelled' (never returns to 'agent').
    const clearedA = await coordinator.disposeUnknownEffect(
      createdA.errand.id,
      markedA.errand.control_epoch,
      'did_not_submit',
      new Date(),
      undefined,
      { expectedAttemptId: 'pi-settled-a' },
    );
    expect(clearedA.ok).toBe(true);
    if (clearedA.ok) {
      expect(clearedA.errand.controller).toBe('cancelled');
      expect(clearedA.errand.effect_state).toBe('none');
      expect(clearedA.errand.effect_attempt_id).toBeNull();
      expect(clearedA.errand.effect_proof_json).toBeNull();
    }

    // Errand B: cancelled + marked unknown -> already_submitted confirms effect while preserving controller='cancelled'.
    const createdB = await coordinator.createErrand(
      baseCreate(mainB, { id: 'errand-cancelled-unknown-b', threadId: 'thr-cancelled-unknown-b' }),
    );
    if (!createdB.ok) throw new Error(createdB.message);
    const cancelledB = await coordinator.cancelErrand({
      errandId: createdB.errand.id,
      callerAgentGroupId: 'main',
      isPrincipal: true,
    });
    expect(cancelledB.ok).toBe(true);
    if (!cancelledB.ok) return;
    const markedB = await coordinator.markEffectUnknown(
      createdB.errand.id,
      'errand_cancelled_after_provider_settlement',
      { intentId: 'pi-settled-b' },
    );
    expect(markedB.ok).toBe(true);
    if (!markedB.ok) return;

    const confirmedB = await coordinator.disposeUnknownEffect(
      createdB.errand.id,
      markedB.errand.control_epoch,
      'already_submitted',
      new Date(),
      { source: 'principal_approval', approval_id: 'appr-settled-b' },
      { expectedAttemptId: 'pi-settled-b' },
    );
    expect(confirmedB.ok).toBe(true);
    if (confirmedB.ok) {
      expect(confirmedB.errand.controller).toBe('cancelled');
      expect(confirmedB.errand.effect_state).toBe('confirmed');
      expect(confirmedB.errand.control_epoch).toBe(markedB.errand.control_epoch + 1);
      expect(JSON.parse(confirmedB.errand.effect_proof_json!)).toEqual({
        source: 'principal_approval',
        approval_id: 'appr-settled-b',
      });
    }

    // Completed errand without unknown effect remains rejected.
    const createdC = await coordinator.createErrand(
      baseCreate(mainC, { id: 'errand-completed-clean', threadId: 'thr-completed-clean' }),
    );
    if (!createdC.ok) throw new Error(createdC.message);
    const completedC = await coordinator.completeErrand({
      errandId: createdC.errand.id,
      reportJson: JSON.stringify({ status: 'completed', summary: 'Done' }),
    });
    expect(completedC.ok).toBe(true);
    if (!completedC.ok) return;
    expect(
      await coordinator.disposeUnknownEffect(createdC.errand.id, completedC.errand.control_epoch, 'already_submitted'),
    ).toEqual({ ok: false, reason: 'invalid_state' });
  });

  it('preserves principal_profile_lease on already_submitted disposal while deferred teardown is draining', async () => {
    const main = await seedGroupsAndSession('dispose-deferred-lease', { groupId: 'main' });
    const t0 = new Date('2026-12-14T11:00:00.000Z');
    const t1 = new Date('2026-12-14T11:01:00.000Z');
    const t2 = new Date('2026-12-14T11:02:00.000Z');
    const e1 = await coordinator.createErrand(
      baseCreate(main, {
        id: 'errand-deferred-dispose-1',
        threadId: 'thr-deferred-dispose-1',
        browserSessionId: null,
        identityContext: 'principal',
        now: t0,
      }),
    );
    const e2 = await coordinator.createErrand(
      baseCreate(main, {
        id: 'errand-deferred-dispose-2',
        threadId: 'thr-deferred-dispose-2',
        browserSessionId: null,
        identityContext: 'principal',
        now: t0,
      }),
    );
    if (!e1.ok || !e2.ok) throw new Error('expected created errands');

    const claimed = await coordinator.requestTakeControl(e1.errand.id, 1, t0);
    if (!claimed.ok) throw new Error(claimed.reason);
    await coordinator.markInputDrained(e1.errand.id, t0);
    const confirmed = await coordinator.confirmPrincipalControl(e1.errand.id, claimed.errand.control_epoch, {
      now: t0,
    });
    if (!confirmed.ok) throw new Error(confirmed.reason);

    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: e1.errand.id });

    const deferredFinish = await coordinator.handbackFinished(e1.errand.id, confirmed.errand.control_epoch, t0, {
      possibleSubmission: true,
      deferTeardown: true,
    });
    expect(deferredFinish.ok).toBe(true);
    if (!deferredFinish.ok) return;
    expect(deferredFinish.errand.input_draining).toBe(1);
    expect(deferredFinish.errand.principal_profile_lease).toBe('principal');
    expect(deferredFinish.errand.effect_state).toBe('unknown');

    const disposed = await coordinator.disposeUnknownEffect(
      e1.errand.id,
      deferredFinish.errand.control_epoch,
      'already_submitted',
      t1,
      { source: 'principal_approval', approval_id: 'appr-deferred-dispose-1' },
      { expectedAttemptId: deferredFinish.errand.effect_attempt_id! },
    );
    expect(disposed.ok).toBe(true);
    if (!disposed.ok) return;
    expect(disposed.errand.controller).toBe('completed');
    expect(disposed.errand.effect_state).toBe('confirmed');
    expect(disposed.errand.input_draining).toBe(1);
    expect(disposed.errand.principal_profile_lease).toBe('principal');
    expect(disposed.releasedWaitingErrandIds).toEqual([]);
    expect((await coordinator.listPendingTerminalTeardowns()).map((r) => r.id)).toContain(e1.errand.id);
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: e1.errand.id });

    const finalized = await coordinator.completeTerminalTeardown(e1.errand.id, t2);
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) return;
    expect(finalized.errand.input_draining).toBe(0);
    expect(finalized.errand.principal_profile_lease).toBeNull();
    expect(finalized.releasedWaitingErrandIds).toEqual([e2.errand.id]);
    expect(
      await coordinator.admit({ errandId: e2.errand.id, expectedEpoch: 1, actor: 'agent', effect: 'navigate' }),
    ).toMatchObject({ admitted: true });
  });

  it('re-arms the unknown barrier when a later distinct watch booking or payment goes unconfirmed after an earlier confirmation', async () => {
    const main = await seedGroupsAndSession('multi-watch-unknown', { groupId: 'main' });
    const created = await coordinator.createErrand(
      baseCreate(main, {
        id: 'err-multi-watch-unknown',
        threadId: 'thr-multi-watch-unknown',
        identityContext: 'assistant',
        mandate: {
          spend: { mode: 'up_to', currency: 'USD', maxMinor: 10000 },
          effects: ['navigate', 'book', 'pay_via_pay_tool'],
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;

    // 1. First watch booking confirms cleanly from effect_state = 'none'.
    const confirmedFirst = await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'page', watchId: 'watch-1', attemptId: 'req-1', reference: 'RES-1' },
      new Date('2026-06-01T10:00:00.000Z'),
      { allowFromNone: true },
    );
    expect(confirmedFirst.ok).toBe(true);
    if (!confirmedFirst.ok) return;
    expect(confirmedFirst.errand.effect_state).toBe('confirmed');

    // A stale duplicate markEffectUnknown for the same confirmed watch booking stays confirmed.
    const dupUnknown = await coordinator.markEffectUnknown(
      errandId,
      'late_duplicate',
      { watchId: 'watch-1', attemptId: 'req-1' },
      new Date('2026-06-01T10:00:01.000Z'),
    );
    expect(dupUnknown.ok).toBe(true);
    if (!dupUnknown.ok) return;
    expect(dupUnknown.errand.effect_state).toBe('confirmed');

    // 2. A later distinct watch booking goes unconfirmed -> restores effect_state = 'unknown' and records prior proof.
    await db.run(
      `INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at)
       VALUES ('watch-2', ?, 'unknown', 'req-2', 'req-2', '2026-06-01T10:01:00.000Z', '2026-06-01T10:01:00.000Z')`,
      errandId,
    );
    const secondUnknown = await coordinator.markEffectUnknown(
      errandId,
      'watch_booking_unconfirmed',
      { watchId: 'watch-2', attemptId: 'req-2' },
      new Date('2026-06-01T10:01:05.000Z'),
    );
    expect(secondUnknown.ok).toBe(true);
    if (!secondUnknown.ok) return;
    expect(secondUnknown.errand.effect_state).toBe('unknown');
    expect(secondUnknown.errand.effect_attempt_id).toBe('req-2');

    const events = await coordinator.listEvents(errandId);
    const lastUnknownEvent = [...events].reverse().find((ev) => ev.kind === 'effect_marked_unknown');
    expect(lastUnknownEvent).toBeDefined();
    expect(JSON.parse(lastUnknownEvent!.payload_json)).toMatchObject({
      reason: 'watch_booking_unconfirmed',
      watchId: 'watch-2',
      effect_attempt_id: 'req-2',
      prior_confirmed_proof: { source: 'page', watchId: 'watch-1', attemptId: 'req-1', reference: 'RES-1' },
    });

    // Commit effects and completion are blocked while effect_state / watch claim is unknown.
    expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect: 'book' })).toMatchObject({
      admitted: false,
      reason: 'effect_outcome_unknown',
    });
    expect(
      await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'payment_commit', effect: 'pay_via_pay_tool' }),
    ).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });
    expect(await coordinator.completeErrand({ errandId, reportJson: '{}' })).toEqual({
      ok: false,
      reason: 'effect_outcome_unknown',
    });

    // 3. Disposing the unknown effect as did_not_submit clears both effect_state and the matching watch claim.
    const disposed = await coordinator.disposeUnknownEffect(
      errandId,
      1,
      'did_not_submit',
      new Date('2026-06-01T10:02:00.000Z'),
      undefined,
      { expectedAttemptId: 'req-2' },
    );
    expect(disposed.ok).toBe(true);
    const claimRow = await db.get<{ state: string }>(
      "SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = 'watch-2'",
    );
    expect(claimRow?.state).toBe('available');
    expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect: 'book' })).toMatchObject({
      admitted: true,
    });
  });

  it('blocks commit admission and errand completion whenever a watch claim is committing or unknown even if effect_state is confirmed', async () => {
    const main = await seedGroupsAndSession('watch-claim-barrier', { groupId: 'main' });
    const created = await coordinator.createErrand(
      baseCreate(main, {
        id: 'err-watch-claim-barrier',
        threadId: 'thr-watch-claim-barrier',
        identityContext: 'assistant',
        mandate: {
          spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
          effects: ['navigate', 'book', 'pay_via_pay_tool'],
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;

    await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'page', watchId: 'watch-a', attemptId: 'req-a', reference: 'RES-A' },
      new Date('2026-06-01T11:00:00.000Z'),
      { allowFromNone: true },
    );
    await db.run(
      `INSERT INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, updated_at)
       VALUES ('watch-b', ?, 'unknown', 'req-b', 'req-b', '2026-06-01T11:01:00.000Z', '2026-06-01T11:01:00.000Z')`,
      errandId,
    );

    // Non-commit read/navigation effects remain allowed for reconciliation, while commit effects and completion stay blocked.
    expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect: 'navigate' })).toMatchObject({
      admitted: true,
    });
    expect(await coordinator.admit({ errandId, expectedEpoch: 1, actor: 'agent', effect: 'book' })).toMatchObject({
      admitted: false,
      reason: 'effect_outcome_unknown',
    });
    expect(await coordinator.completeErrand({ errandId, reportJson: '{}' })).toEqual({
      ok: false,
      reason: 'effect_outcome_unknown',
    });
  });

  it('refuses unfenced allowFromNone proof when a concurrent newer attempt has placed the errand in unknown', async () => {
    const main = await seedGroupsAndSession('allow-from-none-fence', { groupId: 'main' });
    const created = await coordinator.createErrand(
      baseCreate(main, {
        id: 'err-allow-from-none-fence',
        threadId: 'thr-allow-from-none-fence',
        identityContext: 'assistant',
        mandate: {
          spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
          effects: ['navigate', 'book', 'pay_via_pay_tool'],
        },
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const errandId = created.errand.id;

    // A newer attempt transitions effect_state from 'none' -> 'unknown'.
    const markedUnknown = await coordinator.markEffectUnknown(
      errandId,
      'newer_attempt_unconfirmed',
      { intentId: 'intent-newer' },
      new Date('2026-06-01T12:00:00.000Z'),
    );
    expect(markedUnknown.ok).toBe(true);
    if (!markedUnknown.ok) return;
    expect(markedUnknown.errand.effect_state).toBe('unknown');
    expect(markedUnknown.errand.effect_attempt_id).toBe('intent-newer');

    // A racing older proof initiated from 'none' ({ allowFromNone: true } without expectedEffectAttemptId) MUST be rejected.
    const rejected = await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'page', intentId: 'intent-older', reference: 'ORD-OLD' },
      new Date('2026-06-01T12:00:01.000Z'),
      { allowFromNone: true },
    );
    expect(rejected).toEqual({ ok: false, reason: 'invalid_state' });

    const stillUnknown = await coordinator.getErrand(errandId);
    expect(stillUnknown?.effect_state).toBe('unknown');
    expect(stillUnknown?.effect_attempt_id).toBe('intent-newer');

    // Passing a mismatched expectedEffectAttemptId with allowFromNone also rejects as stale_attempt.
    const stale = await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'page', intentId: 'intent-older', reference: 'ORD-OLD' },
      new Date('2026-06-01T12:00:02.000Z'),
      { allowFromNone: true, expectedEffectAttemptId: 'intent-older' },
    );
    expect(stale).toEqual({ ok: false, reason: 'stale_attempt' });

    // Matching the active unknown attempt fence succeeds.
    const confirmed = await coordinator.recordIndependentEffectProof(
      errandId,
      { source: 'page', intentId: 'intent-newer', reference: 'ORD-NEW' },
      new Date('2026-06-01T12:00:03.000Z'),
      { expectedEffectAttemptId: 'intent-newer' },
    );
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) expect(confirmed.errand.effect_state).toBe('confirmed');
  });
});
