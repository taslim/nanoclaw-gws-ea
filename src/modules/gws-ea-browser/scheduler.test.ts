import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  return `${tmpdir()}/browser-scheduler-tests-${process.pid}`;
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
  TIMEZONE: 'America/New_York',
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import '../gws-ea-profile/index.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { createBrowserQueue } from './index.js';
import * as loginStores from './login-store.js';
import type { BrowserQueue } from './queue.js';
import { createBrowserWatchScheduler, repairBrowserWatchChecks, type BrowserWatchCheckResult } from './scheduler.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import { type WatchReleaseRule } from './watch-policy.js';
import {
  configurePlaywrightVersionForTests,
  configureWatchAlertHook,
  getBrowserWatch,
  parseWatchBaseline,
  recordGenericWatchCheck,
  serializeWatchBaseline,
  type WatchAlertEvent,
  type WatchBounds,
  type WatchOnMatch,
} from './watch-state.js';

let queue: BrowserQueue;
let coordinator: ErrandControlCoordinator;
let errandId: string;
let session: Session;

const freeCalendar = async () => ({ conflicts: [], conflicts_not_listed: 0, message: 'Free' });

const defaultBounds: WatchBounds = {
  site: 'tickets.example',
  venue: { id: 'lagos-jazz', name: 'Lagos Jazz Night' },
  partySize: 2,
  windows: [{ start: '2026-10-16T19:00:00Z', end: '2026-10-16T21:00:00Z' }],
  financial: { freeOnly: false, currency: 'USD', maxTotalMinor: 5000, maxDueNowMinor: 5000 },
  until: '2026-10-16T18:00:00Z',
};

async function seedWatch(input: {
  id: string;
  site?: string;
  address?: string;
  onMatch?: WatchOnMatch;
  bounds?: Partial<WatchBounds>;
  release?: WatchReleaseRule;
  playwrightVersion?: string;
  schemaOffer?: {
    availability: string | null;
    price: string | null;
    currency: string | null;
    url: string | null;
  } | null;
  regionText?: string | null;
  hasRegion?: boolean;
  nextCheckAt?: string;
  status?: string;
}): Promise<void> {
  const at = new Date().toISOString();
  const site = input.site ?? defaultBounds.site;
  const pwVersion = input.playwrightVersion ?? '1.64.0';
  const baseline = serializeWatchBaseline({
    playwrightVersion: pwVersion,
    schemaOffer: input.schemaOffer ?? null,
    regionText: input.regionText ?? null,
  });
  await getDb().run(
    `INSERT INTO gws_ea_browser_watches (
       id, job_id, site, address, booking_parameters_json, bounds_json,
       on_match, playwright_version, ignore_text_json, subtractive_selectors_json, consent_cookies_json, rearm_count,
       release_json, region_json, region_baseline, region_marked_at,
       status, created_at, updated_at, next_check_at
     ) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, '[]', '[]', '[]', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    errandId,
    site,
    input.address ?? `https://${site}/event/${input.id}`,
    JSON.stringify({ ...defaultBounds, site, ...input.bounds }),
    input.onMatch ?? 'wake_to_book',
    pwVersion,
    input.release ? JSON.stringify(input.release) : null,
    input.hasRegion
      ? JSON.stringify({
          frameUrl: `https://${site}/event/${input.id}`,
          role: 'region',
          name: 'Available slots',
          nth: 0,
          landmarks: [{ role: 'main', nth: 0 }],
        })
      : null,
    baseline,
    input.hasRegion ? at : null,
    input.status ?? 'armed',
    at,
    at,
    input.nextCheckAt ?? at,
  );
}

