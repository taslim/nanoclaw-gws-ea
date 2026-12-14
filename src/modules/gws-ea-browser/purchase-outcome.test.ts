import * as loginStores from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { createBrowserQueue, recoverAndStartBrowserQueue } from './index.js';
import { holdBrowserRequest, stopHeldBrowserRequests } from './testing/held-request.js';
import { useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
/**
 * Purchase outcomes against a real central DB and real session DBs: an attempt with no page
 * proof is unconfirmed and told once, main records its outcome through the one resolve function, and every edge
 * of the purchase state machine past the press settles the authority, the watch, the block and the waiting jobs.
 */
import fs from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), 'nanoclaw-browser-outcome-tests') };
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

import type { ResponseFrame } from '../../cli/frame.js';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getSession } from '../../db/sessions.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSession, withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { sweepExpiredApprovals } from '../approvals/index.js';
import { finalizeReject, resumeRejectedApprovals } from '../approvals/finalize.js';
import { requestApproval } from '../approvals/primitive.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { freePressScope, notifyPurchaseOutcome, PurchaseAuthorityError, PurchaseAuthorityStore } from './authority.js';
import type { BrowserExecutionContext } from './actions.js';
import type { FreeCheckout } from './merchant-read.js';
import {
  cancelBrowserJob,
  configureBrowserCancellation,
  finishRequestedCancellation,
  readBrowserJob,
} from './cancel.js';
import { BrowserStore, type BrowserJob } from './db.js';
import { GENERIC_FLOW_ID, type PurchaseFacts } from './fingerprint.js';
import { SiteLeaseStore } from './leases.js';
import * as browserNotices from './notices.js';
import {
  errand,
  notes,
  PRINCIPAL,
  principalReachable,
  seedAssistant,
  configurePrincipalBrowser,
} from './principal-fixture.js';
import { notifyPendingIncidents } from './incidents.js';
import { notifyPendingUnconfirmed, recordPurchaseOutcome } from './purchase-outcome.js';
import { recoverBrowserPurchases, registerBrowserPurchaseDelivery, resumeBrowserPurchaseCommits } from './purchase.js';

import { type BrowserQueue } from './queue.js';

const ALIAS = 'aya.web@example.test';
const SITE = 'pottery.example';

/** The pottery shop's checkout, as the generic signature reads it. */
function checkout(site = SITE): PurchaseFacts {
  return {
    flowId: GENERIC_FLOW_ID,
    site,
    origin: `https://${site}`,
    control: {
      label: 'Place order',
      locator: {
        role: 'button',
        name: 'Place order',
        ordinal: 0,
        count: 1,
        framePath: [],
        frameUrls: [`https://${site}/checkout/review`],
      },
    },
    account: 'guest checkout',
    items: [],
    currency: 'USD',
    totalMinor: 4200,
    dueNowMinor: 4200,
    cardEnding: '4242',
    address: null,
    commitments: [],
    generic: { guest: true, contactEmail: ALIAS, items: ['Celadon mug × 2'], payment: 'Visa ending in 4242' },
  };
}

const runtime: ConstructorParameters<typeof BrowserQueue>[1] = {
  async pageForJob(): Promise<never> {
    throw new Error('No page in an outcome test');
  },
  async connection(): Promise<never> {
    throw new Error('No browser in an outcome test');
  },
  async closeJob() {},
  withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
  onDisconnected: () => () => undefined,
};

let main: Session;
const policy = (agentGroupIds?: readonly string[]): Promise<string> => configurePrincipalBrowser(root, agentGroupIds);

const unconfirmedNotes = async (session: Session): Promise<string[]> =>
  (await notes(session)).filter((text) => text.includes('is unconfirmed (attempt '));

/** An approved press of `job`'s checkout whose page proved nothing: its authority and its attempt, in progress. */
async function press(job: BrowserJob, name: string, site = SITE, watchId?: string): Promise<string> {
  const at = new Date().toISOString();
  await getDb().run(
    `INSERT INTO gws_ea_browser_authorities
     (id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at,commit_started_at,watch_id)
     VALUES(?,?,?,'committing',?,'{}','[]',?,?,?,?,?)`,
    `authority-${name}`,
    job.id,
    watchId ? 'watch' : 'checkout',
    JSON.stringify(checkout(site)),
    `attempt-${name}`,
    new Date(Date.now() + 86_400_000).toISOString(),
    at,
    at,
    watchId ?? null,
  );
  await getDb().run(
    'INSERT INTO gws_ea_browser_purchase_attempts(id,authority_id,job_id,site,facts_json,attempted_at,account_key) VALUES(?,?,?,?,?,?,?)',
    `attempt-${name}`,
    `authority-${name}`,
    job.id,
    site,
    JSON.stringify(checkout(site)),
    at,
    ALIAS,
  );
  return `attempt-${name}`;
}
/** A press that ended with no page proof: unconfirmed. */
async function unconfirmed(job: BrowserJob, name: string, site = SITE, watchId?: string): Promise<string> {
  const id = await press(job, name, site, watchId);
  expect(await new PurchaseAuthorityStore().unconfirm(id)).toEqual({
    status: 'unconfirmed',
    attempt_id: id,
    repeat_safe: false,
  });
  return id;
}

const record = (
  thread: string,
  attemptId: string,
  outcome: 'placed' | 'not_placed',
  source: 'email' | 'principal',
  from: Session = main,
) =>
  recordPurchaseOutcome({ thread, attempt_id: attemptId, outcome, source }, from, () =>
    createBrowserQueue(new BrowserStore(), runtime),
  );

let requests = 0;
/** Sends record_purchase_outcome as the agent's tool does, through its guarded delivery, and reads the one answer. */
async function recordAsTool(from: Session, fields: Record<string, unknown>): Promise<ResponseFrame> {
  const requestId = `outcome-${++requests}`;
  await getDeliveryAction('record_purchase_outcome')!(
    { ...fields, action: 'record_purchase_outcome', requestId },
    from,
  );
  const db = new Database(inboundDbPath(from.agent_group_id, from.id), { readonly: true });
  try {
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(`action-resp-${requestId}`) as {
      content: string;
    };
    return (JSON.parse(row.content) as { frame: ResponseFrame }).frame;
  } finally {
    db.close();
  }
}

