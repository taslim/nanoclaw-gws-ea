import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createPendingApproval,
  createSession,
  getPendingApproval,
  initTestDb,
  runMigrations,
  transitionPendingApprovalStatus,
} from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import { CredentialAttempts } from './credential-attempts.js';
import { BrowserStore } from './db.js';
import { beginTakeoverSettlementLock, SiteLeaseStore } from './leases.js';
import * as loginStores from './login-store.js';
import {
  browserQueueMigration,
  browserRecipesMigration,
  browserSiteLeasesMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import {
  MAX_TAKEOVERS_PER_JOB,
  TAKEOVER_APPROVAL_ACTION,
  TAKEOVER_GRACE_MS,
  TAKEOVER_TTL_MS,
  bindTakeoverApproval,
  cancelJobTakeoversInTransaction,
  claimTakeover,
  clearChallengeSuppression,
  clearTakeoverGrace,
  countTakeoversForJob,
  disconnectActiveTakeovers,
  getActiveTakeoverForJob,
  getChallengeStop,
  getChallengeStopByTakeoverId,
  getSuppressedChallengeOutcome,
  hasActiveTakeover,
  listActiveTakeovers,
  listExpiredActiveTakeovers,
  listPendingTakeoverOutcomes,
  markChallengeStopUnavailable,
  markTakeoverOutcomeDelivered,
  parseLeasedSites,
  recordChallengeStop,
  releaseTakeoverLeases,
  settleTakeover,
  supersedeAllOpenChallengeStops,
  supersedeOpenChallengeStops,
} from './takeover-store.js';
import { testLoginStore } from './testing/login-store.js';

let root: string;
let db: DbDriver;
let leases: SiteLeaseStore;
let store: BrowserStore;
let attempts: CredentialAttempts;
let jobCounter = 0;

async function createJob(jobId: string): Promise<{ jobId: string; sessionId: string }> {
  jobCounter += 1;
  const now = '2026-12-08T10:00:00.000Z';
  const sessionId = `session-${jobCounter}-${jobId}`;
  await createSession({
    id: sessionId,
    agent_group_id: 'browser-group',
    messaging_group_id: null,
    thread_id: jobId,
    agent_provider: 'claude',
    status: 'active',
    container_status: 'idle',
    last_active: now,
    created_at: now,
  });
  await db.run(
    `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
     VALUES (?, ?, ?, 'main-group', 0, ?, ?)`,
    jobId,
    jobId,
    sessionId,
    now,
    now,
  );
  return { jobId, sessionId };
}

async function insertTakeoverApproval(
  approvalId: string,
  sessionId: string,
  stopId: string,
  jobId: string,
  status: 'pending' | 'rejected' = 'pending',
): Promise<void> {
  await createPendingApproval({
    approval_id: approvalId,
    session_id: sessionId,
    request_id: `req-${approvalId}`,
    action: TAKEOVER_APPROVAL_ACTION,
    payload: JSON.stringify({ stopId, jobId }),
    created_at: '2026-12-08T10:00:00.000Z',
    agent_group_id: 'browser-group',
    channel_type: 'gchat',
    platform_id: 'spaces/principal',
    instance: 'gchat',
    platform_message_id: `msg-${approvalId}`,
    expires_at: '2026-12-08T10:11:00.000Z',
    status: 'pending',
    title: 'Security check',
    question: 'Clear security check',
    options_json: JSON.stringify([{ name: 'Cancel handoff', value: 'reject' }]),
    approver_user_id: 'gchat:users/principal',
  });
  if (status === 'rejected') {
    await transitionPendingApprovalStatus(approvalId, 'pending', 'rejected');
  }
}

beforeEach(async () => {
  jobCounter = 0;
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-takeover-store-'));
  db = await initTestDb();
  await runMigrations(db);
  if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
  if (!(await db.hasTable('gws_ea_browser_action_trace'))) await browserRecipesMigration.up(db);
  if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
  if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
    await browserTakeoverMigration.up(db);
    await browserTakeoverStopKindMigration.up(db);
  }
  const now = '2026-12-08T10:00:00.000Z';
  for (const id of ['main-group', 'browser-group']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
  }
  const fixture = testLoginStore(path.join(root, 'browser'));
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(fixture.store);
  attempts = new CredentialAttempts({ store: fixture.store });
  leases = new SiteLeaseStore(db);
  store = new BrowserStore(db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  await rm(root, { recursive: true, force: true });
});

describe('challenge takeover store and state machine', () => {
  it('reuses matching open stops, claims open -> active with 192-bit token and site lease, and manages hand-back grace and waiter wake', async () => {
    const { jobId, sessionId } = await createJob('job-happy');
    await createJob('job-waiter');
    const t0 = new Date('2026-12-08T10:00:00.000Z');

    const first = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'tickets.example',
        url: 'https://tickets.example/checkout',
        fallbackUrl: 'https://tickets.example/checkout',
        documentLoader: 'loader-1',
      },
      t0,
    );
    const reused = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'tickets.example',
        url: 'https://tickets.example/checkout',
        fallbackUrl: 'https://tickets.example/checkout',
        documentLoader: 'loader-1',
      },
      new Date(t0.getTime() + 1_000),
    );
    expect(reused.id).toBe(first.id);
    expect(reused.status).toBe('open');

    const nullLoaderA = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'tickets.example',
        url: 'https://tickets.example/null-loader',
        fallbackUrl: 'https://tickets.example/null-loader',
        documentLoader: null,
      },
      t0,
    );
    const nullLoaderB = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'tickets.example',
        url: 'https://tickets.example/null-loader',
        fallbackUrl: 'https://tickets.example/null-loader',
        documentLoader: null,
      },
      t0,
    );
    expect(nullLoaderB.id).toBe(nullLoaderA.id);
    expect(nullLoaderA.id).not.toBe(first.id);

    const claim = await claimTakeover(db, { stopId: first.id, jobId, now: t0 });
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error('Expected claim to succeed');

    expect(claim.stop.status).toBe('active');
    expect(claim.stop.takeover_id).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    expect(claim.stop.takeover_id).not.toBe(first.id);
    expect(claim.stop.activated_at).toBe(t0.toISOString());
    expect(claim.stop.expires_at).toBe(new Date(t0.getTime() + TAKEOVER_TTL_MS).toISOString());
    expect(parseLeasedSites(claim.stop.leased_sites_json)).toEqual(['tickets.example']);
    expect(await leases.owned(jobId, 'tickets.example')).toBe(true);
    expect(await hasActiveTakeover(db, jobId)).toBe(true);
    expect((await getActiveTakeoverForJob(db, jobId))?.id).toBe(first.id);
    expect((await getChallengeStopByTakeoverId(db, claim.stop.takeover_id!))?.id).toBe(first.id);
    expect(await store.hasTakeoverPageHold(jobId, t0)).toBe(true);

    // Another job queues behind tickets.example while takeover is active.
    expect(await leases.acquire('job-waiter', 'https://tickets.example/')).toMatchObject({ acquired: false });

    await insertTakeoverApproval('appr-happy', sessionId, first.id, jobId, 'pending');
    const bound = await bindTakeoverApproval(db, first.id, 'appr-happy');
    expect(bound.detachedApproval).toBeNull();
    expect(bound.stop?.approval_id).toBe('appr-happy');

    const tEnd = new Date(t0.getTime() + 30_000);
    const settled = await settleTakeover(db, { stopId: first.id, targetStatus: 'handed_back', now: tEnd });
    expect(settled.transitioned).toBe(true);
    if (!settled.transitioned) throw new Error('Expected transition');
    expect(settled.outcome).toBe('handed_back');
    expect(settled.yieldedToCancelled).toBe(false);
    expect(settled.stop.status).toBe('handed_back');
    expect(settled.stop.ended_at).toBe(tEnd.toISOString());
    expect(settled.stop.grace_until).toBe(new Date(tEnd.getTime() + TAKEOVER_GRACE_MS).toISOString());
    expect(settled.detachedApproval?.approval_id).toBe('appr-happy');
    expect(await getPendingApproval('appr-happy')).toBeUndefined();
    expect(settled.waitingJobs).toEqual(['job-waiter']);
    expect(await leases.owned(jobId, 'tickets.example')).toBe(false);
    expect(await hasActiveTakeover(db, jobId)).toBe(false);

    // 120s grace holds the page until cleared or elapsed.
    expect(await store.hasTakeoverPageHold(jobId, new Date(tEnd.getTime() + TAKEOVER_GRACE_MS - 1))).toBe(true);
    expect(await store.hasTakeoverPageHold(jobId, new Date(tEnd.getTime() + TAKEOVER_GRACE_MS))).toBe(false);
    expect(await clearTakeoverGrace(db, jobId)).toBe(1);
    expect(await store.hasTakeoverPageHold(jobId, tEnd)).toBe(false);
  });

  it.each(['handed_back', 'expired', 'withdrawn', 'disconnected'] as const)(
    'yields %s to cancelled when pending_approvals is already rejected',
    async (requested) => {
      const { jobId, sessionId } = await createJob(`job-race-${requested}`);
      const t0 = new Date('2026-12-08T10:00:00.000Z');
      const stop = await recordChallengeStop(
        db,
        {
          jobId,
          site: `${requested}.example`,
          url: `https://${requested}.example/check`,
          fallbackUrl: `https://${requested}.example/check`,
          documentLoader: 'loader-race',
        },
        t0,
      );
      const claim = await claimTakeover(db, { stopId: stop.id, jobId, now: t0 });
      expect(claim.ok).toBe(true);
      await insertTakeoverApproval(`appr-${requested}`, sessionId, stop.id, jobId, 'rejected');
      await bindTakeoverApproval(db, stop.id, `appr-${requested}`);

      const settled = await settleTakeover(db, {
        stopId: stop.id,
        targetStatus: requested,
        now: new Date(t0.getTime() + 5_000),
      });
      expect(settled.transitioned).toBe(true);
      if (!settled.transitioned) throw new Error('Expected transition');
      expect(settled.outcome).toBe('cancelled');
      expect(settled.yieldedToCancelled).toBe(true);
      expect(settled.stop.status).toBe('cancelled');
      expect(settled.stop.grace_until).toBeNull();
      expect(settled.detachedApproval).toBeNull();
      // The rejected approval row stays intact for chat finalization.
      expect((await getPendingApproval(`appr-${requested}`))?.status).toBe('rejected');
      expect(await store.hasTakeoverPageHold(jobId, new Date(t0.getTime() + 5_000))).toBe(false);
    },
  );

  it('yields cancel_job withdrawal to cancelled when pending_approvals is already rejected, even before approval_id is bound', async () => {
    const { jobId, sessionId } = await createJob('job-cancel-race');
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const activeStop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cancel.example',
        url: 'https://cancel.example/step1',
        fallbackUrl: 'https://cancel.example/step1',
        documentLoader: 'loader-1',
      },
      t0,
    );
    const otherOpen = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cancel.example',
        url: 'https://cancel.example/step2',
        fallbackUrl: 'https://cancel.example/step2',
        documentLoader: 'loader-2',
      },
      t0,
    );
    expect((await claimTakeover(db, { stopId: activeStop.id, jobId, now: t0 })).ok).toBe(true);
    // Do NOT bind approval_id onto the stop row: simulate rejection arriving before approval_id writeback.
    await insertTakeoverApproval('appr-unbound-reject', sessionId, activeStop.id, jobId, 'rejected');

    const cancelled = await db.transaction(() =>
      cancelJobTakeoversInTransaction(db, jobId, { now: new Date(t0.getTime() + 2_000) }),
    );
    expect(cancelled.supersededCount).toBe(1);
    expect((await getChallengeStop(db, otherOpen.id))?.status).toBe('superseded');
    expect(cancelled.settled?.transitioned).toBe(true);
    if (!cancelled.settled?.transitioned) throw new Error('Expected settled active takeover');
    expect(cancelled.settled.outcome).toBe('cancelled');
    expect(cancelled.settled.yieldedToCancelled).toBe(true);
    expect(cancelled.settled.detachedApproval).toBeNull();
    expect((await getChallengeStop(db, activeStop.id))?.status).toBe('cancelled');
    expect((await getPendingApproval('appr-unbound-reject'))?.status).toBe('rejected');
  });

  it('supports deferred approval detach during card creation and reconciles immediately when approval binds', async () => {
    const { jobId, sessionId } = await createJob('job-defer');
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const stop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'defer.example',
        url: 'https://defer.example/check',
        fallbackUrl: 'https://defer.example/check',
        documentLoader: 'loader-d',
      },
      t0,
    );
    expect((await claimTakeover(db, { stopId: stop.id, jobId, now: t0 })).ok).toBe(true);
    await insertTakeoverApproval('appr-inflight', sessionId, stop.id, jobId, 'pending');

    const settled = await settleTakeover(db, {
      stopId: stop.id,
      targetStatus: 'handed_back',
      deferApprovalDetach: true,
      now: new Date(t0.getTime() + 1_000),
    });
    expect(settled.transitioned).toBe(true);
    if (!settled.transitioned) throw new Error('Expected transition');
    expect(settled.detachedApproval).toBeNull();
    // Row remains pending until requestApproval finishes binding platform_message_id.
    expect((await getPendingApproval('appr-inflight'))?.status).toBe('pending');

    const reconciled = await bindTakeoverApproval(db, stop.id, 'appr-inflight');
    expect(reconciled.stop?.status).toBe('handed_back');
    expect(reconciled.stop?.approval_id).toBe('appr-inflight');
    expect(reconciled.detachedApproval?.approval_id).toBe('appr-inflight');
    expect(await getPendingApproval('appr-inflight')).toBeUndefined();

    // Even when detach is deferred, an already-rejected approval still yields the outcome to cancelled.
    const { jobId: jobDeferReject, sessionId: sessDeferReject } = await createJob('job-defer-reject');
    const stop2 = await recordChallengeStop(
      db,
      {
        jobId: jobDeferReject,
        site: 'defer2.example',
        url: 'https://defer2.example/check',
        fallbackUrl: 'https://defer2.example/check',
        documentLoader: 'loader-d2',
      },
      t0,
    );
    expect((await claimTakeover(db, { stopId: stop2.id, jobId: jobDeferReject, now: t0 })).ok).toBe(true);
    await insertTakeoverApproval('appr-inflight-reject', sessDeferReject, stop2.id, jobDeferReject, 'rejected');

    const yielded = await settleTakeover(db, {
      stopId: stop2.id,
      targetStatus: 'withdrawn',
      deferApprovalDetach: true,
      now: new Date(t0.getTime() + 1_000),
    });
    expect(yielded.transitioned).toBe(true);
    if (!yielded.transitioned) throw new Error('Expected transition');
    expect(yielded.outcome).toBe('cancelled');
    expect(yielded.yieldedToCancelled).toBe(true);
    expect(yielded.detachedApproval).toBeNull();
    const boundRejected = await bindTakeoverApproval(db, stop2.id, 'appr-inflight-reject');
    expect(boundRejected.detachedApproval).toBeNull();
    expect(boundRejected.stop?.status).toBe('cancelled');
  });

  it('allows concurrent takeovers on disjoint sites, serializes same-site contention with site_busy, and enforces per-job active uniqueness', async () => {
    const { jobId: jobA } = await createJob('job-a');
    const { jobId: jobB } = await createJob('job-b');
    const { jobId: jobC } = await createJob('job-c');
    const t0 = new Date('2026-12-08T10:00:00.000Z');

    const stopA = await recordChallengeStop(
      db,
      {
        jobId: jobA,
        site: 'alpha.example',
        url: 'https://alpha.example/check',
        fallbackUrl: 'https://alpha.example/check',
        documentLoader: 'loader-a',
      },
      t0,
    );
    const stopB = await recordChallengeStop(
      db,
      {
        jobId: jobB,
        site: 'beta.example',
        url: 'https://beta.example/check',
        fallbackUrl: 'https://beta.example/check',
        documentLoader: 'loader-b',
      },
      t0,
    );

    const [claimA, claimB] = await Promise.all([
      claimTakeover(db, { stopId: stopA.id, jobId: jobA, now: t0 }),
      claimTakeover(db, { stopId: stopB.id, jobId: jobB, now: t0 }),
    ]);
    expect(claimA.ok).toBe(true);
    expect(claimB.ok).toBe(true);
    expect((await listActiveTakeovers(db)).map((row) => row.job_id).sort()).toEqual([jobA, jobB]);

    // Same job cannot activate a second stop concurrently or via raw SQL (partial unique index).
    const secondStopA = await recordChallengeStop(
      db,
      {
        jobId: jobA,
        site: 'gamma.example',
        url: 'https://gamma.example/check',
        fallbackUrl: 'https://gamma.example/check',
        documentLoader: 'loader-a2',
      },
      t0,
    );
    const secondClaimA = await claimTakeover(db, { stopId: secondStopA.id, jobId: jobA, now: t0 });
    expect(secondClaimA).toMatchObject({ ok: false, reason: 'takeover_active' });
    expect((await getChallengeStop(db, secondStopA.id))?.status).toBe('open');
    await expect(
      db.run("UPDATE gws_ea_browser_challenge_stops SET status = 'active' WHERE id = ?", secondStopA.id),
    ).rejects.toThrow(/UNIQUE constraint failed/iu);

    // Retrying the same already-active stop returns already_active; foreign job returns unknown_stop.
    expect(await claimTakeover(db, { stopId: stopA.id, jobId: jobA, now: t0 })).toMatchObject({
      ok: false,
      reason: 'already_active',
    });
    expect(await claimTakeover(db, { stopId: stopA.id, jobId: jobB, now: t0 })).toEqual({
      ok: false,
      reason: 'unknown_stop',
    });

    // Two jobs racing open -> active on the SAME site: one wins, the other gets site_busy and stays open.
    const { jobId: race1 } = await createJob('job-race-1');
    const { jobId: race2 } = await createJob('job-race-2');
    const raceStop1 = await recordChallengeStop(
      db,
      {
        jobId: race1,
        site: 'contended.example',
        url: 'https://contended.example/a',
        fallbackUrl: 'https://contended.example/a',
        documentLoader: 'loader-r1',
      },
      t0,
    );
    const raceStop2 = await recordChallengeStop(
      db,
      {
        jobId: race2,
        site: 'contended.example',
        url: 'https://contended.example/b',
        fallbackUrl: 'https://contended.example/b',
        documentLoader: 'loader-r2',
      },
      t0,
    );
    const [r1, r2] = await Promise.all([
      claimTakeover(db, { stopId: raceStop1.id, jobId: race1, now: t0 }),
      claimTakeover(db, { stopId: raceStop2.id, jobId: race2, now: t0 }),
    ]);
    const winners = [r1, r2].filter((r) => r.ok);
    const losers = [r1, r2].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toEqual([{ ok: false, reason: 'site_busy', site: 'contended.example', waitingJobs: [] }]);
    const loserStopId = r1.ok ? raceStop2.id : raceStop1.id;
    const loserJobId = r1.ok ? race2 : race1;
    const winnerStopId = r1.ok ? raceStop1.id : raceStop2.id;
    expect((await getChallengeStop(db, loserStopId))?.status).toBe('open');
    // Losing job is enrolled as a site waiter so settling the winning takeover wakes it.
    expect(await db.all('SELECT site, job_id FROM gws_ea_browser_site_waiters WHERE job_id = ?', loserJobId)).toEqual([
      { site: 'contended.example', job_id: loserJobId },
    ]);

    // Once the winner settles, release returns the enrolled loser in waitingJobs and the loser can claim its stop.
    const winnerSettled = await settleTakeover(db, { stopId: winnerStopId, targetStatus: 'handed_back', now: t0 });
    expect(winnerSettled.transitioned).toBe(true);
    expect(winnerSettled.waitingJobs).toEqual([loserJobId]);
    expect((await claimTakeover(db, { stopId: loserStopId, jobId: loserJobId, now: t0 })).ok).toBe(true);
    expect(await db.all('SELECT * FROM gws_ea_browser_site_waiters WHERE job_id = ?', loserJobId)).toEqual([]);

    // Another job holding an active, purchase, or credential lease blocks claim with site_busy.
    await leases.acquire(jobC, 'https://active-held.example/');
    await leases.acquire(jobC, 'https://purchase-held.example/');
    await leases.holdForPurchase(jobC, 'purchase-held.example');
    const signup = await attempts.prepareSignup({
      jobId: jobC,
      origin: 'https://accounts.cred-held.example',
      username: 'user@example.test',
    });
    if (signup.status !== 'prepared') throw new Error(signup.status);
    await attempts.disclose(signup.attempt.id, { jobId: jobC, origin: 'https://accounts.cred-held.example' });

    const { jobId: blockedJob } = await createJob('job-blocked');
    for (const site of ['active-held.example', 'purchase-held.example', 'cred-held.example']) {
      const s = await recordChallengeStop(
        db,
        {
          jobId: blockedJob,
          site,
          url: `https://${site}/check`,
          fallbackUrl: `https://${site}/check`,
          documentLoader: `loader-${site}`,
        },
        t0,
      );
      expect(await claimTakeover(db, { stopId: s.id, jobId: blockedJob, now: t0 })).toEqual({
        ok: false,
        reason: 'site_busy',
        site,
        waitingJobs: [],
      });
      expect((await getChallengeStop(db, s.id))?.status).toBe('open');
    }
  });

  it('enforces MAX_TAKEOVERS_PER_JOB = 3 while excluding unavailable, superseded, and withdrawn rows from the cap', async () => {
    expect(MAX_TAKEOVERS_PER_JOB).toBe(3);
    const { jobId } = await createJob('job-cap');
    let now = new Date('2026-12-08T10:00:00.000Z');
    const tick = (): Date => {
      now = new Date(now.getTime() + 1_000);
      return now;
    };

    // Unavailable, superseded, and delivery-failed withdrawn rows must NOT count toward the cap.
    const unavail = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cap.example',
        url: 'https://cap.example/u',
        fallbackUrl: 'https://cap.example/u',
        documentLoader: 'lu',
      },
      tick(),
    );
    expect((await markChallengeStopUnavailable(db, unavail.id, jobId, tick()))?.status).toBe('unavailable');
    expect(await claimTakeover(db, { stopId: unavail.id, jobId, now: tick() })).toMatchObject({
      ok: false,
      reason: 'stop_used',
    });

    const sup = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cap.example',
        url: 'https://cap.example/s',
        fallbackUrl: 'https://cap.example/s',
        documentLoader: 'ls',
      },
      tick(),
    );
    expect(await supersedeOpenChallengeStops(db, jobId, tick())).toBe(1);
    expect((await getChallengeStop(db, sup.id))?.status).toBe('superseded');

    const withdrawn = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cap.example',
        url: 'https://cap.example/w',
        fallbackUrl: 'https://cap.example/w',
        documentLoader: 'lw',
      },
      tick(),
    );
    expect((await claimTakeover(db, { stopId: withdrawn.id, jobId, now: tick() })).ok).toBe(true);
    await settleTakeover(db, { stopId: withdrawn.id, targetStatus: 'withdrawn', now: tick() });
    expect(await countTakeoversForJob(db, jobId)).toBe(0);

    // 3 counted terminal outcomes succeed: handed_back, expired, disconnected (or cancelled).
    for (const [index, outcome] of (['handed_back', 'expired', 'disconnected'] as const).entries()) {
      const stop = await recordChallengeStop(
        db,
        {
          jobId,
          site: 'cap.example',
          url: `https://cap.example/${index}`,
          fallbackUrl: `https://cap.example/${index}`,
          documentLoader: `l-${index}`,
        },
        tick(),
      );
      const claim = await claimTakeover(db, { stopId: stop.id, jobId, now: tick() });
      expect(claim.ok).toBe(true);
      await settleTakeover(db, { stopId: stop.id, targetStatus: outcome, now: tick() });
    }
    expect(await countTakeoversForJob(db, jobId)).toBe(3);

    // The 4th attempt is refused with takeover_limit and leaves the stop open.
    const fourth = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'cap.example',
        url: 'https://cap.example/4',
        fallbackUrl: 'https://cap.example/4',
        documentLoader: 'l-4',
      },
      tick(),
    );
    expect(await claimTakeover(db, { stopId: fourth.id, jobId, now: tick() })).toEqual({
      ok: false,
      reason: 'takeover_limit',
      count: 3,
    });
    expect((await getChallengeStop(db, fourth.id))?.status).toBe('open');

    // Cancelled takeovers also count toward the per-job cap.
    const { jobId: jobCancelledCap } = await createJob('job-cap-cancelled');
    const cStop = await recordChallengeStop(
      db,
      {
        jobId: jobCancelledCap,
        site: 'cap.example',
        url: 'https://cap.example/c',
        fallbackUrl: 'https://cap.example/c',
        documentLoader: 'lc',
      },
      tick(),
    );
    expect((await claimTakeover(db, { stopId: cStop.id, jobId: jobCancelledCap, now: tick() })).ok).toBe(true);
    await settleTakeover(db, { stopId: cStop.id, targetStatus: 'cancelled', now: tick() });
    expect(await countTakeoversForJob(db, jobCancelledCap)).toBe(1);
  });

  it('tracks same-document suppression, deferred lease release preserving purchase holds, expiry listing, outcome delivery, and startup recovery', async () => {
    const { jobId } = await createJob('job-extra');
    await createJob('job-w1');
    await createJob('job-w2');
    const t0 = new Date('2026-12-08T10:00:00.000Z');

    // Job already holds a purchase lease on purchase.example.
    await leases.acquire(jobId, 'https://purchase.example/');
    await leases.holdForPurchase(jobId, 'purchase.example');

    const stop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'purchase.example',
        url: 'https://purchase.example/pay',
        fallbackUrl: 'https://purchase.example/pay',
        documentLoader: 'loader-p',
      },
      t0,
    );
    expect((await claimTakeover(db, { stopId: stop.id, jobId, now: t0 })).ok).toBe(true);
    // Redirect during takeover acquires a second non-purchase site.
    expect(await leases.tryAcquireForTakeover(jobId, 'https://challenge-cdn.example/verify')).toEqual({
      acquired: true,
      site: 'challenge-cdn.example',
    });
    expect(await leases.acquire('job-w1', 'https://purchase.example/')).toMatchObject({ acquired: false });
    expect(await leases.acquire('job-w2', 'https://challenge-cdn.example/')).toMatchObject({ acquired: false });

    // Expiry listing finds active stops past expires_at.
    expect(await listExpiredActiveTakeovers(db, new Date(t0.getTime() + TAKEOVER_TTL_MS - 1))).toEqual([]);
    expect((await listExpiredActiveTakeovers(db, new Date(t0.getTime() + TAKEOVER_TTL_MS))).map((s) => s.id)).toEqual([
      stop.id,
    ]);

    // Settle with releaseLeases: false, then explicitly release non-purchase leased sites.
    const tEnd = new Date(t0.getTime() + 10_000);
    const settled = await settleTakeover(db, {
      stopId: stop.id,
      targetStatus: 'expired',
      releaseLeases: false,
      now: tEnd,
    });
    expect(settled.transitioned).toBe(true);
    if (!settled.transitioned) throw new Error('Expected transition');
    expect(settled.waitingJobs).toEqual([]);
    expect(await leases.owned(jobId, 'challenge-cdn.example')).toBe(true);

    const woken = await releaseTakeoverLeases(db, jobId, parseLeasedSites(settled.stop.leased_sites_json));
    expect(woken).toEqual(['job-w2']);
    expect(await leases.owned(jobId, 'challenge-cdn.example')).toBe(false);
    // Purchase lease on purchase.example is preserved intact!
    expect(await leases.owned(jobId, 'purchase.example')).toBe(true);
    expect(
      await db.get<{ state: string }>(
        'SELECT state FROM gws_ea_browser_site_leases WHERE site = ? AND job_id = ?',
        'purchase.example',
        jobId,
      ),
    ).toEqual({ state: 'purchase' });

    // Same-document suppression matches unchanged (url, document_loader), ignores changed URL/loader, and clears explicitly.
    expect(await getSuppressedChallengeOutcome(db, jobId, 'https://purchase.example/pay', 'loader-p')).toEqual({
      stopId: stop.id,
      status: 'expired',
      stopKind: 'challenge',
    });
    expect(
      await getSuppressedChallengeOutcome(db, jobId, 'https://purchase.example/other', 'loader-p'),
    ).toBeUndefined();
    expect(
      await getSuppressedChallengeOutcome(db, jobId, 'https://purchase.example/pay', 'loader-other'),
    ).toBeUndefined();
    expect(await clearChallengeSuppression(db, jobId, tEnd)).toBe(1);
    expect(await getSuppressedChallengeOutcome(db, jobId, 'https://purchase.example/pay', 'loader-p')).toBeUndefined();

    // Pending outcome delivery tracking.
    expect((await listPendingTakeoverOutcomes(db)).map((s) => s.id)).toEqual([stop.id]);
    expect(await markTakeoverOutcomeDelivered(db, stop.id, tEnd)).toBe(true);
    expect(await markTakeoverOutcomeDelivered(db, stop.id, tEnd)).toBe(false);
    expect(await listPendingTakeoverOutcomes(db)).toEqual([]);

    // Startup/disconnect helpers transition active -> disconnected and open -> superseded.
    const { jobId: jobRec } = await createJob('job-recover');
    const recActive = await recordChallengeStop(
      db,
      {
        jobId: jobRec,
        site: 'rec.example',
        url: 'https://rec.example/a',
        fallbackUrl: 'https://rec.example/a',
        documentLoader: 'la',
      },
      tEnd,
    );
    const recOpen = await recordChallengeStop(
      db,
      {
        jobId: jobRec,
        site: 'rec.example',
        url: 'https://rec.example/b',
        fallbackUrl: 'https://rec.example/b',
        documentLoader: 'lb',
      },
      tEnd,
    );
    expect((await claimTakeover(db, { stopId: recActive.id, jobId: jobRec, now: tEnd })).ok).toBe(true);
    const disconnected = await disconnectActiveTakeovers(db, { now: new Date(tEnd.getTime() + 1_000) });
    expect(disconnected).toHaveLength(1);
    expect(disconnected[0]?.transitioned && disconnected[0].outcome).toBe('disconnected');
    expect(await supersedeAllOpenChallengeStops(db, new Date(tEnd.getTime() + 1_000))).toBe(1);
    expect((await getChallengeStop(db, recOpen.id))?.status).toBe('superseded');
  });

  it('writes the recipe trace barrier atomically inside claimTakeover and blocks claim while settling', async () => {
    const { jobId } = await createJob('job-atomic-barrier');
    const t0 = new Date('2026-12-08T12:00:00.000Z');
    const stop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'barrier.example',
        url: 'https://barrier.example/check',
        fallbackUrl: 'https://barrier.example/check',
        documentLoader: 'loader-barrier',
      },
      t0,
    );

    const lock = beginTakeoverSettlementLock(jobId, ['barrier.example']);
    try {
      expect(await claimTakeover(db, { stopId: stop.id, jobId, now: t0 })).toEqual({
        ok: false,
        reason: 'takeover_settling',
      });
      expect((await getChallengeStop(db, stop.id))?.status).toBe('open');
    } finally {
      lock.releaseAll();
    }

    const claimed = await claimTakeover(db, { stopId: stop.id, jobId, now: t0 });
    expect(claimed.ok).toBe(true);
    const traceRows = await db.all<{ request_id: string; step_json: string }>(
      'SELECT request_id, step_json FROM gws_ea_browser_action_trace WHERE job_id = ?',
      jobId,
    );
    expect(traceRows).toHaveLength(1);
    expect(traceRows[0]?.request_id).toBe(`takeover:${stop.id}`);
    expect(JSON.parse(traceRows[0]!.step_json)).toMatchObject({
      saveError: 'Principal handoff steps cannot be recorded in a recipe.',
    });
  });

  it('records blocked_action stops independently from challenge stops and reuses matching open rows', async () => {
    const { jobId } = await createJob('job-blocked-kind');
    const t0 = new Date('2026-12-08T12:00:00.000Z');
    const challengeStop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'shop.example',
        url: 'https://shop.example/checkout',
        fallbackUrl: 'https://shop.example/checkout',
        documentLoader: 'loader-spa',
      },
      t0,
    );
    expect(challengeStop.stop_kind).toBe('challenge');
    const blockedStop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'shop.example',
        url: 'https://shop.example/checkout',
        fallbackUrl: 'https://shop.example/checkout',
        documentLoader: 'loader-spa',
        stopKind: 'blocked_action',
      },
      t0,
    );
    expect(blockedStop.stop_kind).toBe('blocked_action');
    expect(blockedStop.id).not.toBe(challengeStop.id);
    const reusedBlockedStop = await recordChallengeStop(
      db,
      {
        jobId,
        site: 'shop.example',
        url: 'https://shop.example/checkout',
        fallbackUrl: 'https://shop.example/checkout',
        documentLoader: 'loader-spa',
        stopKind: 'blocked_action',
      },
      t0,
    );
    expect(reusedBlockedStop.id).toBe(blockedStop.id);
  });
});