beforeEach(async () => {
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
  useAvailableBrowser();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
  fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });
  process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;

  const db = await initTestDb();
  await runMigrations(db);
  for (const id of ['scheduler-main', 'scheduler-browser']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  }
  await db.run(
    `UPDATE gws_ea_profile
     SET assistant_first_name = 'Juno', principal_first_name = 'Morgan',
         main_agent_group_id = 'scheduler-main', browser_agent_group_id = 'scheduler-browser'
     WHERE singleton = 1`,
  );
  session = (await resolveSystemSession('scheduler-browser', 'system:errand:sched-1')).session;
  coordinator = new ErrandControlCoordinator(db);
  const created = await coordinator.createErrand({
    id: 'errand-sched-1',
    threadId: 'system:errand:sched-1',
    browserSessionId: session.id,
    sourceAgentGroupId: 'scheduler-main',
    isMainDelegator: true,
    title: 'Watch ticket drop',
    goal: 'Monitor tickets.example for openings',
    identityContext: 'assistant',
    mandate: {
      spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
      effects: ['navigate', 'fill', 'choose', 'book', 'pay_via_pay_tool'],
    },
  });
  if (!created.ok) throw new Error(created.message);
  errandId = created.errand.id;

  const store = new BrowserStore();
  queue = createBrowserQueue(store, {
    async pageForJob(): Promise<never> {
      throw new Error('Unexpected signed-in browser');
    },
    async connection(): Promise<never> {
      throw new Error('Unexpected browser');
    },
    async discardPage() {},
    async closeJob() {},
    withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    onDisconnected: () => () => undefined,
  });
});