const attempt = (id: string) =>
  getDb().get<{ resolution: string | null; resolution_source: string | null; merchant_record_id: string | null }>(
    'SELECT resolution,resolution_source,merchant_record_id FROM gws_ea_browser_purchase_attempts WHERE id = ?',
    id,
  );
const authority = (attemptId: string) =>
  getDb().get<{ state: string; outcome_json: string | null; notified_at: string | null }>(
    'SELECT state,outcome_json,notified_at FROM gws_ea_browser_authorities WHERE attempt_id = ?',
    attemptId,
  );
const blocks = () => getDb().all<{ site: string }>('SELECT site FROM gws_ea_browser_purchase_blocks ORDER BY site');

beforeEach(async () => {
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
  useAvailableBrowser();
  fs.rmSync(root, { recursive: true, force: true });
  await runMigrations(await initTestDb());
  main = await seedAssistant();
  vi.stubEnv('GWS_EA_BROWSER_ROOT', await policy());
  await principalReachable();
});

afterEach(async () => {
  await stopHeldBrowserRequests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('purchase settlement while credential hold metadata is unavailable', () => {
  it.each(['resolve', 'unconfirm'] as const)(
    'records %s and keeps cancellation pending until the native store can be read',
    async (operation) => {
      const { job } = await errand('main-p', `cancellation-${operation}`);
      const id = await press(job, `cancellation-${operation}`);
      await getDb().run('UPDATE gws_ea_browser_jobs SET cancel_requested = 1 WHERE id = ?', job.id);
      const localStore = await loginStores.getLoginStore();
      const unavailable = vi
        .spyOn(localStore, 'heldSites')
        .mockRejectedValue(new loginStores.LoginStoreError('vault_unavailable'));
      const store = new PurchaseAuthorityStore();
      if (operation === 'resolve') {
        expect(
          await store.resolve(id, { placed: true, source: 'principal', evidence: { signal: 'recorded' } }),
        ).toMatchObject({ status: 'resolved' });
        expect(await attempt(id)).toMatchObject({ resolution: 'committed', resolution_source: 'principal' });
        expect(await authority(id)).toMatchObject({ state: 'committed' });
      } else {
        expect(await store.unconfirm(id)).toEqual({ status: 'unconfirmed', attempt_id: id, repeat_safe: false });
        expect(
          await getDb().get('SELECT unconfirmed_at FROM gws_ea_browser_purchase_attempts WHERE id = ?', id),
        ).toEqual({ unconfirmed_at: expect.any(String) });
        expect(await authority(id)).toMatchObject({ state: 'unknown' });
        expect(await blocks()).toEqual([{ site: SITE }]);
      }
      expect(
        await getDb().get('SELECT cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?', job.id),
      ).toEqual({ cancelled: 0, cancel_requested: 1 });
      unavailable.mockRestore();
      await finishRequestedCancellation(job.id, createBrowserQueue(new BrowserStore(), runtime));
      expect(await getDb().get('SELECT cancelled FROM gws_ea_browser_jobs WHERE id = ?', job.id)).toEqual({
        cancelled: 1,
      });
      expect(await authority(id)).toMatchObject({ state: operation === 'resolve' ? 'committed' : 'unknown' });
      expect(await attempt(id)).toMatchObject({ resolution: operation === 'resolve' ? 'committed' : null });
    },
  );

  it.each([
    ['unexpected error', new Error('Unexpected hold lookup failure')],
    ['non-availability store error', new loginStores.LoginStoreError('origin_mismatch')],
  ] as const)('propagates a %s without partially recording the purchase', async (_label, error) => {
    const { job } = await errand('main-p', 'unexpected-cancellation');
    const id = await press(job, 'unexpected-cancellation');
    await getDb().run('UPDATE gws_ea_browser_jobs SET cancel_requested = 1 WHERE id = ?', job.id);
    vi.spyOn(await loginStores.getLoginStore(), 'heldSites').mockRejectedValue(error);
    await expect(
      new PurchaseAuthorityStore().resolve(id, {
        placed: true,
        source: 'principal',
        evidence: { signal: 'recorded' },
      }),
    ).rejects.toBe(error);
    expect(await attempt(id)).toMatchObject({ resolution: null });
    expect(await authority(id)).toMatchObject({ state: 'committing', outcome_json: null });
    expect(
      await getDb().get('SELECT cancelled,cancel_requested FROM gws_ea_browser_jobs WHERE id = ?', job.id),
    ).toEqual({ cancelled: 0, cancel_requested: 1 });
  });
});

describe('a purchase with no page proof', () => {
  it('is unconfirmed once, told to its delegating group once, and holds back only the next purchase on its site', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    // Unconfirming again changes and tells nothing.
    await new PurchaseAuthorityStore().unconfirm(id);
    await notifyPendingUnconfirmed();
    const told = await unconfirmedNotes(main);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('Check for the merchant’s order email before asking the principal.');
    expect(told[0]).toMatch(
      /^Browser job system:a2a:main-p:mugs: the purchase on pottery\.example for \$42\.00, pressed .+ Los Angeles time, is unconfirmed \(attempt attempt-mugs\)\./u,
    );
    expect(await authority(id)).toMatchObject({ state: 'unknown' });
    expect(JSON.parse((await authority(id))!.outcome_json!)).toEqual({
      status: 'unconfirmed',
      attempt_id: id,
      repeat_safe: false,
    });
    expect(await attempt(id)).toEqual({ resolution: null, resolution_source: null, merchant_record_id: null });
    expect(await blocks()).toEqual([{ site: SITE }]);
    const store = new PurchaseAuthorityStore();
    expect(await store.waitsOnEarlier(SITE)).toBe(true);
    expect(await store.waitsOnEarlier('table.example')).toBe(false);
    expect((await readBrowserJob(job.thread_id))?.unconfirmed).toEqual([
      {
        attempt_id: id,
        what: 'purchase on pottery.example',
        total: '$42.00',
        pressed: expect.stringMatching(/ Los Angeles time$/u),
      },
    ]);
  });

  it('keeps its notice for the sweep while main cannot be reached, then tells it once', async () => {
    await getDb().run('DELETE FROM user_dms');
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    expect(await unconfirmedNotes(main)).toEqual([]);
    expect(await getDb().get('SELECT notified_at FROM gws_ea_browser_purchase_attempts WHERE id = ?', id)).toEqual({
      notified_at: null,
    });
    await principalReachable();
    await notifyPendingUnconfirmed();
    await notifyPendingUnconfirmed();
    expect(await unconfirmedNotes(main)).toHaveLength(1);
  });

  it('answers in_progress while its press is still settling, and refuses an attempt that is not the job’s', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await press(job, 'mugs');
    expect(await record(job.thread_id, id, 'placed', 'email')).toEqual({
      status: 'in_progress',
      thread: job.thread_id,
    });
    expect(await attempt(id)).toMatchObject({ resolution: null });
    const other = await errand('main-p', 'bowls');
    await expect(record(other.job.thread_id, id, 'placed', 'email')).rejects.toThrow(
      "That job made no purchase with that attempt id: use the attempt id the host's unconfirmed notice gave.",
    );
    await expect(record(job.thread_id, 'attempt-invented', 'placed', 'email')).rejects.toThrow(
      "That job made no purchase with that attempt id: use the attempt id the host's unconfirmed notice gave.",
    );
    // A delegator other than main reads no matter state, so the id it is pointed to is the one its notice carried.
    await expect(
      recordPurchaseOutcome({ thread: job.thread_id, attempt_id: id, outcome: 'unknown', source: 'email' }, main, () =>
        createBrowserQueue(new BrowserStore(), runtime),
      ),
    ).rejects.toThrow(
      "record_purchase_outcome needs the job thread, the attempt id the host's unconfirmed notice gave, placed or not_placed, and the source: email or principal.",
    );
  });
});

