import { testLoginStore } from './testing/login-store.js';
import * as loginStoreModule from './login-store.js';
import { configureBrowserAccess } from './testing/browser-access.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { createBrowserQueue } from './index.js';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-cancel-tests');
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
  GROUPS_DIR: `${root}/groups`,
}));
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createPendingApproval,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getDeliveryAdapter, setDeliveryAdapter } from '../../delivery.js';
import { resolveSystemSession, sessionDir } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { getApprovalHandler } from '../approvals/primitive.js';
import '../gws-ea-profile/index.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import './index.js';
import * as credentialOps from './credential-operations.js';
import * as decisionApproval from './decision-approval.js';
import {
  SETTLE_HOLD_APPROVAL_ACTION,
  applyPrincipalHoldSettlement,
  configureBrowserDelegateHooks,
  handleErrandReport,
  handleManageBrowserErrand,
  handleRequestPrincipal,
  handleSettleBrowserHold,
  handleStartBrowserErrand,
} from './delegate.js';
import { needsErrandPage } from './errand-activity.js';
import { ErrandControlCoordinator, hasCancelRequested } from './errands.js';
import { SiteLeaseStore } from './leases.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import * as paymentOrchestrator from './payment-orchestrator.js';
import { BrowserStore } from './db.js';
import {
  browserDelegateGuard,
  cancelBrowserJob,
  cancelBrowserJobInTransaction,
  configureBrowserCancellation,
  finishBrowserJobCancellation,
  finishRequestedCancellation,
  readBrowserJob,
  sweepBrowserJobSessions,
} from './cancel.js';
import { getSession, updateSession } from '../../db/sessions.js';
import { guard } from '../../guard/index.js';
import { browserWatchesMigration } from './migration.js';
import { deliverAction as send, refusal } from './testing/delivery-answer.js';
import { loginsPageGuard } from './web/mount.js';
import { credentialAttempts } from './credential-attempts.js';
import { browserAvailability } from './availability.js';