afterEach(async () => {
  configurePlaywrightVersionForTests(undefined);
  configureWatchAlertHook(undefined);
  vi.restoreAllMocks();
  delete process.env.GWS_EA_BROWSER_ROOT;
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('BrowserWatchScheduler generic watch execution', () => {
  it('triggers atomically on Schema.org JSON-LD availability flip and wakes browser once', async () => {
    await seedWatch({
      id: 'watch-schema',
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: 'https://tickets.example/e/1' },
    });

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => 0.5,
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: { availability: 'InStock', price: '45.00', currency: 'USD', url: 'https://tickets.example/e/1' },
        regionText: null,
      }),
    });

    await scheduler.tick();

    const updated = await getBrowserWatch('watch-schema');
    expect(updated?.status).toBe('triggered');
    expect(parseWatchBaseline(updated!)?.schemaOffer?.availability).toBe('InStock');
    expect(requestWake).toHaveBeenCalled();

    const messages =
      (await withExistingMailboxSession(session.agent_group_id, session.id, (mb) => mb.getInboundHistory(20))) ?? [];
    const noticeTexts = messages.map((m) => {
      try {
        return (JSON.parse(m.content) as { text?: string }).text ?? m.content;
      } catch (error) {
        if (error instanceof SyntaxError) return m.content;
        throw error;
      }
    });
    const triggeredNotice = noticeTexts.find((text) => text.includes('"status":"triggered"'));
    expect(triggeredNotice).toBeDefined();
    expect(triggeredNotice).toContain('"change_kind":"schema_org_offer"');
  });

  it('silently re-captures baseline across Playwright upgrades without waking browser', async () => {
    await seedWatch({
      id: 'watch-pw-upgrade',
      playwrightVersion: '1.64.0',
      hasRegion: true,
      regionText: '- region "Available slots":\n  - text: Sold out',
    });

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => 0.5,
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.65.0',
        schemaOffer: null,
        // Format changed slightly under Playwright 1.65.0 ARIA snapshot serialization
        regionText: '- region "Available slots":\n  - paragraph: Sold out',
      }),
    });

    await scheduler.tick();

    const updated = await getBrowserWatch('watch-pw-upgrade');
    expect(updated?.status).toBe('armed');
    expect(updated?.playwright_version).toBe('1.65.0');
    expect(parseWatchBaseline(updated!)).toEqual({
      playwrightVersion: '1.65.0',
      schemaOffer: null,
      regionText: '- region "Available slots":\n  - paragraph: Sold out',
    });
    const notices = await getDb().all(
      'SELECT * FROM gws_ea_browser_watch_notices WHERE watch_id = ?',
      'watch-pw-upgrade',
    );
    expect(notices).toEqual([]);
  });

  it('fails closed on principal calendar conflict or calendar API error', async () => {
    await seedWatch({
      id: 'watch-cal-conflict',
      hasRegion: true,
      regionText: 'No tables',
    });

    const conflictScheduler = createBrowserWatchScheduler(queue, {
      calendar: async () => ({
        conflicts: [
          {
            calendars: ['primary'],
            event_id: 'ev-board',
            ical_uid: 'uid-board',
            title: 'Board Meeting',
            start: '2026-10-16T19:00:00Z',
            end: '2026-10-16T21:00:00Z',
            when: 'Fri Oct 16, 7:00 PM - 9:00 PM',
            all_day: false,
            overlap_minutes: 120,
            principal_response: 'accepted',
            organizer: null,
          },
        ],
        conflicts_not_listed: 0,
        message: 'Busy',
      }),
      random: () => 0.5,
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: null,
        regionText: '7:30 PM available',
      }),
    });

    await conflictScheduler.tick();
    expect((await getBrowserWatch('watch-cal-conflict'))?.status).toBe('armed');
    const conflictNotice = await getDb().get<{ outcome_json: string }>(
      "SELECT outcome_json FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-cal-conflict'",
    );
    expect(conflictNotice?.outcome_json).toContain('"status":"calendar_conflict"');

    // Calendar API failure also fails closed as calendar_unavailable.
    await seedWatch({
      id: 'watch-cal-err',
      site: 'dining.example',
      hasRegion: true,
      regionText: 'No tables',
    });
    const errorScheduler = createBrowserWatchScheduler(queue, {
      calendar: async () => {
        throw new Error('Calendar timeout');
      },
      random: () => 0.5,
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: null,
        regionText: '8:00 PM available',
      }),
    });
    await errorScheduler.tick();
    expect((await getBrowserWatch('watch-cal-err'))?.status).toBe('armed');
    const errNotice = await getDb().get<{ outcome_json: string }>(
      "SELECT outcome_json FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-cal-err'",
    );
    expect(errNotice?.outcome_json).toContain('"status":"calendar_unavailable"');
  });

  it('does not wake agent during principal takeover or frozen control, pushing inline + chat alerts instead', async () => {
    await seedWatch({
      id: 'watch-takeover',
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: null },
    });

    // Principal takes control of the errand.
    const claimed = await coordinator.requestTakeControl(errandId, 1);
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('Claim failed');
    await coordinator.markInputDrained(errandId);
    const promoted = await coordinator.confirmPrincipalControl(errandId, claimed.errand.control_epoch);
    expect(promoted.ok).toBe(true);

    const inlineAlerts: WatchAlertEvent[] = [];
    const chatAlerts: Array<{ text: string; eventId: string }> = [];
    configureWatchAlertHook((alert) => inlineAlerts.push(alert));
    vi.mocked(requestWake).mockClear();

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => 0.5,
      notifyPrincipal: async (text, eventId) => {
        chatAlerts.push({ text, eventId });
      },
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: { availability: 'InStock', price: '45.00', currency: 'USD', url: null },
        regionText: null,
      }),
    });

    await scheduler.tick();

    // Agent was NOT woken and watch did NOT steal control.
    expect(requestWake).not.toHaveBeenCalled();
    expect((await coordinator.getErrand(errandId))?.controller).toBe('principal');
    expect(inlineAlerts).toHaveLength(1);
    expect(inlineAlerts[0]).toMatchObject({
      errandId,
      watchId: 'watch-takeover',
      site: 'tickets.example',
    });
    expect(chatAlerts).toHaveLength(1);
    expect(chatAlerts[0]?.text).toContain('tickets.example');

    const persistedEvents = await getDb().all<{ kind: string; payload_json: string }>(
      "SELECT kind, payload_json FROM gws_ea_browser_errand_events WHERE errand_id = ? AND kind = 'watch_availability_alert'",
      errandId,
    );
    expect(persistedEvents).toHaveLength(1);
    expect(persistedEvents[0]?.payload_json).toContain('watch-takeover');
  });

  it('recovers checking watches back to armed with pending_request_id cleared when post-claim execution throws', async () => {
    await seedWatch({
      id: 'watch-post-throw',
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: null },
    });

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => {
        throw new Error('Unexpected planner failure after claim');
      },
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: null },
        regionText: null,
      }),
    });

    await expect(scheduler.tick()).rejects.toThrow('Unexpected planner failure after claim');

    const recovered = await getBrowserWatch('watch-post-throw');
    expect(recovered?.status).toBe('armed');
    expect(recovered?.pending_request_id).toBeNull();
    const checkRow = await getDb().get<{ outcome: string; finished_at: string | null }>(
      "SELECT outcome, finished_at FROM gws_ea_browser_watch_checks WHERE site = 'tickets.example' ORDER BY started_at DESC LIMIT 1",
    );
    expect(checkRow?.outcome).toBe('failed');
    expect(checkRow?.finished_at).not.toBeNull();
  });

  it('enforces single-wake atomic checking -> triggered CAS under concurrent evaluations', async () => {
    await seedWatch({
      id: 'watch-race',
      status: 'checking',
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: null },
    });
    await getDb().run("UPDATE gws_ea_browser_watches SET pending_request_id = 'check-race' WHERE id = 'watch-race'");
    const watch = (await getBrowserWatch('watch-race'))!;

    const read: Extract<BrowserWatchCheckResult, { status: 'checked' }> = {
      status: 'checked',
      playwrightVersion: '1.64.0',
      schemaOffer: { availability: 'InStock', price: '45.00', currency: 'USD', url: null },
      regionText: null,
    };

    const outcomes = await Promise.all([
      recordGenericWatchCheck(getDb(), watch, 'check-race', read, { calendar: freeCalendar }),
      recordGenericWatchCheck(getDb(), watch, 'check-race', read, { calendar: freeCalendar }),
    ]);

    expect(outcomes.sort()).toEqual(['skipped', 'triggered']);
    const notices = await getDb().all("SELECT * FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-race'");
    expect(notices).toHaveLength(1);
  });

  it('runs a release-burst check during quiet hours, backs off to blocked after 3 consecutive blocks, and repairs interrupted checks', async () => {
    await getDb().run("UPDATE gws_ea_profile SET principal_timezone = 'Asia/Dubai' WHERE singleton = 1");
    // 01:00:05Z is 05:00:05 in Dubai (inside 03:00-06:00 quiet hours), right after a 10:00 Tokyo release.
    vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
    const releaseRule: WatchReleaseRule = {
      schedule: { kind: 'days_ahead', days: 1 },
      time: '10:00',
      timeZone: 'Asia/Tokyo',
      wording: 'Opens 1 day ahead at 10:00',
    };
    await seedWatch({
      id: 'watch-release',
      bounds: {
        windows: [{ start: '2026-10-26T19:00:00+09:00', end: '2026-10-26T21:00:00+09:00' }],
        until: '2026-10-26T18:00:00+09:00',
      },
      release: releaseRule,
      nextCheckAt: '2026-10-25T01:00:05.000Z',
    });

    // Advance to the release check instant inside Dubai quiet hours -> burst runs!
    vi.setSystemTime(new Date('2026-10-25T01:00:05.000Z'));
    const checkMock = vi.fn<() => Promise<BrowserWatchCheckResult>>().mockResolvedValue({
      status: 'blocked',
      reason: 'off_site_redirect',
    });
    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => 0.5,
      check: checkMock,
    });

    await scheduler.tick();
    expect(checkMock).toHaveBeenCalledTimes(1);

    // Trigger 2 more consecutive blocks -> transitions watch to `blocked`.
    for (let i = 0; i < 2; i++) {
      const w = (await getBrowserWatch('watch-release'))!;
      vi.setSystemTime(new Date(Date.parse(w.next_check_at) + 1_000));
      // Clear site backoff so next due check executes immediately
      await getDb().run('UPDATE gws_ea_browser_watch_site_state SET backoff_until = NULL, next_allowed_at = NULL');
      await scheduler.tick();
    }
    expect((await getBrowserWatch('watch-release'))?.status).toBe('blocked');

    // Verify repairBrowserWatchChecks recovers stuck checking watches and marks unfinished checks interrupted.
    await seedWatch({
      id: 'watch-stuck',
      site: 'stuck.example',
      status: 'checking',
      bounds: { until: '2026-10-30T18:00:00Z' },
    });
    await getDb().run(
      "INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at) VALUES('chk-stuck','stuck.example','timer',?,?)",
      new Date().toISOString(),
      new Date().toISOString(),
    );
    await repairBrowserWatchChecks(queue);
    expect((await getBrowserWatch('watch-stuck'))?.status).toBe('armed');
    const repaired = await getDb().get<{ outcome: string }>(
      "SELECT outcome FROM gws_ea_browser_watch_checks WHERE id = 'chk-stuck'",
    );
    expect(repaired?.outcome).toBe('interrupted');
  });

  it('does not evaluate a late checked result after stop() and releases claims as interrupted', async () => {
    await seedWatch({
      id: 'watch-stop-inflight',
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: 'https://tickets.example/e/stop' },
    });

    vi.mocked(requestWake).mockClear();
    let resolveCheck!: (value: BrowserWatchCheckResult) => void;
    let checkStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      checkStarted = resolve;
    });

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: freeCalendar,
      random: () => 0.5,
      check: () => {
        checkStarted();
        return new Promise<BrowserWatchCheckResult>((resolve) => {
          resolveCheck = resolve;
        });
      },
    });

    const tickPromise = scheduler.tick();
    await started;

    const stopPromise = scheduler.stop();
    resolveCheck({
      status: 'checked',
      playwrightVersion: '1.64.0',
      schemaOffer: { availability: 'InStock', price: '45.00', currency: 'USD', url: 'https://tickets.example/e/stop' },
      regionText: null,
    });
    await Promise.all([tickPromise, stopPromise]);

    const watch = await getBrowserWatch('watch-stop-inflight');
    expect(watch?.status).toBe('armed');
    expect(watch?.pending_request_id).toBeNull();
    expect(parseWatchBaseline(watch!)?.schemaOffer?.availability).toBe('SoldOut');
    expect(requestWake).not.toHaveBeenCalled();

    const notices = await getDb().all(
      'SELECT * FROM gws_ea_browser_watch_notices WHERE watch_id = ?',
      'watch-stop-inflight',
    );
    expect(notices).toEqual([]);

    const checkRow = await getDb().get<{ outcome: string; finished_at: string | null }>(
      "SELECT outcome, finished_at FROM gws_ea_browser_watch_checks WHERE site = 'tickets.example' ORDER BY started_at DESC LIMIT 1",
    );
    expect(checkRow?.outcome).toBe('interrupted');
    expect(checkRow?.finished_at).not.toBeNull();
  });

  it('stops between watch evaluations on abort, releasing remaining claims while keeping committed triggers deliverable', async () => {
    const sharedAddress = 'https://tickets.example/event/shared';
    await seedWatch({
      id: 'watch-stop-1',
      address: sharedAddress,
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: sharedAddress },
    });
    await seedWatch({
      id: 'watch-stop-2',
      address: sharedAddress,
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: sharedAddress },
    });

    vi.mocked(requestWake).mockClear();
    let stopPromise: Promise<void> | undefined;
    let calendarCalls = 0;

    const scheduler = createBrowserWatchScheduler(queue, {
      calendar: async () => {
        calendarCalls += 1;
        if (calendarCalls === 1) {
          // Abort while watch-stop-1 is being evaluated; watch-stop-1 commits, watch-stop-2 must be skipped.
          stopPromise = scheduler.stop();
        }
        return freeCalendar();
      },
      random: () => 0.5,
      check: async (): Promise<BrowserWatchCheckResult> => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: { availability: 'InStock', price: '45.00', currency: 'USD', url: sharedAddress },
        regionText: null,
      }),
    });

    await scheduler.tick();
    await stopPromise;

    const first = await getBrowserWatch('watch-stop-1');
    const second = await getBrowserWatch('watch-stop-2');
    expect(calendarCalls).toBe(1);
    expect(first?.status).toBe('triggered');
    expect(second?.status).toBe('armed');
    expect(second?.pending_request_id).toBeNull();
    expect(requestWake).not.toHaveBeenCalled();

    const firstNotice = await getDb().get<{ delivered_at: string | null }>(
      "SELECT delivered_at FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-stop-1'",
    );
    expect(firstNotice).toBeDefined();
    expect(firstNotice?.delivered_at).toBeNull();

    const secondNotices = await getDb().all(
      "SELECT * FROM gws_ea_browser_watch_notices WHERE watch_id = 'watch-stop-2'",
    );
    expect(secondNotices).toEqual([]);

    const checkRow = await getDb().get<{ outcome: string; finished_at: string | null }>(
      "SELECT outcome, finished_at FROM gws_ea_browser_watch_checks WHERE site = 'tickets.example' ORDER BY started_at DESC LIMIT 1",
    );
    expect(checkRow?.outcome).toBe('interrupted');
    expect(checkRow?.finished_at).not.toBeNull();
  });
});