describe('main recording an unconfirmed purchase', () => {
  it('records placed from the order email, settling the authority, the block and the waiting job together', async () => {
    const { job } = await errand('main-p', 'mugs');
    const waiting = await errand('main-p', 'plates');
    const id = await unconfirmed(job, 'mugs');
    const store = new PurchaseAuthorityStore();
    expect(await store.waitOnEarlier(waiting.job.id, SITE)).toBe(true);
    expect(await record(job.thread_id, id, 'placed', 'email')).toEqual({
      status: 'recorded',
      thread: job.thread_id,
      outcome: 'placed',
      source: 'email',
    });
    // A resolution without a merchant record is valid for the email source.
    expect(await attempt(id)).toEqual({
      resolution: 'committed',
      resolution_source: 'email',
      merchant_record_id: null,
    });
    const settled = await authority(id);
    expect(settled).toMatchObject({ state: 'committed', notified_at: expect.any(String) });
    expect(JSON.parse(settled!.outcome_json!)).toEqual({
      status: 'placed',
      source: 'email',
      attempt_id: id,
      repeat_safe: false,
    });
    expect(await blocks()).toEqual([]);
    expect(await store.waitsOnEarlier(SITE)).toBe(false);
    // The waiting errand is woken once; the errand that made it hears nothing of main's own answer.
    const woken = (await notes(waiting.session)).filter((text) => text.includes('browser_site_available'));
    expect(woken).toHaveLength(1);
    expect(JSON.parse(woken[0])).toMatchObject({ type: 'browser_site_available', job: waiting.job.id, site: SITE });
    expect(await getDb().all('SELECT * FROM gws_ea_browser_purchase_waiters')).toEqual([]);
    expect(
      (await notes((await getSession(job.browser_session_id))!)).filter((text) => text.includes('"placed"')),
    ).toEqual([]);
    expect((await readBrowserJob(job.thread_id))?.unconfirmed).toBeUndefined();
  });

  it('returns the recorded result to a later recording and never overwrites it', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    await record(job.thread_id, id, 'not_placed', 'principal');
    expect(await record(job.thread_id, id, 'not_placed', 'email')).toEqual({
      status: 'already_recorded',
      thread: job.thread_id,
      outcome: 'not_placed',
      source: 'principal',
    });
    const placed = await errand('main-p', 'bowls');
    const other = await unconfirmed(placed.job, 'bowls', 'bowls.example');
    await record(placed.job.thread_id, other, 'placed', 'email');
    expect(await record(placed.job.thread_id, other, 'not_placed', 'principal')).toEqual({
      status: 'already_recorded',
      thread: placed.job.thread_id,
      outcome: 'placed',
      source: 'email',
    });
    expect(await attempt(id)).toMatchObject({ resolution: 'not_committed', resolution_source: 'principal' });
    expect(await attempt(other)).toMatchObject({ resolution: 'committed', resolution_source: 'email' });
    expect(await getDb().all('SELECT * FROM gws_ea_browser_incidents')).toEqual([]);
  });

  it('lets exactly one of two racing recordings win, and gives the other the recorded result', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    const answers = await Promise.all([
      record(job.thread_id, id, 'placed', 'email'),
      record(job.thread_id, id, 'placed', 'principal'),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual(['already_recorded', 'recorded']);
    const winner = answers.find((answer) => answer.status === 'recorded')!;
    expect(answers.find((answer) => answer.status === 'already_recorded')).toMatchObject({
      outcome: 'placed',
      source: winner.source,
    });
    expect(await attempt(id)).toMatchObject({ resolution: 'committed', resolution_source: winner.source });
  });

  it('raises a duplicate incident when the order email confirms a purchase recorded not placed, alarming once, in the answer', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    await record(job.thread_id, id, 'not_placed', 'principal');
    const answer = await record(job.thread_id, id, 'placed', 'email');
    expect(answer).toMatchObject({
      status: 'possible_duplicate',
      thread: job.thread_id,
      recorded: { outcome: 'not_placed', source: 'principal' },
    });
    expect(answer.message).toBe(
      `The purchase on ${SITE} for $42.00 was recorded as not placed and is now reported placed after all, so the principal may have bought it twice. The host stopped this errand. Tell the principal now.`,
    );
    expect(
      await getDb().all('SELECT kind,site,job_id,attempt_id,evidence_key,notified_at FROM gws_ea_browser_incidents'),
    ).toEqual([
      {
        kind: 'late_confirmation',
        site: SITE,
        job_id: job.id,
        attempt_id: id,
        evidence_key: id,
        notified_at: expect.any(String),
      },
    ]);
    expect(await getDb().get('SELECT cancelled FROM gws_ea_browser_jobs WHERE id = ?', job.id)).toEqual({
      cancelled: 1,
    });
    // The recorder heard it in its answer: no second alarm reaches it, now or from the sweep.
    await notifyPendingIncidents();
    expect((await notes(main)).filter((text) => text.includes('bought it twice'))).toEqual([]);
    // The recorded outcome stands, and a later report raises nothing new: it asks the recorder to make sure the
    // principal has heard, which a second telling never harms.
    const again = await record(job.thread_id, id, 'placed', 'principal');
    expect(again).toMatchObject({ status: 'possible_duplicate' });
    expect(again.message).toBe(
      `The purchase on ${SITE} for $42.00 was already reported as a possible duplicate, and the host stopped this errand then. The principal may have bought it twice, so make sure they have heard.`,
    );
    expect(await attempt(id)).toMatchObject({ resolution: 'not_committed', resolution_source: 'principal' });
    expect(await getDb().all('SELECT id FROM gws_ea_browser_incidents')).toHaveLength(1);
  });

  it('still alarms in the answer to a replay of the request that raised the duplicate incident', async () => {
    const { job } = await errand('main-p', 'mugs');
    const id = await unconfirmed(job, 'mugs');
    await record(job.thread_id, id, 'not_placed', 'principal');
    // The host raised the incident for this request, then stopped before its answer was written.
    const fields = { thread: job.thread_id, attempt_id: id, outcome: 'placed', source: 'email' };
    await recordPurchaseOutcome(
      { ...fields, action: 'record_purchase_outcome', requestId: 'outcome-replayed' },
      main,
      () => createBrowserQueue(new BrowserStore(), runtime),
    );
    expect(await getDb().get('SELECT notified_at FROM gws_ea_browser_incidents WHERE job_id = ?', job.id)).toEqual({
      notified_at: expect.any(String),
    });
    // The restarted host delivers the same request again: its one answer carries the alarm.
    await getDeliveryAction('record_purchase_outcome')!(
      { ...fields, action: 'record_purchase_outcome', requestId: 'outcome-replayed' },
      main,
    );
    const inbound = new Database(inboundDbPath(main.agent_group_id, main.id), { readonly: true });
    try {
      const row = inbound
        .prepare('SELECT content FROM messages_in WHERE id = ?')
        .get('action-resp-outcome-replayed') as {
        content: string;
      };
      expect((JSON.parse(row.content) as { frame: ResponseFrame }).frame).toMatchObject({
        ok: true,
        data: {
          status: 'possible_duplicate',
          message: `The purchase on ${SITE} for $42.00 was recorded as not placed and is now reported placed after all, so the principal may have bought it twice. The host stopped this errand. Tell the principal now.`,
        },
      });
    } finally {
      inbound.close();
    }
    expect(await getDb().all('SELECT id FROM gws_ea_browser_incidents')).toHaveLength(1);
  });

  it('tells a delegating group other than the recorder that its errand stopped, as information only', async () => {
    await policy(['main-p', 'desk-p']);
    const desk = (await resolveSession('desk-p', null, null, 'agent-shared')).session;
    const { session, job } = await errand('desk-p', 'aprons');
    await writeSessionMessage('browser-p', session.id, {
      id: 'desk-delegation',
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: 'desk-p',
      channelType: 'agent',
      threadId: session.thread_id,
      content: JSON.stringify({ text: 'Order the aprons.' }),
      sourceSessionId: desk.id,
    });
    const id = await unconfirmed(job, 'aprons');
    // Removed from the browser setting, the desk's purchase falls to main to record.
    await policy(['main-p']);
    await record(job.thread_id, id, 'not_placed', 'principal');
    const answer = await record(job.thread_id, id, 'placed', 'email');
    expect(answer.message).toContain('Tell the principal now.');
    expect((await notes(main)).filter((text) => text.includes('bought it twice'))).toEqual([]);
    const told = (await notes(desk)).filter((text) => text.includes('was stopped'));
    expect(told).toEqual([
      `Browser job ${job.thread_id} was stopped: the purchase on ${SITE} recorded as not placed was reported placed after all. Main is telling the principal, so nothing more is needed from you.`,
    ]);
  });

  it('answers possible_duplicate with the incident told when the stopped job’s cleanup fails', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const duplicate = async (name: string, queue: BrowserQueue): Promise<BrowserJob> => {
      const { job } = await errand('main-p', name);
      const id = await unconfirmed(job, name);
      await record(job.thread_id, id, 'not_placed', 'principal');
      expect(
        await recordPurchaseOutcome(
          { thread: job.thread_id, attempt_id: id, outcome: 'placed', source: 'email' },
          main,
          () => queue,
        ),
      ).toMatchObject({ status: 'possible_duplicate' });
      // The incident is told before the cleanup that fails.
      expect(await getDb().get('SELECT notified_at FROM gws_ea_browser_incidents WHERE job_id = ?', job.id)).toEqual({
        notified_at: expect.any(String),
      });
      return job;
    };
    // Closing the stopped job's window, which releases its staged uploads, fails: a job waiting on its site still wakes.
    const leases = new SiteLeaseStore(getDb());
    const waiting = await errand('main-p', 'plates');
    const { job: mugs } = await errand('main-p', 'mugs');
    expect(await leases.acquire(mugs.id, `https://${SITE}/`)).toMatchObject({ acquired: true });
    expect(await leases.acquire(waiting.job.id, `https://${SITE}/`)).toMatchObject({ acquired: false });
    await duplicate(
      'mugs',
      createBrowserQueue(new BrowserStore(), {
        ...runtime,
        closeJob: () => Promise.reject(new Error('Staged upload removal failed')),
      }),
    );
    const woken = (await notes(waiting.session)).filter((text) => text.includes('browser_site_available'));
    expect(woken).toHaveLength(1);
    // Any other cleanup that fails after the incident is recorded and told leaves the answer standing.
    const failing = createBrowserQueue(new BrowserStore(), runtime);
    vi.spyOn(failing, 'wakeWaiters').mockRejectedValue(new Error('Mailbox unavailable'));
    const bowls = await duplicate('bowls', failing);
    expect(warned).toHaveBeenCalledWith(
      'A stopped browser job could not be cleaned up',
      expect.objectContaining({ job: bowls.id, error: 'Mailbox unavailable' }),
    );
  });

  it("refuses another group's attempt, and lets main record one whose group's browser access was removed", async () => {
    await policy(['main-p', 'desk-p']);
    const desk = (await resolveSession('desk-p', null, null, 'agent-shared')).session;
    const ask = (from: Session, thread: string, attemptId: string, outcome: 'placed' | 'not_placed') =>
      recordAsTool(from, { thread, attempt_id: attemptId, outcome, source: 'principal' });
    const refused = (message: string) => ({ ok: false, error: { code: 'forbidden', message } });
    const recorded = { ok: true, data: { status: 'recorded' } };
    const { job } = await errand('desk-p', 'aprons');
    const id = await unconfirmed(job, 'aprons');
    expect(await ask(main, job.thread_id, id, 'placed')).toMatchObject(
      refused('No browser job of yours exists for that thread.'),
    );
    const mine = await errand('main-p', 'mugs');
    const own = await unconfirmed(mine.job, 'mugs', 'mugs.example');
    expect(await ask(desk, mine.job.thread_id, own, 'placed')).toMatchObject(
      refused('No browser job of yours exists for that thread.'),
    );
    // Removed from the browser setting, it records nothing: its errand's notice and its answer fall to main.
    await policy(['main-p']);
    expect(await ask(desk, job.thread_id, id, 'placed')).toMatchObject(
      refused('Only an agent with browser access records a purchase outcome.'),
    );
    const removed = await unconfirmed(job, 'aprons-again', 'aprons.example');
    expect((await unconfirmedNotes(main)).some((text) => text.includes(removed))).toBe(true);
    expect(await ask(main, job.thread_id, id, 'not_placed')).toMatchObject(recorded);
    expect(await attempt(id)).toMatchObject({ resolution: 'not_committed', resolution_source: 'principal' });
    // Main records whatever the setting lists.
    await policy(['desk-p']);
    expect(await ask(main, mine.job.thread_id, own, 'placed')).toMatchObject(recorded);
  });
});