let session: Session;
beforeEach(async () => {
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
  useAvailableBrowser();
  await runMigrations(await initTestDb());
  for (const id of ['main', 'browser'])
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  await getDb().run(
    `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
    'main',
    'browser',
  );
  session = (await resolveSystemSession('browser', 'system:a2a:main:cancel')).session;
  const queue = createBrowserQueue(new BrowserStore(), {
    pageForJob: async () => {
      throw new Error('Cancellation must not open a page');
    },
    connection: async () => {
      throw new Error('Cancellation must not launch Chrome');
    },
    discardPage: async () => undefined,
    closeJob: async () => undefined,
    withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    onDisconnected: () => () => undefined,
  });
  configureBrowserCancellation(queue);
});
afterEach(async () => {
  delete process.env.GWS_EA_BROWSER_ROOT;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

it('admits canonical main alone and denies browser delegation while the operator policy is disabled', async () => {
  const file = `${root}/browser`;
  fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });

  process.env.GWS_EA_BROWSER_ROOT = file;
  expect(
    await guard(browserDelegateGuard, { actor: { kind: 'agent', agentGroupId: 'main' }, payload: {} }),
  ).toMatchObject({ effect: 'allow' });
  for (const agentGroupId of ['browser', 'external', 'other'])
    expect(await guard(browserDelegateGuard, { actor: { kind: 'agent', agentGroupId }, payload: {} })).toMatchObject({
      effect: 'deny',
    });
  vi.stubEnv('GWS_EA_BROWSER_ROOT', '');
  expect(
    await guard(browserDelegateGuard, { actor: { kind: 'agent', agentGroupId: 'main' }, payload: {} }),
  ).toMatchObject({ effect: 'deny' });
});

it('creates the job on first reference and derives state freshly from held work', async () => {
  expect(await readBrowserJob(session.thread_id!)).toMatchObject({ state: 'idle' });
  await getDb().run(
    "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES (?, ?, 'idle', ?)",
    'merchant.example',
    session.thread_id,
    new Date().toISOString(),
  );
  expect(await readBrowserJob(session.thread_id!)).toMatchObject({
    state: 'working',
    held_sites: ['merchant.example'],
  });
});

it('cancels at the host, releases site leases and refuses later browser use', async () => {
  const thread = session.thread_id!;
  await readBrowserJob(thread);
  await getDb().run(
    "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES (?, ?, 'active', ?)",
    'merchant.example',
    thread,
    new Date().toISOString(),
  );
  expect(await cancelBrowserJob(thread)).toMatchObject({ status: 'cancelled', thread });
  expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases')).toEqual([]);
  expect(await readBrowserJob(thread)).toMatchObject({ state: 'cancelled' });
  expect(await new BrowserStore().jobForSession(session)).toBeUndefined();
  expect(await cancelBrowserJob(thread)).toMatchObject({ status: 'already_cancelled' });
  await expect(cancelBrowserJob('system:a2a:someone:foreign')).rejects.toThrow('browser job');
});

it('closes both idle and cancelled sessions at fourteen days while retaining their durable jobs', async () => {
  const now = new Date();
  const old = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const cancelledSession = (await resolveSystemSession('browser', 'system:a2a:main:cancel-old')).session;
  const idleJob = (await readBrowserJob(session.thread_id!))!.job;
  const cancelledJob = (await readBrowserJob(cancelledSession.thread_id!))!.job;
  await getDb().run(
    "UPDATE gws_ea_browser_errands SET controller='reconciling', reconciliation_required=1 WHERE id=?",
    cancelledJob.id,
  );
  await cancelBrowserJob(cancelledJob.thread_id);
  for (const [jobId, sessId] of [
    [idleJob.id, session.id],
    [cancelledJob.id, cancelledSession.id],
  ]) {
    await getDb().run('UPDATE gws_ea_browser_errands SET created_at = ?, updated_at = ? WHERE id = ?', old, old, jobId);
    await getDb().run('UPDATE sessions SET created_at = ?, last_active = ? WHERE id = ?', old, old, sessId);
  }
  await sweepBrowserJobSessions(new Date(now.getTime() - 1).toISOString());
  expect((await getSession(session.id))?.status).toBe('active');
  expect((await getSession(cancelledSession.id))?.status).toBe('active');
  await sweepBrowserJobSessions(now.toISOString());
  expect((await getSession(session.id))?.status).toBe('closed');
  expect((await getSession(cancelledSession.id))?.status).toBe('closed');
  expect(await new BrowserStore().getJob(idleJob.id)).toBeDefined();
  expect(await new BrowserStore().getJob(cancelledJob.id)).toBeDefined();
});

it.each(['agent', 'reconciling'] as const)(
  'keeps the %s tab while delivery is pending after the principal leaves',
  (controller) => {
    const errand = { controller, pending_handback_epoch: 3, input_draining: 0, hold_expires_at: null } as const;
    expect(needsErrandPage(errand)).toBe(true);
    expect(needsErrandPage({ ...errand, pending_handback_epoch: null })).toBe(false);
  },
);

it.each(['triggered', 'blocked', 'outcome_unknown', 'unknown', 'waiting', 'handback', 'decision', 'reconciling'])(
  'retains an idle worker for unresolved %s work',
  async (kind) => {
    const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const db = getDb();
    const job = (await readBrowserJob(session.thread_id!))!.job;
    switch (kind) {
      case 'unknown':
        await db.run("UPDATE gws_ea_browser_errands SET effect_state = 'unknown' WHERE id = ?", job.id);
        break;
      case 'reconciling':
        await db.run("UPDATE gws_ea_browser_errands SET controller = 'reconciling' WHERE id = ?", job.id);
        break;
      case 'waiting':
        await db.run('UPDATE gws_ea_browser_errands SET waiting_for_profile = 1 WHERE id = ?', job.id);
        break;
      case 'handback':
        await db.run('UPDATE gws_ea_browser_errands SET pending_handback_epoch = 1 WHERE id = ?', job.id);
        break;
      case 'decision':
        await db.run(
          `INSERT INTO gws_ea_browser_decisions
        (id,errand_id,control_epoch,mandate_revision,kind,status,prompt_json,created_at)
        VALUES ('d',?,1,1,'decide','answered','{}',?)`,
          job.id,
          old,
        );
        break;
      default:
        await db.run(
          `INSERT INTO gws_ea_browser_watches
        (id,job_id,site,address,bounds_json,status,booking_parameters_json,next_check_at,created_at,updated_at)
        VALUES ('w',?,'dining.example','https://dining.example/','{}',?,'{}',?,?,?)`,
          job.id,
          kind,
          old,
          old,
          old,
        );
    }
    await db.run('UPDATE gws_ea_browser_errands SET created_at = ?, updated_at = ? WHERE id = ?', old, old, job.id);
    await db.run('UPDATE sessions SET created_at = ?, last_active = ? WHERE id = ?', old, old, session.id);
    await sweepBrowserJobSessions();
    expect((await getSession(session.id))?.status).toBe('active');
  },
);

it('keeps a session whose activity changed after inspection and never closes a pending request', async () => {
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const store = new BrowserStore();
  const job = (await readBrowserJob(session.thread_id!))!.job;
  await store.db.run('UPDATE gws_ea_browser_errands SET created_at = ?, updated_at = ? WHERE id = ?', old, old, job.id);
  await store.db.run('UPDATE sessions SET created_at = ?, last_active = ? WHERE id = ?', old, old, session.id);
  const transaction = store.db.transaction.bind(store.db);
  const spy = vi.spyOn(store.db, 'transaction').mockImplementationOnce(async (operation) => {
    await updateSession(session.id, { last_active: new Date().toISOString() });
    return transaction(operation);
  });
  await sweepBrowserJobSessions(new Date().toISOString(), store);
  spy.mockRestore();
  expect((await getSession(session.id))?.status).toBe('active');
  await store.accept(job, session, 'queued', 'browser', {}, 90_000);
  await store.db.run('UPDATE gws_ea_browser_errands SET updated_at = ? WHERE id = ?', old, job.id);
  await updateSession(session.id, { last_active: old });
  await sweepBrowserJobSessions(new Date().toISOString(), store);
  expect((await getSession(session.id))?.status).toBe('active');
});

it('derives awaiting and watching state and cancels watches before a later tick can book', async () => {
  if (!(await getDb().hasTable('gws_ea_browser_watches'))) await browserWatchesMigration.up(getDb());
  const job = (await readBrowserJob(session.thread_id!))!.job;
  const at = new Date().toISOString();
  await getDb().run(
    `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,status,created_at,updated_at,next_check_at) VALUES('watch',?,'resy.com','https://resy.com/venue','{}','awaiting_principal',?,?,?)`,
    job.id,
    at,
    at,
    at,
  );
  expect(await readBrowserJob(job.id)).toMatchObject({ state: 'awaiting_principal' });
  await getDb().run("UPDATE gws_ea_browser_watches SET status='armed'");
  expect(await readBrowserJob(job.id)).toMatchObject({ state: 'watching' });
  await cancelBrowserJob(job.id);
  expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'watch')).toEqual({
    status: 'cancelled',
  });
});

it('finishes detached watch cards when decision card retirement fails during cancellation', async () => {
  const job = (await readBrowserJob(session.thread_id!))!.job;
  const at = new Date().toISOString();
  await getDb().run(
    `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,status,created_at,updated_at,next_check_at)
     VALUES('watch',?,'shop.example','https://shop.example/stock','{}','awaiting_principal',?,?,?)`,
    job.id,
    at,
    at,
    at,
  );
  await createPendingApproval({
    approval_id: 'watch-card',
    request_id: 'watch-setup',
    action: 'browser_watch_setup',
    payload: JSON.stringify({ watchId: 'watch' }),
    created_at: at,
    title: 'Watch for stock?',
    options_json: '[]',
  });
  const retire = vi.spyOn(decisionApproval, 'retireClosedDecisionCards').mockRejectedValueOnce(new Error('busy'));

  await expect(cancelBrowserJob(job.id)).resolves.toMatchObject({ status: 'cancelled' });
  expect(retire).toHaveBeenCalledWith(job.id);
  expect(
    await getDb().get(
      'SELECT status, approval_finished_at FROM gws_ea_browser_watches WHERE approval_id = ?',
      'watch-card',
    ),
  ).toEqual({ status: 'cancelled', approval_finished_at: expect.any(String) });
});

describe('cancelling a job with credential attempts', () => {
  const ids = new Map<string, string>();
  beforeEach(() => ids.clear());
  const insert = async (label: string, jobId: string, phase: string): Promise<void> => {
    const origin = 'https://accounts.shop.example';
    const result = await credentialAttempts.prepareSignup({ jobId, origin, username: `${label}@example.com` });
    if (result.status !== 'prepared') throw new Error(result.status);
    const id = result.attempt.id;
    ids.set(label, id);
    if (phase !== 'saved') {
      await credentialAttempts.disclose(id, { jobId, origin });
      if (phase === 'awaiting_verification') await credentialAttempts.markAwaitingVerification(id);
      else if (phase === 'unknown') await credentialAttempts.markUnknown(id);
      else if (phase === 'finalized') await credentialAttempts.confirm(id, { signal: 'account_page' });
    }
  };
  const phases = async () =>
    Object.fromEntries(
      await Promise.all([...ids].map(async ([label, id]) => [label, (await credentialAttempts.get(id))?.phase])),
    );
  const closed: string[] = [];
  beforeEach(() => {
    closed.length = 0;
  });
  const queue = () =>
    createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('This test must not open a page');
      },
      connection: async () => {
        throw new Error('This test must not launch Chrome');
      },
      discardPage: async () => undefined,
      closeJob: async (jobId: string) => {
        closed.push(jobId);
      },
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });

  it('abandons every attempt nothing was disclosed for, and cancels at once', async () => {
    const job = (await readBrowserJob(session.thread_id!))!.job;
    await insert('saved', job.id, 'saved');
    await insert('finished', job.id, 'finalized');
    expect(await cancelBrowserJob(job.thread_id)).toMatchObject({ status: 'cancelled' });
    expect(await phases()).toEqual({ finished: 'finalized', saved: 'rejected' });
  });

  it('answers in_progress across disclosed phases (exposed, awaiting_verification, unknown), keeps its site, and finishes once settled', async () => {
    const job = (await readBrowserJob(session.thread_id!))!.job;
    await getDb().run(
      "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES ('shop.example', ?, 'active', ?)",
      job.id,
      new Date().toISOString(),
    );
    await insert('disclosed', job.id, 'exposed');
    await insert('unused', job.id, 'saved');
    expect(await cancelBrowserJob(job.thread_id)).toMatchObject({ status: 'in_progress' });
    const store = new BrowserStore();
    expect(await store.getJob(job.id)).toMatchObject({ cancelled: 0, cancel_requested: 1 });
    expect(await phases()).toEqual({ disclosed: 'exposed', unused: 'rejected' });
    expect(await readBrowserJob(job.thread_id)).toMatchObject({ state: 'working', held_sites: ['shop.example'] });
    const id = ids.get('disclosed')!;
    // While exposed, awaiting_verification, or unknown, cancellation stays in progress and keeps the site lease.
    for (const advance of [
      async () => undefined,
      async () => {
        await credentialAttempts.markAwaitingVerification(id);
      },
      async () => {
        await credentialAttempts.markUnknown(id);
      },
    ]) {
      await advance();
      await finishRequestedCancellation(job.id, queue());
      expect((await store.getJob(job.id))?.cancelled).toBe(0);
    }
    await credentialAttempts.markRejected(id);
    await finishRequestedCancellation(job.id, queue());
    expect((await store.getJob(job.id))?.cancelled).toBe(1);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases')).toEqual([]);
    expect(closed).toContain(job.id);
    expect(await cancelBrowserJob(job.thread_id)).toMatchObject({ status: 'already_cancelled' });
  });

  it('discards unused credentials before interrupting pending work and closing its page', async () => {
    const job = (await readBrowserJob(session.thread_id!))!.job;
    await insert('unused-cleanup', job.id, 'saved');
    const activeQueue = queue();
    await activeQueue.store.accept(job, session, 'cancel-cleanup', 'browser', {}, 90_000);
    const result = await activeQueue.store.db.transaction(() =>
      cancelBrowserJobInTransaction(job.thread_id, activeQueue.store),
    );
    expect(await credentialAttempts.get(ids.get('unused-cleanup')!)).toMatchObject({ phase: 'rejected' });
    await finishBrowserJobCancellation(result, activeQueue);
    expect(await activeQueue.store.pending(job.id)).toEqual([]);
    expect(closed).toContain(job.id);
    expect(await activeQueue.store.undelivered(job.id)).toEqual([]);
  });

  it('never closes the session of a job whose credential attempt is unresolved', async () => {
    const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const job = (await readBrowserJob(session.thread_id!))!.job;
    await insert('unresolved', job.id, 'unknown');
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET created_at = ?, updated_at = ? WHERE id = ?',
      old,
      old,
      job.id,
    );
    await getDb().run('UPDATE sessions SET created_at = ?, last_active = ? WHERE id = ?', old, old, session.id);
    await sweepBrowserJobSessions(new Date().toISOString());
    expect((await getSession(session.id))?.status).toBe('active');
    await credentialAttempts.markRejected(ids.get('unresolved')!);
    await sweepBrowserJobSessions(new Date().toISOString());
    expect((await getSession(session.id))?.status).toBe('closed');
  });
});

describe('an explicitly granted second agent group', () => {
  let main: Session;
  let research: Session;
  let other: Session;
  let mainThread: string;
  let researchThread: string;
  beforeEach(async () => {
    for (const id of ['research', 'other'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    const file = `${root}/browser`;
    fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });

    await configureBrowserAccess(file, ['research']);
    main = (await resolveSystemSession('main', 'system:test:main')).session;
    research = (await resolveSystemSession('research', 'system:test:research')).session;
    other = (await resolveSystemSession('other', 'system:test:other')).session;
    mainThread = session.thread_id!;
    researchThread = (await resolveSystemSession('browser', 'system:a2a:research:errand')).session.thread_id!;
  });

  it('isolates main and granted group jobs, manages its own jobs, and grants logins page access', async () => {
    const mainJob = (await readBrowserJob(mainThread))!.job;
    const researchJob = (await readBrowserJob(researchThread))!.job;
    expect(mainJob.source_agent_group_id).toBe('main');
    expect(researchJob.source_agent_group_id).toBe('research');
    for (const [from, errandId] of [
      [main, researchJob.id],
      [research, mainJob.id],
    ] as const) {
      expect(refusal(await send(from, 'manage_browser_errand', { errand_id: errandId, operation: 'cancel' }))).toBe(
        'You can manage only browser errands started by your own agent group.',
      );
      expect(refusal(await send(from, 'manage_browser_errand', { errand_id: errandId, operation: 'read' }))).toBe(
        'You can manage only browser errands started by your own agent group.',
      );
    }
    expect(
      await send(research, 'manage_browser_errand', { errand_id: researchJob.id, operation: 'cancel' }),
    ).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    });
    expect(await readBrowserJob(mainThread)).toMatchObject({ state: 'idle' });
    for (const [agentGroupId, effect] of [
      ['research', 'allow'],
      ['main', 'allow'],
      ['other', 'deny'],
    ] as const)
      expect(await guard(loginsPageGuard, { actor: { kind: 'agent', agentGroupId }, payload: {} })).toMatchObject({
        effect,
      });
  });

  it('cancels only its own job while Chrome is unavailable, retaining access and ownership checks', async () => {
    const job = (await readBrowserJob(researchThread))!.job;
    await readBrowserJob(mainThread);
    const at = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,status,created_at,updated_at,next_check_at) VALUES('offline-watch',?,'resy.com','https://resy.com/venue','{}','awaiting_principal',?,?,?)`,
      job.id,
      at,
      at,
      at,
    );
    await createPendingApproval({
      approval_id: 'offline-watch-card',
      request_id: 'offline-watch-setup',
      action: 'browser_watch_setup',
      payload: JSON.stringify({ watchId: 'offline-watch' }),
      created_at: at,
      title: 'Watch for a table?',
      options_json: '[]',
    });
    vi.mocked(browserAvailability).mockResolvedValue({ available: false, reason: 'chrome-missing' });

    expect(refusal(await send(main, 'manage_browser_errand', { errand_id: job.id, operation: 'cancel' }))).toBe(
      'You can manage only browser errands started by your own agent group.',
    );
    expect(refusal(await send(other, 'manage_browser_errand', { errand_id: job.id, operation: 'cancel' }))).toMatch(
      /browser access|errands/u,
    );
    expect(refusal(await send(session, 'manage_browser_errand', { errand_id: job.id, operation: 'cancel' }))).toMatch(
      /browser access|errands/u,
    );
    await configureBrowserAccess(`${root}/browser`, []);
    expect(refusal(await send(research, 'manage_browser_errand', { errand_id: job.id, operation: 'cancel' }))).toMatch(
      /browser access|errands/u,
    );
    await configureBrowserAccess(`${root}/browser`, ['research']);
    const cancelled = await send(research, 'manage_browser_errand', {
      errand_id: job.id,
      operation: 'cancel',
    });
    expect(refusal(cancelled)).toBeUndefined();
    expect(cancelled).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    });
    expect(await readBrowserJob(mainThread)).toMatchObject({ state: 'idle' });
    expect(await readBrowserJob(researchThread)).toMatchObject({ state: 'cancelled' });
    expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'offline-watch')).toEqual({
      status: 'cancelled',
    });
    expect(
      await getDb().get('SELECT approval_id FROM pending_approvals WHERE approval_id=?', 'offline-watch-card'),
    ).toBeUndefined();
    expect(
      await guard(browserDelegateGuard, {
        actor: { kind: 'agent', agentGroupId: research.agent_group_id },
        payload: {},
      }),
    ).toMatchObject({ effect: 'deny' });
  });

  it('rolls back cancelBrowserJob and finishRequestedCancellation when cancelErrand fails with a non-not_found error', async () => {
    const errandId = 'errand-cancel-rollback';
    const thread = `system:browser:${errandId}`;
    const errandSession = (await resolveSystemSession('browser', thread)).session;
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      id: errandId,
      threadId: thread,
      browserSessionId: errandSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Concurrent cancel test',
      goal: 'Verify rollback on stale_epoch',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    expect(created.ok).toBe(true);
    const now = new Date().toISOString();
    await getDb().run(
      "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES (?, ?, 'active', ?)",
      'merchant.example',
      errandId,
      now,
    );

    const cancelSpy = vi.spyOn(ErrandControlCoordinator.prototype, 'cancelErrand').mockResolvedValue({
      ok: false,
      code: 'stale_epoch',
      message: 'Browser errand state changed concurrently',
    });

    await expect(cancelBrowserJob(thread)).rejects.toThrow(`Failed to cancel browser errand ${errandId}: stale_epoch`);
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    expect(await getDb().all('SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ?', errandId)).toEqual([
      { site: 'merchant.example' },
    ]);

    await getDb().run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true }),
      errandId,
    );
    const queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('Cancellation must not open a page');
      },
      connection: async () => {
        throw new Error('Cancellation must not launch Chrome');
      },
      discardPage: async () => undefined,
      closeJob: async () => undefined,
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });
    await expect(finishRequestedCancellation(errandId, queue)).rejects.toThrow(
      `Failed to cancel browser errand ${errandId}: stale_epoch`,
    );
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
    expect(await getDb().all('SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ?', errandId)).toEqual([
      { site: 'merchant.example' },
    ]);

    cancelSpy.mockRestore();
  });
});

