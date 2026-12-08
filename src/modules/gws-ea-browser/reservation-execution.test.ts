import * as loginStoreModule from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { createBrowserQueue, recoverAndStartBrowserQueue } from './index.js';
/** Native Chrome + real queue/authority/claims. Only calendar service and container wake are fixture boundaries. */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const { root, calendar, signedOut } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  return {
    root: `${tmpdir()}/browser-reservation-execution`,
    calendar: vi.fn(),
    signedOut: { open: undefined as (() => Promise<Page>) | undefined },
  };
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
  GROUPS_DIR: `${root}/groups`,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));
vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: () => Date.now(),
  isContainerRunning: () => false,
  killContainer: vi.fn(),
  registerSessionAdmissionPolicy: vi.fn(),
  setAutoGroupImageRefresh: vi.fn(),
  wakeContainer: vi.fn(async () => true),
}));
vi.mock('../gws-ea-meetings/calendar-facts.js', () => ({ findPrincipalCalendarConflicts: calendar }));
vi.mock('./signed-out.js', () => ({
  async withSignedOutBrowserPage<T>(_connection: unknown, operation: (page: Page) => Promise<T>): Promise<T> {
    if (!signedOut.open) throw new Error('No signed-out fixture page');
    const page = await signedOut.open();
    try {
      return await operation(page);
    } finally {
      await page.context().close();
    }
  },
}));
import type { OutboundFile } from '../../channels/adapter.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession } from '../../session-manager.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { ChromeConnection } from './connection.js';
import { BrowserStore, browserRequestId } from './db.js';
import { type BrowserQueue } from './queue.js';
import { observePage } from './observe.js';
import { loadRecipe } from './recipe-store.js';
import { pageMayShowSecret } from './page-privacy.js';
import { prepareMerchantPage } from './merchant-read.js';
import { principalReachable, seedPrincipal } from './principal-fixture.js';
import { freeResyTable, resyFixture, type ResyFixtureState } from './resy-native-fixture.js';
import { resyReservationSignature } from './resy-signature.js';
import { createBrowserWatchScheduler } from './scheduler.js';
import { watchSitePolicy } from './watch-policy.js';
import type { WatchBounds } from './watch-state.js';
import type { Session } from '../../types.js';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
describe.skipIf(!chromePath)('native reservation through the common purchase executor', { timeout: 30_000 }, () => {
  let fixture: Awaited<ReturnType<typeof resyFixture>>;
  let page: Page;
  let fixtureState: ResyFixtureState;
  let queue: BrowserQueue;
  let session: Session;
  let jobId: string;
  beforeAll(async () => {
    if (!chromePath) throw new Error('Chrome required');
    fixture = await resyFixture(chromePath, freeResyTable());
    await fixture.page.context().close();
  }, 30_000);
  afterAll(async () => {
    await fixture?.close();
  });
  async function load(throughQueue = false): Promise<void> {
    if (throughQueue) {
      await queue.accept(
        'browser',
        { actions: [{ kind: 'navigate', url: 'https://resy.com/reservation-details' }] },
        session,
        `reload-${Date.now()}`,
      );
      await queue.idle();
    } else await page.goto('https://resy.com/reservation-details');
    await page.locator('body[data-ready="yes"]').waitFor();
  }
  async function purchase(id: string): Promise<Record<string, unknown>> {
    const observation = await observePage(page);
    const ref = /- button "Reserve Now" \[ref=((?:f\d+)?e\d+)\]/u.exec(observation.snapshot)?.[1];
    if (!ref) throw new Error('Missing native reservation control');
    await queue.accept('purchase', { target: { ref, generation: observation.generation } }, session, id);
    await queue.idle();
    const request = await queue.store.request(browserRequestId(session.id, id));
    const frame = JSON.parse(request?.answer_json ?? '{}') as { data?: Record<string, unknown> };
    return frame.data ?? frame;
  }
  async function sendRequest(action: string, content: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = `${action}-${randomUUID()}`;
    await queue.accept(action, content, session, id);
    await queue.idle();
    const request = await queue.store.request(browserRequestId(session.id, id));
    const frame = JSON.parse(request?.answer_json ?? '{}') as { data?: Record<string, unknown> };
    return frame.data ?? frame;
  }
  beforeEach(async () => {
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();
    vi.mocked(requestWake).mockClear();
    // The clock starts at a fixed instant and runs on: a press's script-request window waits on it.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-10-15T12:00:00.000Z'));
    calendar.mockReset();
    calendar.mockResolvedValue({ conflicts: [], conflicts_not_listed: 0 });
    await runMigrations(await initTestDb());
    for (const id of ['reservation-main', 'reservation-browser'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id=?,browser_agent_group_id=? WHERE singleton=1`,
      'reservation-main',
      'reservation-browser',
    );
    session = (await resolveSystemSession('reservation-browser', 'system:a2a:reservation-main:booking')).session;
    const store = new BrowserStore();
    const job = await store.jobForSession(session);
    if (!job) throw new Error('No browser job');
    jobId = job.id;
    fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });
    const policyFile = `${root}/browser`;

    process.env.GWS_EA_BROWSER_ROOT = policyFile;
    fixtureState = freeResyTable();
    fixture.setState(fixtureState);
    page = await fixture.newPage();
    await resyReservationSignature.preparePage?.(page);
    await load();
    signedOut.open = async () => {
      const checkPage = await fixture.newPage();
      await prepareMerchantPage(checkPage);
      return checkPage;
    };
    queue = createBrowserQueue(store, {
      pageForJob: async () => page,
      connection: async () => ({}) as ChromeConnection,
      closeJob: async () => {
        await page.close();
      },
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });
    await recoverAndStartBrowserQueue(queue);
    const bounds: WatchBounds = {
      site: 'resy.com',
      venue: { id: '25973', name: "L'Artusi" },
      partySize: 2,
      windows: [{ start: '2026-10-17T15:00:00.000Z', end: '2026-10-17T16:00:00.000Z' }],
      financial: { freeOnly: true, currency: 'USD', maxTotalMinor: 0, maxDueNowMinor: 0 },
      until: '2026-10-17T14:00:00.000Z',
    };
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,status,created_at,updated_at,next_check_at) VALUES('watch',?,'resy.com','https://resy.com/venue',?,'armed',?,?,?)`,
      jobId,
      JSON.stringify(bounds),
      new Date().toISOString(),
      new Date().toISOString(),
      new Date().toISOString(),
    );
    await getDb().run("INSERT INTO gws_ea_browser_watch_job_claims(job_id,state) VALUES(?,'available')", jobId);
  });
  afterEach(async () => {
    signedOut.open = undefined;
    vi.restoreAllMocks();
    await queue?.stop();
    await page?.context().close();
    delete process.env.GWS_EA_BROWSER_ROOT;
    await closeDb();
    fs.rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
  });
  it('records a reviewed purchase control as non-read-only even when its generic facts look ordinary', async () => {
    await page.locator('body').evaluate((body) => {
      body.innerHTML =
        '<h1>Reservation checkout</h1><button type="button" data-test-id="order_summary_page-button-book">Continue</button>';
    });
    const observation = await observePage(page);
    const ref = /- button "Continue" \[ref=((?:f\d+)?e\d+)\]/u.exec(observation.snapshot)?.[1];
    if (!ref) throw new Error('Missing native reviewed control');
    await queue.accept(
      'browser',
      { actions: [{ kind: 'click', ref, generation: observation.generation }] },
      session,
      'reviewed-control',
    );
    await queue.idle();
    const request = await queue.store.request(browserRequestId(session.id, 'reviewed-control'));
    expect(JSON.parse(request?.answer_json ?? '{}')).toMatchObject({
      data: { reason: 'purchase_control', recording: { status: 'complete', trace_indices: [0] } },
    });
    expect(fixture.submitted()).toBe(0);
    const trace = await getDb().get<{ step_json: string }>(
      'SELECT step_json FROM gws_ea_browser_action_trace WHERE job_id = ? AND action_index = 0',
      jobId,
    );
    expect(JSON.parse(trace?.step_json ?? '{}')).toMatchObject({ readOnly: false });
    await queue.accept(
      'save_recipe',
      { name: 'Reviewed reservation', first_action: 0, last_action: 0, parameters: [] },
      session,
      'save-reviewed-control',
    );
    await queue.idle();
    const saved = await queue.store.request(browserRequestId(session.id, 'save-reviewed-control'));
    const answer = JSON.parse(saved?.answer_json ?? '{}') as { data?: { recipe_id?: string; read_only?: boolean } };
    expect(answer.data).toMatchObject({ status: 'saved', read_only: false });
    expect(await loadRecipe(answer.data?.recipe_id ?? '', getDb())).toMatchObject({ readOnly: false });
  });

  it('books an explicitly free reservation exactly once without an invented payment card approval', async () => {
    expect(await purchase('first')).toMatchObject({ status: 'booked', order_number: '90123' });
    expect(fixture.submitted()).toBe(1);
    expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'watch')).toEqual({
      status: 'booked',
    });
    expect(await getDb().get('SELECT COUNT(*) AS count FROM pending_approvals')).toEqual({ count: 0 });
    await load(true);
    expect(await purchase('second')).toMatchObject({ status: 'watch_spent' });
    expect(fixture.submitted()).toBe(1);
  });
  it('uses main-recorded bounds for one direct standing-guarantee booking across purchase requests', async () => {
    await getDb().run('DELETE FROM gws_ea_browser_watches');
    await getDb().run('DELETE FROM gws_ea_browser_watch_job_claims');
    fixtureState.policy = [
      'We have a 24-hour cancellation/no-show policy of $25 per person for guests booking with us.',
    ];
    const inventory = fixtureState.inventory as {
      results: { venues: Array<{ slots: Array<{ payment: Record<string, unknown> }> }> };
    };
    inventory.results.venues[0].slots[0].payment.cancellation_fee = 25;
    fixtureState.details.cancellation = { fee: { amount: 25 }, display: { policy: fixtureState.policy } };
    await load();
    const main = (await resolveSystemSession('reservation-main', 'system:reservation-source')).session;
    const record = getDeliveryAction('reservation_bounds');
    if (!record) throw new Error('No native reservation bounds action');
    await record(
      {
        action: 'reservation_bounds',
        requestId: 'direct-bounds',
        thread: session.thread_id!,
        venue_id: '25973',
        party_size: 2,
        window_start: '2026-10-17T15:00:00.000Z',
        window_end: '2026-10-17T16:00:00.000Z',
      },
      main,
    );
    expect(await getDb().get('SELECT job_id FROM gws_ea_browser_reservation_bounds')).toEqual({ job_id: jobId });
    await getDb().run(
      'INSERT INTO gws_ea_browser_reservation_guarantees(id,approval_id,principal_user_id,currency,max_total_minor,created_at) VALUES(?,?,?,?,?,?)',
      'standing',
      'principal-approved',
      'principal',
      'USD',
      10000,
      new Date().toISOString(),
    );
    expect(await purchase('direct')).toMatchObject({ status: 'booked' });
    expect(fixture.submitted()).toBe(1);
    await load(true);
    await purchase('direct-again');
    expect(fixture.submitted()).toBe(1);
    expect(await getDb().all('SELECT kind,state FROM gws_ea_browser_authorities')).toEqual([
      { kind: 'reservation_guarantee', state: 'committed' },
    ]);
  });
  it('refuses calendar failures and rereads native DOM after calendar wait without consuming the marker', async () => {
    calendar.mockRejectedValueOnce(new Error('Calendar unavailable'));
    expect(await purchase('calendar')).toMatchObject({ status: 'calendar_unavailable' });
    expect(fixture.submitted()).toBe(0);
    expect(await getDb().get('SELECT COUNT(*) AS count FROM gws_ea_browser_purchase_attempts')).toEqual({ count: 0 });

    calendar.mockResolvedValueOnce({ conflicts: [], conflicts_not_listed: 0 }).mockImplementationOnce(async () => {
      await page.locator('.ReservationSummary__row-text').evaluate((node) => {
        node.textContent = '3 Guests, Bar Counter';
      });
      return { conflicts: [], conflicts_not_listed: 0 };
    });
    expect(await purchase('drift')).toMatchObject({ status: 'outside_bounds' });
    expect(fixture.submitted()).toBe(0);
    expect(await getDb().get('SELECT COUNT(*) AS count FROM gws_ea_browser_purchase_attempts')).toEqual({ count: 0 });
  });
  it('leaves a submitted reservation with no bound native confirmation unconfirmed, holding back the next purchase on the site', async () => {
    fixtureState.responseToken = '';
    let sawMalformedResponse = false;
    let waitRejected = false;
    const realWait = resyReservationSignature.waitForResult.bind(resyReservationSignature);
    vi.spyOn(resyReservationSignature, 'waitForResult').mockImplementation(async (targetPage, timeoutMs) => {
      const [response] = await Promise.all([
        targetPage.waitForResponse(
          (candidate) => candidate.url() === 'https://api.resy.com/3/book' && candidate.request().method() === 'POST',
          { timeout: timeoutMs },
        ),
        targetPage.locator('.ConfirmationPage').waitFor({ timeout: timeoutMs }),
      ]);
      expect(await response.json()).toEqual({ reservation_id: 90123, resy_token: '' });
      // Wait for resy-signature's response capture to settle on the malformed /3/book body before letting waitForResult expire.
      expect(await resyReservationSignature.readEvidence(targetPage)).toBeUndefined();
      sawMalformedResponse = true;
      try {
        await realWait(targetPage, 50);
      } catch (error) {
        waitRejected = true;
        throw error;
      }
    });
    const outcome = await purchase('unknown');
    expect(sawMalformedResponse).toBe(true);
    expect(waitRejected).toBe(true);
    expect(outcome).toMatchObject({ status: 'unconfirmed', attempt_id: expect.any(String) });
    expect(fixture.submitted()).toBe(1);
    expect(await getDb().get('SELECT site FROM gws_ea_browser_purchase_blocks')).toEqual({ site: 'resy.com' });
    expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
      state: 'unknown',
    });
  });
  it('books a Resy table through its reader watch without waking the agent', async () => {
    await getDb().run('DELETE FROM gws_ea_browser_watches');
    await getDb().run('DELETE FROM gws_ea_browser_watch_job_claims');
    await page.goto('about:blank');
    expect(
      await sendRequest('browser', { actions: [{ kind: 'navigate', url: 'https://resy.com/reservation-details' }] }),
    ).toMatchObject({ reason: 'navigated', actions: [{ status: 'completed' }] });
    await page.locator('body[data-ready="yes"]').waitFor();
    const observation = await observePage(page);
    const ref = /- button "Reserve Now" \[ref=((?:f\d+)?e\d+)\]/u.exec(observation.snapshot)?.[1];
    if (!ref) throw new Error('Missing native reservation control');
    expect(
      await sendRequest('browser', { actions: [{ kind: 'click', ref, generation: observation.generation }] }),
    ).toMatchObject({ status: 'stopped', reason: 'purchase_control' });
    expect(
      await sendRequest('watch', {
        site: 'https://resy.com/reservation-details',
        venue: { id: '25973', name: "L'Artusi" },
        party_size: 2,
        windows: [{ start: '2026-10-17T15:00:00.000Z', end: '2026-10-17T16:00:00.000Z' }],
        financial: { currency: 'USD', max_total: '0' },
        until: '2026-10-17T14:00:00.000Z',
      }),
    ).toMatchObject({ status: 'armed', free_only: true });
    expect(await getDb().get('SELECT address,region_json FROM gws_ea_browser_watches')).toEqual({
      address: 'https://resy.com/reservation-details',
      region_json: null,
    });
    expect(
      await sendRequest('save_recipe', { name: 'Book', first_action: 0, last_action: 1, parameters: [] }),
    ).toMatchObject({ status: 'saved' });
    expect(await getDb().get('SELECT booking_recipe_id IS NOT NULL AS linked FROM gws_ea_browser_watches')).toEqual({
      linked: 1,
    });
    const scheduler = createBrowserWatchScheduler(queue, {
      policy: (watchedSite) => ({ ...watchSitePolicy(watchedSite), floorMs: 0, principalQuietHours: [] }),
      random: () => 0.5,
    });
    try {
      await scheduler.tick();
      await queue.idle();
    } finally {
      await scheduler.stop();
    }
    expect(await getDb().all('SELECT outcome FROM gws_ea_browser_watch_checks')).toEqual([{ outcome: 'ready' }]);
    expect(fixture.submitted()).toBe(1);
    expect(await getDb().get('SELECT status FROM gws_ea_browser_watches')).toEqual({ status: 'booked' });
    expect(await getDb().all('SELECT event_key FROM gws_ea_browser_watch_notices')).toEqual([]);
    expect(vi.mocked(requestWake).mock.calls.map(([, reason]) => reason)).not.toContain('browser-watch');
  });
  describe('an errand with no watch', () => {
    /** Each card posted to the principal, with the files that went with it. */
    let cards: Array<{ card: Record<string, unknown>; files: readonly OutboundFile[] | undefined }>;
    beforeEach(async () => {
      await getDb().run('DELETE FROM gws_ea_browser_watches');
      await getDb().run('DELETE FROM gws_ea_browser_watch_job_claims');
      // The principal who answers purchase cards, in their direct message.
      await seedPrincipal();
      await principalReachable();
      cards = [];
      setDeliveryAdapter({
        async deliver(_type, _platformId, _thread, _kind, content, files) {
          const card = JSON.parse(content) as Record<string, unknown>;
          if (card.type === 'ask_question') cards.push({ card, files });
          return `message-${cards.length}`;
        },
      });
    });
    it('presses a free reservation with no card on file itself, with no card, and records nothing for main to settle', async () => {
      fixtureState.selectedPayment = null;
      fixtureState.details.user = { id: 72, payment_methods: [] };
      // The booking sends this box's state, and Resy's reviewed record proves only a booking with it unticked.
      fixtureState.extraTerms =
        '<label><input type="checkbox" name="venue_marketing_opt_in" checked> Send me news and offers from L&#39;Artusi</label>';
      await load();
      expect(await purchase('free')).toMatchObject({
        status: 'pressed',
        site: 'resy.com',
        pressed_at: expect.any(String),
        repeat_safe: false,
      });
      expect(fixture.submitted()).toBe(1);
      expect(cards).toEqual([]);
      expect(await getDb().get('SELECT COUNT(*) AS count FROM pending_approvals')).toEqual({ count: 0 });
      expect(await getDb().get('SELECT COUNT(*) AS count FROM gws_ea_browser_purchase_attempts')).toEqual({ count: 0 });
      expect(await getDb().get('SELECT COUNT(*) AS count FROM gws_ea_browser_purchase_blocks')).toEqual({ count: 0 });
      expect(await getDb().get('SELECT COUNT(*) AS count FROM gws_ea_browser_authorities')).toEqual({ count: 0 });
    });
    it('sends a card and presses nothing for a reservation with a card on file, or with a fee', async () => {
      expect(await purchase('card-on-file')).toMatchObject({ status: 'awaiting_principal' });
      fixtureState.policy = [
        'We have a 24-hour cancellation/no-show policy of $25 per person for guests booking with us.',
      ];
      const inventory = fixtureState.inventory as {
        results: { venues: Array<{ slots: Array<{ payment: Record<string, unknown> }> }> };
      };
      inventory.results.venues[0].slots[0].payment.cancellation_fee = 25;
      fixtureState.details.cancellation = { fee: { amount: 25 }, display: { policy: fixtureState.policy } };
      await load();
      expect(await purchase('fee')).toMatchObject({ status: 'awaiting_principal' });
      expect(fixture.submitted()).toBe(0);
      // Resy's checkout document holds a booking bearer the host tracks as a secret, so its reader places no
      // picture: each card names one with none beside it, which the card says is unavailable.
      expect(await pageMayShowSecret(page)).toBe(true);
      expect(cards.map(({ card, files }) => ({ pictures: card.pictures, files }))).toEqual([
        { pictures: 1, files: undefined },
        { pictures: 1, files: undefined },
      ]);
    });
  });
});