describe('page evidence', () => {
  it('never resolves a second attempt from an order number already used under the same contact email', async () => {
    const { job } = await errand('main-p', 'mugs');
    const store = new PurchaseAuthorityStore();
    const page = (id: string, account: string | null) => ({
      placed: true,
      source: 'page' as const,
      evidence: { reference: id },
      record: { id, account },
    });
    const first = await press(job, 'first');
    const second = await press((await errand('main-p', 'bowls')).job, 'second');
    expect(await store.resolve(first, page('HP-1042', ALIAS))).toMatchObject({ status: 'resolved' });
    expect(await store.resolve(second, page('HP-1042', ALIAS))).toMatchObject({ status: 'record_used' });
    expect(await attempt(second)).toEqual({ resolution: null, resolution_source: null, merchant_record_id: null });
    // Under another contact email the same number is another order.
    expect(await store.resolve(second, page('HP-1042', 'morgan.ellery@example.test'))).toMatchObject({
      status: 'resolved',
    });
    expect(await attempt(second)).toMatchObject({ resolution: 'committed', merchant_record_id: 'HP-1042' });
  });
});

describe('the begin rule', () => {
  /** A live checkout authority of `job` on the pottery shop, its card naming `exceptions`, ready to press. */
  async function approved(job: BrowserJob, session: Session, name: string, exceptions: string[]) {
    const store = new BrowserStore();
    await store.accept(job, session, name, 'purchase', {}, 90_000);
    const { queue, context } = await holdBrowserRequest(store, runtime);
    await getDb().run(
      `INSERT INTO gws_ea_browser_authorities
       (id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at)
       VALUES(?,?,'checkout','live',?,'{}',?,?,?,?)`,
      `authority-${name}`,
      job.id,
      JSON.stringify(checkout()),
      JSON.stringify(exceptions),
      `attempt-${name}`,
      new Date(Date.now() + 86_400_000).toISOString(),
      new Date().toISOString(),
    );
    await getDb().run(
      "INSERT INTO gws_ea_browser_site_leases (identity_context, site, job_id, state, updated_at) VALUES('principal', ?,?,'purchase',?) ON CONFLICT(identity_context, site) DO UPDATE SET job_id = excluded.job_id",
      SITE,
      job.id,
      new Date().toISOString(),
    );
    return { queue, context };
  }

  it('makes another purchase on the site wait unless its card’s one-attempt exception names the earlier one', async () => {
    const earlier = await errand('main-p', 'mugs');
    const id = await unconfirmed(earlier.job, 'mugs');
    const { session, job } = await errand('main-p', 'plates');
    const store = new PurchaseAuthorityStore();
    const plain = await approved(job, session, 'plain', []);
    await expect(store.begin(plain.context, 'authority-plain', checkout())).rejects.toThrow(PurchaseAuthorityError);
    expect(await store.get('authority-plain')).toMatchObject({ state: 'live' });
    await getDb().run("UPDATE gws_ea_browser_authorities SET state = 'revoked' WHERE id = 'authority-plain'");
    await plain.queue.stop();
    const excepted = await approved(job, session, 'excepted', [id]);
    expect(await store.begin(excepted.context, 'authority-excepted', checkout())).toMatchObject({
      state: 'committing',
    });
    expect(await attempt('attempt-excepted')).toMatchObject({ resolution: null });
  });
});