describe('errand delegation, cancellation, and hold settlement invariants', () => {
  let mainSession: Session;
  let researchSession: Session;
  const prevAdapter = { current: getDeliveryAdapter() };

  async function seedPrincipal(userId: string, platformId: string): Promise<void> {
    const now = new Date().toISOString();
    await upsertUser({ id: userId, kind: 'human', display_name: userId, created_at: now });
    await createMessagingGroup({
      id: `dm-${platformId}`,
      channel_type: 'slack',
      platform_id: platformId,
      name: `DM ${platformId}`,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await upsertUserDm({
      user_id: userId,
      channel_type: 'slack',
      messaging_group_id: `dm-${platformId}`,
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(userId, now);
  }

  beforeEach(async () => {
    const file = `${root}/browser`;
    fs.mkdirSync(file, { recursive: true, mode: 0o700 });
    await createAgentGroup({
      id: 'research',
      name: 'research',
      folder: 'research',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await configureBrowserAccess(file, ['research']);
    mainSession = (await resolveSystemSession('main', 'system:test:delegate-main')).session;
    researchSession = (await resolveSystemSession('research', 'system:test:delegate-research')).session;
    await seedPrincipal('slack:U_PRINCIPAL_1', 'D_PRINCIPAL_1');
    prevAdapter.current = getDeliveryAdapter();
    let msgCount = 0;
    setDeliveryAdapter({ deliver: vi.fn(async () => `card-msg-${++msgCount}`) });
    configureBrowserDelegateHooks({ wakeSession: async () => true });
  });

  afterEach(() => {
    configureBrowserDelegateHooks({});
    if (prevAdapter.current) setDeliveryAdapter(prevAdapter.current);
  });

  it('preserves cancel_requested across agent reports and never cancels a completed errand', async () => {
    const started = await handleStartBrowserErrand(
      {
        title: 'Deferred cancel check',
        goal: 'Check hotel availability',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const errand = (await coordinator.getErrand(errandId))!;
    const browserSession = (await getSession(errand.browser_session_id!))!;

    const prepared = await credentialAttempts.prepareSignup({
      jobId: errandId,
      origin: 'https://accounts.hotel.example',
      username: 'juno@hotel.example',
    });
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    await credentialAttempts.disclose(prepared.attempt.id, {
      jobId: errandId,
      origin: 'https://accounts.hotel.example',
    });

    expect(await cancelBrowserJob(errand.thread_id)).toMatchObject({ status: 'in_progress' });
    expect(hasCancelRequested((await coordinator.getErrand(errandId))!.latest_facts_json)).toBe(true);

    // Subsequent agent report (even trying to clear cancel_requested) preserves cancel_requested: true.
    await handleErrandReport(
      {
        status: 'update',
        summary: 'Still processing verification.',
        facts: { step: 2, cancel_requested: false },
      },
      browserSession,
    );
    const afterUpdate = (await coordinator.getErrand(errandId))!;
    expect(hasCancelRequested(afterUpdate.latest_facts_json)).toBe(true);
    expect(JSON.parse(afterUpdate.latest_facts_json!)).toMatchObject({ step: 2, cancel_requested: true });

    // Completing the errand preserves cancel_requested, blocks finishRequestedCancellation, and refuses manage cancel.
    await handleErrandReport(
      { status: 'completed', summary: 'Finished.', facts: { confirmation: 'CONF-1' } },
      browserSession,
    );
    expect((await coordinator.getErrand(errandId))?.controller).toBe('completed');
    expect(hasCancelRequested((await coordinator.getErrand(errandId))!.latest_facts_json)).toBe(true);

    await credentialAttempts.markUnknown(prepared.attempt.id);
    await credentialAttempts.markRejected(prepared.attempt.id);
    const closedJobs: string[] = [];
    const queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('unused');
      },
      connection: async () => {
        throw new Error('unused');
      },
      discardPage: async () => undefined,
      closeJob: async (id) => {
        closedJobs.push(id);
      },
      withActivity: <T>(op: () => Promise<T>): Promise<T> => op(),
      onDisconnected: () => () => undefined,
    });
    await finishRequestedCancellation(errandId, queue);
    expect((await coordinator.getErrand(errandId))?.controller).toBe('completed');
    expect(closedJobs).toEqual([]);

    expect(await cancelBrowserJob(errand.thread_id)).toMatchObject({ status: 'already_completed' });
    await expect(handleManageBrowserErrand({ errand_id: errandId, operation: 'cancel' }, mainSession)).rejects.toThrow(
      /completed/iu,
    );
  });

  it('passes errand.id for release_credential_hold and allows main to release orphaned holds without an errand row', async () => {
    const spy = vi
      .spyOn(credentialOps, 'credentialAuthorityRequest')
      .mockResolvedValue({ status: 'awaiting_principal' });
    const started = await handleStartBrowserErrand(
      {
        title: 'Credential release test',
        goal: 'Sign up',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      researchSession,
    );
    const errandId = String(started.errand_id);

    // Existing errand: passes errand.id (NOT thread_id).
    await handleSettleBrowserHold(
      { errand_id: errandId, disposition: 'release_credential_hold', hold_id: 'ca-live-1' },
      researchSession,
    );
    expect(spy).toHaveBeenLastCalledWith(
      { thread: errandId, operation: 'release', authority: 'ca-live-1' },
      researchSession,
    );

    // Missing/deleted errand (orphaned hold): non-main is forbidden; main passes through even with omitted errand_id.
    await expect(
      handleSettleBrowserHold(
        { errand_id: 'errand-deleted-1', disposition: 'release_credential_hold', hold_id: 'ca-orphan-1' },
        researchSession,
      ),
    ).rejects.toThrow(/owner or main/iu);
    await handleSettleBrowserHold({ disposition: 'release_credential_hold', hold_id: 'ca-orphan-1' }, mainSession);
    expect(spy).toHaveBeenLastCalledWith({ thread: '', operation: 'release', authority: 'ca-orphan-1' }, mainSession);
  });

  it('rejects prototype property names in request_principal and reports missing_files from errand_report', async () => {
    const started = await handleStartBrowserErrand(
      {
        title: 'File and kind validation',
        goal: 'Validate attachments and decision kinds',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const errand = (await new ErrandControlCoordinator(getDb()).getErrand(errandId))!;
    const browserSession = (await getSession(errand.browser_session_id!))!;

    await expect(
      handleRequestPrincipal({ kind: 'toString', title: 'Bad kind', summary: 'Prototype key' }, browserSession),
    ).rejects.toThrow(/kind must be/iu);
    await expect(
      handleRequestPrincipal({ kind: 'constructor', title: 'Bad kind', summary: 'Prototype key' }, browserSession),
    ).rejects.toThrow(/kind must be/iu);

    const reqId = 'report-req-1';
    const outboxDir = `${sessionDir(browserSession.agent_group_id, browserSession.id)}/outbox/${reqId}`;
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(`${outboxDir}/ok.txt`, 'verified-attachment');

    const reported = await handleErrandReport(
      {
        status: 'update',
        summary: 'Attached one good file and one missing file.',
        files: ['ok.txt', 'missing.txt'],
      },
      browserSession,
      reqId,
    );
    expect(reported).toMatchObject({
      status: 'recorded',
      errand_id: errandId,
      report_status: 'update',
      missing_files: ['missing.txt'],
    });
  });

  it('binds settle_browser_hold approvals to effectAttemptId, withdraws stale cards, isolates principal changes, and resumes payment reconciliation on replay', async () => {
    const started = await handleStartBrowserErrand(
      {
        title: 'Attempt-bound hold settlement',
        goal: 'Complete payment safely',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'pay_via_pay_tool'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const firstUnknown = await coordinator.markEffectUnknown(errandId, 'payment_attempt_1');
    if (!firstUnknown.ok) throw new Error('expected first unknown');
    const firstAttemptId = firstUnknown.errand.effect_attempt_id!;

    // Legacy email-receipt fields are rejected now that browser receipts are removed.
    await expect(
      handleSettleBrowserHold(
        { errand_id: errandId, disposition: 'confirm_placed', source: 'email', receipt_id: 'rcpt-1' },
        mainSession,
      ),
    ).rejects.toThrow(/Unknown settle_browser_hold field/iu);

    // Principal 1 opens a hold settlement card bound to firstAttemptId.
    const card1 = await handleSettleBrowserHold(
      { errand_id: errandId, disposition: 'confirm_not_placed', note: 'Checking bank' },
      mainSession,
    );
    expect(card1).toMatchObject({ status: 'awaiting_principal', errand_id: errandId });
    const approval1 = (await getDb().get<PendingApproval>(
      'SELECT * FROM pending_approvals WHERE approval_id = ?',
      String(card1.approval_id),
    ))!;
    expect(JSON.parse(approval1.payload)).toMatchObject({
      errandId,
      disposition: 'confirm_not_placed',
      effectAttemptId: firstAttemptId,
    });

    // Principal changes -> settlement card reuse must NOT return Principal 1's card!
    await seedPrincipal('slack:U_PRINCIPAL_2', 'D_PRINCIPAL_2');
    const card2 = await handleSettleBrowserHold(
      { errand_id: errandId, disposition: 'confirm_not_placed', note: 'Checking bank' },
      mainSession,
    );
    expect(card2).toMatchObject({ status: 'awaiting_principal', errand_id: errandId });
    expect(card2.approval_id).not.toBe(card1.approval_id);
    const approval2 = (await getDb().get<PendingApproval>(
      'SELECT * FROM pending_approvals WHERE approval_id = ?',
      String(card2.approval_id),
    ))!;
    expect(approval2.approver_user_id).toBe('slack:U_PRINCIPAL_2');

    // Disposing Attempt 1 withdraws open browser_settle_hold cards for this errand.
    const disposed1 = await applyPrincipalHoldSettlement({
      errandId,
      disposition: 'confirm_not_placed',
      expectedEpoch: firstUnknown.errand.control_epoch,
      expectedAttemptId: firstAttemptId,
    });
    expect(disposed1.ok).toBe(true);
    expect(
      await getDb().all('SELECT approval_id FROM pending_approvals WHERE action = ?', SETTLE_HOLD_APPROVAL_ACTION),
    ).toEqual([]);

    // Attempt 2 starts at the SAME control_epoch!
    const secondUnknown = await coordinator.markEffectUnknown(errandId, 'payment_attempt_2');
    if (!secondUnknown.ok) throw new Error('expected second unknown');
    const secondAttemptId = secondUnknown.errand.effect_attempt_id!;
    expect(secondAttemptId).not.toBe(firstAttemptId);
    expect(secondUnknown.errand.control_epoch).toBe(firstUnknown.errand.control_epoch);

    // Replaying a stale approval (even if already flipped to 'approved') bound to firstAttemptId MUST NOT settle Attempt 2!
    await getDb().run(
      `INSERT INTO pending_approvals (
         approval_id, request_id, action, payload, created_at, status, title, options_json, approver_user_id
       ) VALUES (?, ?, ?, ?, ?, 'approved', ?, '[]', ?)`,
      approval2.approval_id,
      approval2.request_id,
      approval2.action,
      approval2.payload,
      approval2.created_at,
      approval2.title,
      approval2.approver_user_id,
    );
    const handler = getApprovalHandler(SETTLE_HOLD_APPROVAL_ACTION)!;
    await handler({
      session: mainSession,
      payload: JSON.parse(approval2.payload) as Record<string, unknown>,
      approval: { ...approval2, status: 'approved' },
      userId: 'slack:U_PRINCIPAL_2',
      notify: async () => undefined,
    });
    expect((await coordinator.getErrand(errandId))?.effect_state).toBe('unknown');
    expect((await coordinator.getErrand(errandId))?.effect_attempt_id).toBe(secondAttemptId);

    // Interrupted approval replay: mark approval3 'approved' (as the approval framework does before invoking a restartSafe handler),
    // commit disposeUnknownEffect while payment intent stays 'unconfirmed', then replay the approval handler and verify reconciliation finishes!
    const now = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
         state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-crash-1', ?, 'req-pi-1', 1, 'shop.example', 'link', 'host_card', 'card', 'unconfirmed', 0, 'idem-crash-1', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );
    const card3 = await handleSettleBrowserHold({ errand_id: errandId, disposition: 'confirm_placed' }, mainSession);
    await getDb().run(
      "UPDATE pending_approvals SET status = 'approved' WHERE approval_id = ?",
      String(card3.approval_id),
    );
    const approval3 = (await getDb().get<PendingApproval>(
      'SELECT * FROM pending_approvals WHERE approval_id = ?',
      String(card3.approval_id),
    ))!;
    // Simulate host crash right after disposeUnknownEffect committed, before payment reconciliation ran.
    const preCrash = await coordinator.disposeUnknownEffect(
      errandId,
      secondUnknown.errand.control_epoch,
      'already_submitted',
      new Date(),
      { source: 'principal_approval', approval_id: approval3.approval_id },
      { expectedAttemptId: secondAttemptId, capturedPaymentIntentIds: ['pi-crash-1'] },
    );
    expect(preCrash.ok).toBe(true);
    expect((await new PaymentIntentStore(getDb()).get('pi-crash-1'))?.state).toBe('unconfirmed');

    // Replay approval handler after restart -> reconciles pi-crash-1 to 'committed'.
    await handler({
      session: mainSession,
      payload: JSON.parse(approval3.payload) as Record<string, unknown>,
      approval: approval3,
      userId: 'slack:U_PRINCIPAL_2',
      notify: async () => undefined,
    });
    expect((await new PaymentIntentStore(getDb()).get('pi-crash-1'))?.state).toBe('committed');
  });

  it('closes aged completed errands with cancel_requested while skipping nonterminal cancel_requested errands', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const coordinator = new ErrandControlCoordinator(getDb());

    const completedSession = (await resolveSystemSession('browser', 'system:a2a:main:completed-cancel-flag')).session;
    const completedCreated = await coordinator.createErrand({
      id: 'errand-completed-cancel-flag',
      threadId: completedSession.thread_id!,
      browserSessionId: completedSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Completed with cancel flag',
      goal: 'Finish before sweep',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    expect(completedCreated.ok).toBe(true);
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true }),
      'errand-completed-cancel-flag',
    );
    const completed = await coordinator.completeErrand({
      errandId: 'errand-completed-cancel-flag',
      reportJson: JSON.stringify({ status: 'completed', summary: 'Completed despite prior cancel request.' }),
    });
    expect(completed.ok).toBe(true);
    expect((await coordinator.getErrand('errand-completed-cancel-flag'))?.controller).toBe('completed');
    expect(hasCancelRequested((await coordinator.getErrand('errand-completed-cancel-flag'))!.latest_facts_json)).toBe(
      true,
    );

    const activeSession = (await resolveSystemSession('browser', 'system:a2a:main:active-cancel-flag')).session;
    const activeCreated = await coordinator.createErrand({
      id: 'errand-active-cancel-flag',
      threadId: activeSession.thread_id!,
      browserSessionId: activeSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Active with cancel flag',
      goal: 'Pending deferred cancellation',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    expect(activeCreated.ok).toBe(true);
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true }),
      'errand-active-cancel-flag',
    );

    for (const [id, sessId] of [
      ['errand-completed-cancel-flag', completedSession.id],
      ['errand-active-cancel-flag', activeSession.id],
    ]) {
      await getDb().run('UPDATE gws_ea_browser_errands SET created_at = ?, updated_at = ? WHERE id = ?', old, old, id);
      await getDb().run('UPDATE sessions SET created_at = ?, last_active = ? WHERE id = ?', old, old, sessId);
    }

    await sweepBrowserJobSessions(now.toISOString());
    expect((await getSession(completedSession.id))?.status).toBe('closed');
    expect((await getSession(activeSession.id))?.status).toBe('active');
  });

  it('holds site leases until interruptJob completes, then releases leases and wakes combined waiters', async () => {
    const leases = new SiteLeaseStore(getDb());
    const job = (await readBrowserJob(session.thread_id!))!.job;
    const waiterSession = (await resolveSystemSession('browser', 'system:a2a:main:lease-waiter')).session;
    const waiterJob = (await readBrowserJob(waiterSession.thread_id!))!.job;

    expect((await leases.acquire(job.id, 'https://shop.example/cart', 'principal')).acquired).toBe(true);
    expect((await leases.acquire(waiterJob.id, 'https://shop.example/checkout', 'principal')).acquired).toBe(false);

    const closed: string[] = [];
    const woken: Array<{ jobIds: readonly string[]; eventId: string }> = [];
    const queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('unused');
      },
      connection: async () => {
        throw new Error('unused');
      },
      discardPage: async () => undefined,
      closeJob: async (jobId) => {
        closed.push(jobId);
      },
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });

    let leaseAcquireDuringInterrupt: boolean | undefined;
    vi.spyOn(queue, 'interruptJob').mockImplementation(async () => {
      const attempt = await leases.acquire('other-job', 'https://shop.example/other', 'principal');
      leaseAcquireDuringInterrupt = attempt.acquired;
    });
    vi.spyOn(queue, 'wakeWaiters').mockImplementation(async (jobIds, eventId) => {
      woken.push({ jobIds, eventId });
    });
    configureBrowserCancellation(queue);

    const cancelled = await cancelBrowserJob(job.thread_id);
    expect(cancelled.status).toBe('cancelled');
    expect(leaseAcquireDuringInterrupt).toBe(false);
    expect(closed).toEqual([job.id]);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([]);
    expect(woken).toEqual([
      { jobIds: expect.arrayContaining([waiterJob.id, 'other-job']), eventId: `cancel:${job.id}` },
    ]);
    expect(cancelled.waitingJobs).toEqual(expect.arrayContaining([waiterJob.id, 'other-job']));
    expect((await leases.acquire(waiterJob.id, 'https://shop.example/checkout', 'principal')).acquired).toBe(true);
  });

  it('retries interrupted cancellation teardown on already_cancelled when interruptJob rejects once', async () => {
    const leases = new SiteLeaseStore(getDb());
    const job = (await readBrowserJob(session.thread_id!))!.job;
    const waiterSession = (await resolveSystemSession('browser', 'system:a2a:main:retry-waiter')).session;
    const waiterJob = (await readBrowserJob(waiterSession.thread_id!))!.job;

    expect((await leases.acquire(job.id, 'https://retry.example/item', 'principal')).acquired).toBe(true);
    expect((await leases.acquire(waiterJob.id, 'https://retry.example/item', 'principal')).acquired).toBe(false);

    const closed: string[] = [];
    const woken: Array<{ jobIds: readonly string[]; eventId: string }> = [];
    const queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('unused');
      },
      connection: async () => {
        throw new Error('unused');
      },
      discardPage: async () => undefined,
      closeJob: async (jobId) => {
        closed.push(jobId);
      },
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });

    const interruptSpy = vi
      .spyOn(queue, 'interruptJob')
      .mockRejectedValueOnce(new Error('transient interrupt failure'))
      .mockResolvedValue(undefined);
    const wakeSpy = vi.spyOn(queue, 'wakeWaiters').mockImplementation(async (jobIds, eventId) => {
      woken.push({ jobIds, eventId });
    });
    configureBrowserCancellation(queue);

    // First attempt commits cancellation in DB, then interruptJob rejects: lease stays held and teardown is deferred.
    await expect(cancelBrowserJob(job.thread_id)).rejects.toThrow('transient interrupt failure');
    expect(await getDb().all('SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([
      { site: 'retry.example' },
    ]);
    expect(closed).toEqual([]);
    expect(woken).toEqual([]);

    // Retry hits already_cancelled but finishes interruptJob, closeJob, lease release, and wakeWaiters.
    const retried = await cancelBrowserJob(job.thread_id);
    expect(retried.status).toBe('already_cancelled');
    expect(interruptSpy).toHaveBeenCalledTimes(2);
    expect(closed).toEqual([job.id]);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([]);
    expect(woken).toEqual([{ jobIds: [waiterJob.id], eventId: `cancel:${job.id}` }]);
    expect(retried.waitingJobs).toEqual([waiterJob.id]);

    // Subsequent call after cleanup completes is a clean no-op.
    const third = await cancelBrowserJob(job.thread_id);
    expect(third.status).toBe('already_cancelled');
    expect(interruptSpy).toHaveBeenCalledTimes(2);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
  });

  it('automatically retries cancellation teardown in-process with backoff after interruptJob rejects', async () => {
    vi.useFakeTimers();
    try {
      const leases = new SiteLeaseStore(getDb());
      const job = (await readBrowserJob(session.thread_id!))!.job;
      const waiterSession = (await resolveSystemSession('browser', 'system:a2a:main:auto-retry-waiter')).session;
      const waiterJob = (await readBrowserJob(waiterSession.thread_id!))!.job;

      expect((await leases.acquire(job.id, 'https://auto-retry.example/item', 'principal')).acquired).toBe(true);
      expect((await leases.acquire(waiterJob.id, 'https://auto-retry.example/item', 'principal')).acquired).toBe(false);

      const closed: string[] = [];
      const woken: Array<{ jobIds: readonly string[]; eventId: string }> = [];
      const queue = createBrowserQueue(new BrowserStore(), {
        pageForJob: async () => {
          throw new Error('unused');
        },
        connection: async () => {
          throw new Error('unused');
        },
        discardPage: async () => undefined,
        closeJob: async (jobId) => {
          closed.push(jobId);
        },
        withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
        onDisconnected: () => () => undefined,
      });

      const interruptSpy = vi
        .spyOn(queue, 'interruptJob')
        .mockRejectedValueOnce(new Error('transient interrupt failure 1'))
        .mockRejectedValueOnce(new Error('transient interrupt failure 2'))
        .mockResolvedValue(undefined);
      const wakeSpy = vi.spyOn(queue, 'wakeWaiters').mockImplementation(async (jobIds, eventId) => {
        woken.push({ jobIds, eventId });
      });
      configureBrowserCancellation(queue);

      // Caller still receives the initial rejection while lease remains held.
      await expect(cancelBrowserJob(job.thread_id)).rejects.toThrow('transient interrupt failure 1');
      expect(await getDb().all('SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([
        { site: 'auto-retry.example' },
      ]);
      expect(closed).toEqual([]);
      expect(woken).toEqual([]);

      // First automatic background retry fires at 1s, rejects once more, and schedules backoff retry at +2s.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(interruptSpy).toHaveBeenCalledTimes(2);
      expect(await getDb().all('SELECT site FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([
        { site: 'auto-retry.example' },
      ]);
      expect(woken).toEqual([]);

      // Backoff retry has not fired yet at +1.5s; fires at +2s and completes teardown without any manual cancel call.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(interruptSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(500);
      expect(interruptSpy).toHaveBeenCalledTimes(3);
      expect(closed).toEqual([job.id]);
      expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases WHERE job_id = ?', job.id)).toEqual([]);
      expect(woken).toEqual([{ jobIds: [waiterJob.id], eventId: `cancel:${job.id}` }]);
      expect((await leases.acquire(waiterJob.id, 'https://auto-retry.example/item', 'principal')).acquired).toBe(true);

      // No further retry timers remain scheduled after cleanup succeeds.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(interruptSpy).toHaveBeenCalledTimes(3);
      expect(wakeSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips agent-supplied cancel_requested from errand_report so finishRequestedCancellation cannot cancel the errand', async () => {
    const started = await handleStartBrowserErrand(
      {
        title: 'Spoofed cancel flag guard',
        goal: 'Ensure agent reports cannot self-cancel',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const errand = (await coordinator.getErrand(errandId))!;
    const browserSession = (await getSession(errand.browser_session_id!))!;

    await handleErrandReport(
      {
        status: 'update',
        summary: 'Attempted to forge cancel_requested',
        facts: { step: 1, cancel_requested: true },
      },
      browserSession,
    );

    const updated = (await coordinator.getErrand(errandId))!;
    expect(hasCancelRequested(updated.latest_facts_json)).toBe(false);
    expect(JSON.parse(updated.latest_facts_json!)).toEqual({ step: 1 });

    const queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('unused');
      },
      connection: async () => {
        throw new Error('unused');
      },
      discardPage: async () => undefined,
      closeJob: async () => undefined,
      withActivity: <T>(op: () => Promise<T>): Promise<T> => op(),
      onDisconnected: () => () => undefined,
    });
    await finishRequestedCancellation(errandId, queue);
    expect((await coordinator.getErrand(errandId))?.controller).toBe('agent');
  });

  it('allows the principal to settle an unknown effect marked when cancellation reconciliation reports alreadySubmitted', async () => {
    const started = await handleStartBrowserErrand(
      {
        title: 'Settled payment on cancel',
        goal: 'Recover settled payment after cancel',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'pay_via_pay_tool'] },
      },
      mainSession,
    );
    const errandId = String(started.errand_id);
    const coordinator = new ErrandControlCoordinator(getDb());
    const errand = (await coordinator.getErrand(errandId))!;
    const now = new Date().toISOString();

    await getDb().run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
         state, cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json, created_at, updated_at
       ) VALUES ('pi-cancel-settled', ?, 'req-cancel-settled', 1, 'shop.example', 'link', 'host_card', 'card', 'approved_ready', 0, 'idem-cancel-settled', 'ext-1', '{}', '{}', '{}', ?, ?)`,
      errandId,
      now,
      now,
    );

    vi.spyOn(paymentOrchestrator, 'reconcileRemotePaymentCancellation').mockImplementation(async (db, intent) => {
      await new PaymentIntentStore(db).markUnconfirmed(intent.id);
      return { cancelled: false, alreadySubmitted: true, reason: 'orphan_already_settled' };
    });

    const cancelled = await cancelBrowserJob(errand.thread_id);
    expect(cancelled.status).toBe('cancelled');

    const afterCancel = (await coordinator.getErrand(errandId))!;
    expect(afterCancel.controller).toBe('cancelled');
    expect(afterCancel.effect_state).toBe('unknown');
    expect(afterCancel.effect_attempt_id).toBe('pi-cancel-settled');

    const settled = await applyPrincipalHoldSettlement({
      errandId,
      disposition: 'confirm_placed',
      expectedEpoch: afterCancel.control_epoch,
      expectedAttemptId: 'pi-cancel-settled',
      proof: { source: 'principal_approval', approval_id: 'appr-cancel-settled' },
    });
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      expect(settled.errand.controller).toBe('cancelled');
      expect(settled.errand.effect_state).toBe('confirmed');
    }
    expect((await new PaymentIntentStore(getDb()).get('pi-cancel-settled'))?.state).toBe('committed');
  });
});