describe('a watch booking', () => {
  async function watched(job: BrowserJob, id: string): Promise<string> {
    const at = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches
       (id,job_id,site,address,bounds_json,status,created_at,updated_at,next_check_at)
       VALUES(?,?,?,?,'{}','booking',?,?,?)`,
      id,
      job.id,
      SITE,
      `https://${SITE}/${id}`,
      at,
      at,
      at,
    );
    const attemptId = await press(job, id, SITE, id);
    await getDb().run(
      `INSERT INTO gws_ea_browser_watch_job_claims(job_id,state,watch_id,authority_id,attempt_id,request_id,commit_started_at)
       VALUES(?,'committing',?,?,?,'request',?)`,
      job.id,
      id,
      `authority-${id}`,
      attemptId,
      at,
    );
    await new PurchaseAuthorityStore().unconfirm(attemptId);
    return attemptId;
  }
  const state = (job: BrowserJob, watch: string) =>
    Promise.all([
      getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', watch),
      getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id = ?', job.id),
    ]);

  it('resolved through main leaves its watch and claim final: booked, or the claim spent and the watch cancelled', async () => {
    const booked = await errand('main-p', 'friday');
    const bookedAttempt = await watched(booked.job, 'friday');
    expect(await state(booked.job, 'friday')).toEqual([{ status: 'outcome_unknown' }, { state: 'unknown' }]);
    await record(booked.job.thread_id, bookedAttempt, 'placed', 'principal');
    expect(await state(booked.job, 'friday')).toEqual([{ status: 'booked' }, { state: 'booked' }]);
    expect(await authority(bookedAttempt)).toMatchObject({ state: 'committed' });
    // Only a booking its page proved promotes its recipe.
    expect(await getDb().all('SELECT * FROM gws_ea_browser_watch_recipe_links')).toEqual([]);
    const missed = await errand('main-p', 'saturday');
    const missedAttempt = await watched(missed.job, 'saturday');
    await record(missed.job.thread_id, missedAttempt, 'not_placed', 'principal');
    expect(await state(missed.job, 'saturday')).toEqual([{ status: 'cancelled' }, { state: 'unknown' }]);
    expect(await authority(missedAttempt)).toMatchObject({ state: 'revoked' });
  });
});

describe('a region watch', () => {
  /** A region watch of `job` on `site`, armed, with the job's one booking still to spend. */
  async function regionWatch(job: BrowserJob, id: string, site: string): Promise<void> {
    const at = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,region_json,region_baseline,region_marked_at,status,created_at,updated_at,next_check_at)
       VALUES(?,?,?,?,'{}','{}','No tables',?,'armed',?,?,?)`,
      id,
      job.id,
      site,
      `https://${site}/${id}`,
      at,
      at,
      at,
      at,
    );
    await getDb().run("INSERT INTO gws_ea_browser_watch_job_claims(job_id,state) VALUES(?,'available')", job.id);
  }
  const watchState = (job: BrowserJob, watch: string) =>
    Promise.all([
      getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', watch),
      getDb().get<{ state: string; finished_at: string | null }>(
        'SELECT state,finished_at FROM gws_ea_browser_watch_job_claims WHERE job_id = ?',
        job.id,
      ),
    ]);

  /** A free press of a table at The Larder, from errand `job`'s request `request`. */
  async function larderPress(job: BrowserJob, request: string) {
    const context = {
      kind: 'request',
      request: { id: request },
      job,
      store: new BrowserStore(),
    } as unknown as BrowserExecutionContext;
    const checkout: FreeCheckout = {
      site: 'larder.example',
      origin: 'https://larder.example',
      submission: { destination: 'reviewed' },
      facts: { site: 'larder.example', control: { label: 'Reserve' } } as unknown as FreeCheckout['facts'],
      books: true,
    };
    const start = await freePressScope(context).pressStarting(checkout, '2026-11-10T03:05:00.000Z');
    if (!start) throw new Error('Expected the reviewed booking to claim the watch');
    return start;
  }

  it('ends the watch a free press claimed once it may have reached the site, leaving no attempt for main to record or wait on', async () => {
    const { job } = await errand('main-p', 'larder');
    await regionWatch(job, 'larder', 'larder.example');
    const start = await larderPress(job, 'press-request');
    // The press time reads on the principal's clock, never as a stored timestamp.
    expect(start).toMatchObject({ unresolved: [], pressedAt: 'Nov 9, 2026, 7:05 PM Los Angeles time' });
    expect(await watchState(job, 'larder')).toEqual([
      { status: 'booking' },
      { state: 'committing', finished_at: null },
    ]);
    await start.reached();
    expect(await watchState(job, 'larder')).toEqual([
      { status: 'outcome_unknown' },
      { state: 'unknown', finished_at: expect.any(String) },
    ]);
    expect(await new PurchaseAuthorityStore().unconfirmedOf(job.id)).toEqual([]);
    expect(await getDb().all('SELECT site FROM gws_ea_browser_purchase_blocks')).toEqual([]);
    expect(await getDb().hasTable('gws_ea_browser_free_attempts')).toBe(false);
  });

  it('gives the watch its booking back when the press never reached the page, so a later press can still spend it', async () => {
    const { job } = await errand('main-p', 'larder');
    await regionWatch(job, 'larder', 'larder.example');
    await (await larderPress(job, 'covered-press')).neverReached();
    expect(await watchState(job, 'larder')).toEqual([{ status: 'armed' }, { state: 'available', finished_at: null }]);
    expect(
      await getDb().get(
        'SELECT watch_id,attempt_id,request_id,commit_started_at FROM gws_ea_browser_watch_job_claims WHERE job_id = ?',
        job.id,
      ),
    ).toEqual({ watch_id: null, attempt_id: null, request_id: null, commit_started_at: null });
    await (await larderPress(job, 'clear-press')).reached();
    expect(await watchState(job, 'larder')).toEqual([
      { status: 'outcome_unknown' },
      { state: 'unknown', finished_at: expect.any(String) },
    ]);
  });

  /** Puts the watch in a scheduled check on its site, as the scheduler does when the check starts. */
  async function inCheck(watch: string, check: string): Promise<void> {
    await getDb().run(
      "INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at) VALUES(?,'larder.example','timer',?,?)",
      check,
      '2026-11-10T03:00:00.000Z',
      '2026-11-10T03:00:00.000Z',
    );
    await getDb().run(
      "UPDATE gws_ea_browser_watches SET status='checking',pending_request_id=? WHERE id=? AND status='armed'",
      check,
      watch,
    );
  }
  const watchCheck = (watch: string) =>
    getDb().get('SELECT status,pending_request_id,next_check_at FROM gws_ea_browser_watches WHERE id = ?', watch);

  it('gives back a watch whose check finished while the press held it, waiting for the next check that one planned', async () => {
    const { job } = await errand('main-p', 'larder-checked');
    await regionWatch(job, 'larder', 'larder.example');
    await inCheck('larder', 'check-finished');
    const press = await larderPress(job, 'held-through-check');
    // The check finishes while the press holds the watch: its settling passes the watch by.
    await getDb().run(
      "UPDATE gws_ea_browser_watch_checks SET finished_at=?,outcome='region_read',next_check_at=? WHERE id='check-finished'",
      '2026-11-10T03:01:00.000Z',
      '2026-11-10T03:20:00.000Z',
    );
    await getDb().run(
      "UPDATE gws_ea_browser_watches SET status='armed',pending_request_id=NULL WHERE id='larder' AND status='checking'",
    );
    await press.neverReached();
    expect(await watchCheck('larder')).toEqual({
      status: 'armed',
      pending_request_id: null,
      next_check_at: '2026-11-10T03:20:00.000Z',
    });
  });

  it('gives back a watch to the check still running when the press never reached the page', async () => {
    const { job } = await errand('main-p', 'larder-checking');
    await regionWatch(job, 'larder', 'larder.example');
    await inCheck('larder', 'check-running');
    const before = await watchCheck('larder');
    await (await larderPress(job, 'held-during-check')).neverReached();
    expect(await watchCheck('larder')).toEqual(before);
    expect(before).toMatchObject({ status: 'checking', pending_request_id: 'check-running' });
  });

  it('allows a free press while an earlier paid attempt on the site is unresolved, naming that attempt', async () => {
    const { job } = await errand('main-p', 'larder-unresolved');
    const earlier = await unconfirmed(job, 'larder-paid', 'larder.example');
    const start = await larderPress(job, 'free-while-blocked');
    expect(start.unresolved).toEqual([earlier]);
    await start.reached();
  });
});

describe('open purchase card lifecycle, cancellation, decline replay, and marker-gap recovery', () => {
  let queue: BrowserQueue;

  const openApprovals = () => getDb().all<PendingApproval>('SELECT * FROM pending_approvals ORDER BY created_at');
  const respondCard = (approval: PendingApproval, value: 'approve' | 'reject' = 'approve') =>
    handleApprovalsResponse({
      questionId: approval.approval_id,
      value,
      userId: PRINCIPAL,
      channelType: 'gchat',
      platformId: 'spaces/principal',
      threadId: null,
    });

  async function seedOpenCard(
    job: BrowserJob,
    session: Session,
    id: string,
    site = SITE,
  ): Promise<{ cardId: string; approval: PendingApproval }> {
    const at = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const facts = checkout(site);
    await queue.leases.acquire(job.id, `https://${site}/`);
    await queue.leases.holdForPurchase(job.id, site);
    await getDb().run(
      `INSERT INTO gws_ea_browser_purchase_cards(id,job_id,request_id,status,facts_json,bounds_json,exception_ids_json,expires_at,created_at)
       VALUES(?,?,?,'open',?,'{}','[]',?,?)`,
      id,
      job.id,
      `req-${id}`,
      JSON.stringify(facts),
      expiresAt,
      at,
    );
    const approvalId = await requestApproval({
      session,
      agentName: 'browser',
      action: 'browser_purchase',
      payload: { cardId: id, jobId: job.id },
      title: 'Approve purchase',
      question: `Place order on ${site} for $42.00?`,
      approverUserId: PRINCIPAL,
      expiresAt,
    });
    if (!approvalId) throw new Error('Expected open purchase approval');
    const approval = (await openApprovals()).find((row) => row.approval_id === approvalId);
    if (!approval) throw new Error('Seeded approval missing');
    await getDb().run(
      'UPDATE gws_ea_browser_purchase_cards SET approval_id = ?, approval_json = ? WHERE id = ?',
      approvalId,
      JSON.stringify(approval),
      id,
    );
    return { cardId: id, approval };
  }

  beforeEach(async () => {
    useFakeGateway();
    setDeliveryAdapter({
      async deliver() {
        return 'message-1';
      },
    });
    queue = createBrowserQueue(new BrowserStore(), runtime);
    configureBrowserCancellation(queue);
    registerBrowserPurchaseDelivery(() => queue);
    await recoverAndStartBrowserQueue(queue);
    await resumeBrowserPurchaseCommits(queue);
  });

  afterEach(async () => {
    await queue?.stop();
    vi.unstubAllGlobals();
  });

  it('cancels an open card atomically and ignores a subsequent approval click', async () => {
    const { job, session } = await errand('main-p', 'cancel-card');
    const { approval } = await seedOpenCard(job, session, 'card-cancel');
    await cancelBrowserJob(job.id);
    await respondCard(approval, 'approve');
    await queue.idle();
    expect(await openApprovals()).toHaveLength(0);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_authorities')).toEqual([]);
  });

  it('retains an unconfirmed block after cancellation and delivers its outcome notice once', async () => {
    const { job, session } = await errand('main-p', 'unknown-cancel');
    const attemptId = await unconfirmed(job, 'unknown-cancel');
    const auth = await getDb().get<{ id: string }>(
      'SELECT id FROM gws_ea_browser_authorities WHERE attempt_id = ?',
      attemptId,
    );
    if (!auth) throw new Error('Authority missing');
    expect(await blocks()).toEqual([{ site: SITE }]);
    await cancelBrowserJob(job.id);
    expect(await blocks()).toEqual([{ site: SITE }]);
    await notifyPurchaseOutcome(auth.id);
    await notifyPurchaseOutcome(auth.id);
    const outcomeNotes = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox
        .getInboundHistory(100)
        .filter(
          (message) =>
            (JSON.parse(message.content) as { text?: string }).text?.includes('"browser_purchase_outcome"') &&
            (JSON.parse(message.content) as { text?: string }).text?.includes(attemptId),
        ),
    );
    expect(outcomeNotes).toHaveLength(1);
  });

  it('tells the job of a declined card once as the principal’s decision, and replays a failed decline notice once with its reason', async () => {
    const { job: plainJob, session: plainSession } = await errand('main-p', 'decline-plain');
    const { approval: plainApproval } = await seedOpenCard(plainJob, plainSession, 'card-decline-plain');
    await respondCard(plainApproval, 'reject');
    const plainTold = await withExistingMailboxSession(plainSession.agent_group_id, plainSession.id, (mailbox) =>
      mailbox
        .getInboundHistory(100)
        .map((message) => (JSON.parse(message.content) as { text?: string }).text ?? '')
        .filter((text) => /declined|rejected/u.test(text)),
    );
    expect(plainTold).toHaveLength(1);
    expect(plainTold?.[0]).toContain('The principal declined.');
    expect(plainTold?.[0]).not.toMatch(/admin|browser_purchase\b(?!_outcome)/u);

    const { job, session } = await errand('main-p', 'decline-replay');
    const { cardId, approval } = await seedOpenCard(job, session, 'card-decline-replay');
    const write = vi
      .spyOn(browserNotices, 'writeBrowserNotice')
      .mockRejectedValueOnce(new Error('mailbox unavailable'));
    try {
      await finalizeReject(approval, PRINCIPAL, { reason: 'too late on a weeknight' });
      expect(await openApprovals()).toEqual([
        expect.objectContaining({
          approval_id: approval.approval_id,
          status: 'rejected',
          rejection_user_id: PRINCIPAL,
          rejection_reason: 'too late on a weeknight',
        }),
      ]);
      expect(
        await getDb().get('SELECT status,notified_at FROM gws_ea_browser_purchase_cards WHERE id = ?', cardId),
      ).toEqual({
        status: 'rejected',
        notified_at: null,
      });
      expect(await queue.leases.owned(job.id, SITE)).toBe(true);
    } finally {
      write.mockRestore();
    }
    await resumeRejectedApprovals();
    await resumeRejectedApprovals();
    const told = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox
        .getInboundHistory(100)
        .map((message) => (JSON.parse(message.content) as { text?: string }).text ?? '')
        .filter((text) => text.startsWith('{"type":"browser_purchase_outcome"'))
        .map((text) => JSON.parse(text) as { status: string; message: string }),
    );
    expect(told).toEqual([
      expect.objectContaining({
        status: 'rejected',
        message:
          'The principal declined: "too late on a weeknight". Remove the cart items you added; do not try another purchase path.',
      }),
    ]);
    expect(await openApprovals()).toHaveLength(0);
    expect(
      (
        await getDb().get<{ notified_at: string | null }>(
          'SELECT notified_at FROM gws_ea_browser_purchase_cards WHERE id = ?',
          cardId,
        )
      )?.notified_at,
    ).toBeTruthy();
    expect(await queue.leases.owned(job.id, SITE)).toBe(false);
  });

  it('expires a waiting card through native approvals and leaves the job idle', async () => {
    const { job, session } = await errand('main-p', 'expire-card');
    const { cardId, approval } = await seedOpenCard(job, session, 'card-expire');
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE approval_id = ?',
      new Date(Date.now() - 1).toISOString(),
      approval.approval_id,
    );
    await sweepExpiredApprovals();
    expect(await openApprovals()).toHaveLength(0);
    expect(await readBrowserJob(job.id)).toMatchObject({ state: 'idle' });
    expect(await getDb().get('SELECT status FROM gws_ea_browser_purchase_cards WHERE id = ?', cardId)).toEqual({
      status: 'expired',
    });
  });

  it('recovers the marker-to-press gap as unknown before admission and frees only its lease, retaining the site block', async () => {
    const { job, session } = await errand('main-p', 'marker-gap');
    const { approval } = await seedOpenCard(job, session, 'card-marker');
    await queue.stop();
    await respondCard(approval, 'approve');
    const store = new PurchaseAuthorityStore();
    const authorityRow = await getDb().get<{ id: string; facts_json: string }>(
      'SELECT id,facts_json FROM gws_ea_browser_authorities WHERE job_id = ?',
      job.id,
    );
    if (!authorityRow) throw new Error('Authority missing');
    const requestRow = (await queue.store.pending(job.id))[0];
    if (!requestRow) throw new Error('Approved commit was not durably queued');
    const id = requestRow.id;
    const held = await holdBrowserRequest(queue.store, queue.runtime, 'browser_purchase_commit');
    await store.begin(held.context, authorityRow.id, JSON.parse(authorityRow.facts_json) as PurchaseFacts);
    expect((await queue.store.request(id))?.commit_started_at).toBeTruthy();
    const stoppedHost = vi.spyOn(held.queue, 'finish').mockRejectedValue(new Error('Host stopped before answer'));
    await expect(held.queue.stop()).rejects.toThrow('Host stopped before answer');
    stoppedHost.mockRestore();
    expect((await store.get(authorityRow.id))?.state).toBe('committing');
    expect((await queue.store.request(id))?.answered_at).toBeNull();
    await queue.stop();
    await recoverAndStartBrowserQueue(queue);
    await resumeBrowserPurchaseCommits(queue);
    await queue.idle();
    expect((await store.get(authorityRow.id))?.state).toBe('unknown');
    expect(JSON.parse((await queue.store.request(id))!.answer_json!)).toMatchObject({
      data: { reason: 'unconfirmed' },
    });
    expect(await blocks()).toEqual([{ site: SITE }]);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases')).toHaveLength(0);
  });
});

describe('a restart', () => {
  it('unconfirms presses it cut off, re-blocks only unresolved sites, and wakes jobs waiting on a resolved one', async () => {
    const { job } = await errand('main-p', 'mugs');
    const waiting = await errand('main-p', 'plates');
    const resolved = await unconfirmed(job, 'mugs');
    await record(job.thread_id, resolved, 'not_placed', 'principal');
    const cutOff = await press(job, 'bowls', 'bowls.example');
    // A stale block and a wait on the resolved site, as an older host may have left them.
    await getDb().run(
      'INSERT INTO gws_ea_browser_purchase_blocks(site,created_at) VALUES(?,?)',
      SITE,
      new Date().toISOString(),
    );
    await getDb().run(
      'INSERT INTO gws_ea_browser_purchase_waiters(site,job_id,requested_at) VALUES(?,?,?)',
      SITE,
      waiting.job.id,
      new Date().toISOString(),
    );
    await recoverBrowserPurchases(createBrowserQueue(new BrowserStore(), runtime));
    expect(await blocks()).toEqual([{ site: 'bowls.example' }]);
    expect(await authority(cutOff)).toMatchObject({ state: 'unknown' });
    expect((await unconfirmedNotes(main)).filter((text) => text.includes(cutOff))).toHaveLength(1);
    expect(await attempt(resolved)).toMatchObject({ resolution: 'not_committed' });
    expect((await notes(waiting.session)).filter((text) => text.includes('browser_site_available'))).toHaveLength(1);
    await recoverBrowserPurchases(createBrowserQueue(new BrowserStore(), runtime));
    expect(await blocks()).toEqual([{ site: 'bowls.example' }]);
    expect((await unconfirmedNotes(main)).filter((text) => text.includes(cutOff))).toHaveLength(1);
  });
});
