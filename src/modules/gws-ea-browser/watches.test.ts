import * as loginStoreModule from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { configureBrowserAccess } from './testing/browser-access.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { recoverBrowserWatchState } from './watch-state.js';
import { repairBrowserWatchChecks } from './scheduler.js';
import {
  type WatchBounds,
  type WatchRow,
  deliverWatchNotices,
  getBrowserWatch,
  compareWatchBounds,
  claimWatchBooking,
  finishWatchPurchase,
  claimRegionWatchCommit,
  finishWatchCommit,
} from './watch-state.js';
import { recoverAndStartBrowserQueue } from './index.js';
import { holdBrowserRequest, stopHeldBrowserRequests } from './testing/held-request.js';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  return `${tmpdir()}/browser-watch-tests`;
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));
import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import type { PendingApproval, Session } from '../../types.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { BrowserStore } from './db.js';
import { PurchaseAuthorityStore } from './authority.js';
import { ERRAND_ORIGIN_LINE } from './cards.js';
import { browserWatchAddressMigration, browserWatchesMigration } from './migration.js';
import { GENERIC_FLOW_ID, type GenericBookingFacts, type PurchaseFacts } from './fingerprint.js';
import { createBrowserWatch, validateWatchRequest } from './watches.js';
import { renderWatchCard } from './watch-wording.js';
import { prepareWatchPurchase } from './watch-purchase.js';

import * as calendarFacts from '../gws-ea-meetings/calendar-facts.js';
import * as watchRuntime from './watch-runtime.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { handleApprovalsResponse, resumeApprovedApprovals } from '../approvals/response-handler.js';
import { finalizeReject, resumeRejectedApprovals } from '../approvals/finalize.js';
import { requestApproval } from '../approvals/index.js';
import { saveBrowserRecipe } from './recipes.js';

import { cancelBrowserJob } from './cancel.js';

/** The venue's page on Resy, whose address carries its date and party. */
const BISTRO_ADDRESS = 'https://resy.com/cities/new-york-ny/venues/bistro?date=2026-10-16&seats=4';
const bounds: WatchBounds = {
  site: 'resy.com',
  venue: { id: 'bistro', name: 'Bistro' },
  partySize: 4,
  windows: [{ start: '2026-10-16T19:00:00Z', end: '2026-10-16T21:00:00Z' }],
  financial: { freeOnly: true, currency: 'USD', maxTotalMinor: 0, maxDueNowMinor: 0 },
  until: '2026-10-16T18:00:00Z',
};
function freeFacts(): PurchaseFacts {
  return {
    flowId: 'reviewed-reservation',
    site: 'resy.com',
    origin: 'https://resy.com',
    control: { selector: 'button', label: 'Reserve', formAction: 'https://resy.com/reserve' },
    account: 'principal',
    items: [{ id: 'bistro', title: 'Bistro', quantity: 4 }],
    currency: 'USD',
    totalMinor: 0,
    dueNowMinor: 0,
    cardEnding: null,
    address: null,
    commitments: [],
    noCommitmentTerms: 'No deposit, cancellation or no-show fee.',
    reservation: {
      venueId: 'bistro',
      venueName: 'Bistro',
      partySize: 4,
      at: '2026-10-16T19:30:00Z',
      endAt: '2026-10-16T21:00:00Z',
      timeZone: 'UTC',
    },
  };
}
/** The agent's request for a free watch of the Bistro on Resy, from the venue's page. */
const free = {
  site: 'https://resy.com/search',
  parameters: {},
  venue: bounds.venue,
  party_size: 4,
  windows: bounds.windows,
  financial: { currency: 'USD', max_total: '0' },
  until: bounds.until,
};
const regionBounds: WatchBounds = {
  kind: 'region',
  site: 'larder.example',
  venue: { id: 'the-larder', name: 'The Larder' },
  partySize: 2,
  windows: [{ start: '2026-10-17T02:00:00.000Z', end: '2026-10-17T04:00:00.000Z' }],
  financial: { freeOnly: false, currency: 'USD', maxTotalMinor: 5000, maxDueNowMinor: 5000 },
  until: '2026-10-16T19:00:00.000Z',
};
const regionRequest = {
  site: 'https://larder.example/tables',
  venue: { id: 'the-larder', name: 'The Larder' },
  party_size: 2,
  windows: regionBounds.windows,
  financial: { currency: 'USD', max_total: '0' },
  until: regionBounds.until,
};
/** A deposit booking on The Larder's own checkout, as the generic signature reads it. */
function depositFacts(deposit = 4000, booking: Record<string, unknown> = {}): PurchaseFacts {
  return {
    flowId: GENERIC_FLOW_ID,
    site: 'larder.example',
    origin: 'https://larder.example',
    control: {
      label: 'Reserve now',
      locator: {
        role: 'button',
        name: 'Reserve now',
        ordinal: 0,
        count: 1,
        framePath: [],
        frameUrls: ['https://larder.example/book'],
      },
    },
    account: 'guest checkout',
    items: [],
    currency: 'USD',
    totalMinor: deposit,
    dueNowMinor: deposit,
    cardEnding: '4242',
    address: null,
    commitments: [{ kind: 'deposit', terms: 'Deposit charged when you book', amountMinor: deposit }],
    generic: {
      guest: true,
      contactEmail: 'aya.web@example.test',
      items: ['Table for 2'],
      payment: 'Card on file: Visa ending in 4242',
      booking: { venue: 'The Larder', partySize: 2, at: '2026-10-16T19:30:00-07:00', timeZone: '-07:00', ...booking },
    },
  };
}

describe('pure watch bounds, validation, and card wording', () => {
  it('requires exact venue, party, slot and explicit free merchant facts', () => {
    const facts = freeFacts();
    expect(compareWatchBounds(bounds, facts, '2026-10-15T12:00:00Z')).toEqual({ status: 'within_bounds' });
    expect(compareWatchBounds(bounds, { ...facts, noCommitmentTerms: undefined }, '2026-10-15T12:00:00Z').status).toBe(
      'outside_bounds',
    );
    for (const reservation of [
      { ...facts.reservation!, venueId: 'other' },
      { ...facts.reservation!, partySize: 2 },
      { ...facts.reservation!, at: '2026-10-16T22:00:00Z' },
    ])
      expect(compareWatchBounds(bounds, { ...facts, reservation }, '2026-10-15T12:00:00Z').status).toBe(
        'outside_bounds',
      );
    expect(compareWatchBounds(bounds, facts, bounds.until).status).toBe('outside_bounds');
  });

  it('covers a region booking within merchant, venue, party, window and maximum and rejects outside facts', () => {
    const now = '2026-10-15T12:00:00.000Z';
    expect(compareWatchBounds(regionBounds, depositFacts(), now)).toEqual({ status: 'within_bounds' });
    expect(compareWatchBounds(regionBounds, depositFacts(4000, { venue: 'THE LARDER' }), now).status).toBe(
      'within_bounds',
    );
    const outside: Array<[PurchaseFacts, string, string?]> = [
      [depositFacts(), 'deadline', regionBounds.until],
      [{ ...depositFacts(), site: 'tables.example' }, 'merchant'],
      [depositFacts(4000, { venue: 'The Larder Annex' }), 'venue_or_party'],
      [depositFacts(4000, { partySize: 4 }), 'venue_or_party'],
      [depositFacts(4000, { at: undefined }), 'venue_or_party'],
      [depositFacts(4000, { at: '2026-10-16T22:00:00-07:00' }), 'time'],
      [depositFacts(8000), 'financial_limit'],
      [{ ...depositFacts(), currency: 'EUR' }, 'currency_or_total'],
      [
        {
          ...depositFacts(),
          commitments: [
            { kind: 'subscription', terms: 'Supper club, $10 monthly', amountMinor: 1000, frequency: 'monthly' },
          ],
        },
        'financial_terms',
      ],
      [{ ...depositFacts(), addOns: ['Wine pairing'] }, 'financial_terms'],
      [
        {
          ...depositFacts(0),
          commitments: [
            {
              kind: 'conditional_fee',
              terms: 'No-show fee $30 per person',
              amountMinor: 3000,
              perPerson: true,
              conditionalTrigger: 'no_show',
            },
          ],
        },
        'financial_limit',
      ],
    ];
    for (const [facts, reason, at = now] of outside)
      expect(compareWatchBounds(regionBounds, facts, at)).toEqual({ status: 'outside_bounds', reason });
  });

  it('validates release rules, regions, and watch arguments and rejects unschedulable or unknown inputs', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
    try {
      const wording = 'Tables released 30 days ahead at 10:00';
      expect(validateWatchRequest({ ...free, release: { days_ahead: 30, time: '10:00', wording } })).toMatchObject({
        release: { schedule: { kind: 'days_ahead', days: 30 }, time: '10:00', wording },
      });
      expect(
        validateWatchRequest({
          ...free,
          release: { day_of_month: 1, months_ahead: 1, time: '12:00', wording, time_zone: 'europe/paris' },
        }).release,
      ).toEqual({
        schedule: { kind: 'monthly', day: 1, monthsAhead: 1 },
        time: '12:00',
        wording,
        timeZone: 'Europe/Paris',
      });
      for (const time_zone of ['Mars/Olympus', '+09:00', 'JST-9'])
        expect(() =>
          validateWatchRequest({ ...free, release: { days_ahead: 30, time: '10:00', wording, time_zone } }),
        ).toThrow('IANA');
      for (const release of [
        { days_ahead: 30, day_of_month: 1, months_ahead: 1, time: '10:00', wording },
        { day_of_month: 1, time: '10:00', wording },
        { time: '10:00', wording },
        { days_ahead: -1, time: '10:00', wording },
        { days_ahead: 30, time: '24:00', wording },
        { days_ahead: 30, time: '9:00', wording },
        { days_ahead: 30, time: '10:00', wording: ' ' },
        { days_ahead: 30, time: '10:00' },
        { days_ahead: 30, time: '10:00', wording, until: bounds.until },
        'Tables released 30 days ahead at 10:00',
      ])
        expect(() => validateWatchRequest({ ...free, release })).toThrow('A release rule needs');

      expect(validateWatchRequest({ ...regionRequest, region: { ref: 'f1e7', generation: 3 } }).region).toEqual({
        ref: 'f1e7',
        generation: 3,
      });
      expect(() => validateWatchRequest({ ...regionRequest, region: { ref: 'button', generation: 3 } })).toThrow(
        'region',
      );
      expect(() => validateWatchRequest({ ...regionRequest, watch_id: 'watch-1' })).toThrow('watch_id');
      for (const raw of [
        { ...regionRequest, parameters: { party: '2' }, region: { ref: 'e5', generation: 3 } },
        { ...free, parameters: { party: 2 } },
      ])
        expect(() => validateWatchRequest(raw)).toThrow(
          expect.objectContaining({ code: 'invalid-args', message: expect.stringContaining('parameters') as unknown }),
        );
      expect(() => validateWatchRequest({ ...regionRequest, recipe_id: 'recipe-1' })).toThrow('Unknown watch field');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders trial conversion times on the principal clock and region exposure caps without internal ids', () => {
    const trialCard = renderWatchCard(
      {
        id: 'trial-watch',
        site: 'resy.com',
        bounds_json: JSON.stringify({
          ...bounds,
          financial: {
            freeOnly: false,
            currency: 'USD',
            maxTotalMinor: 2000,
            maxDueNowMinor: 0,
            policy: {
              currency: 'USD',
              dueNowMinor: 0,
              commitments: [
                {
                  kind: 'trial',
                  terms: 'Free for 30 days, then $20 monthly',
                  amountMinor: 2000,
                  trigger: 'Trial ends',
                  cancellationTerms: 'Cancel before the trial ends',
                  cancellationBeforeMs: 0,
                  conversionAt: '2026-11-15T08:00:00.000Z',
                  frequency: 'monthly',
                },
              ],
            },
          },
        }),
      } as WatchRow,
      'UTC',
      () => 'America/Los_Angeles',
    );
    expect(trialCard).toContain('Trial ends: Nov 15, 2026, 12:00 AM Los Angeles time');
    expect(trialCard).toContain('Maximum due now: $0.00');
    expect(trialCard).toContain('Cancellation deadline: at arrival');
    expect(trialCard).toContain('Repeats: "monthly"');
    expect(trialCard).toContain('Cancellation terms: "Cancel before the trial ends"');
    expect(trialCard).not.toContain('2026-11-15T08:00:00');

    const regionCard = renderWatchCard(
      { id: 'larder', site: 'larder.example', bounds_json: JSON.stringify(regionBounds) } as WatchRow,
      'America/Los_Angeles',
      () => 'America/Los_Angeles',
    );
    expect(regionCard).toContain('Venue: "The Larder"');
    expect(regionCard).toContain('Up to $50.00 (USD) for the whole group, including fees.');
    expect(regionCard).toContain('Arrival window: Oct 16, 2026, 7:00 PM through 9:00 PM Los Angeles time');
    expect(regionCard).toContain('I’ll ask first about changes, extras, trials, or subscriptions.');
    expect(regionCard).toContain('I’ll make at most one reservation across all the places I’m watching for this task.');
    expect(regionCard).not.toContain('merchant identity');
  });

  it('compacts verbose watch venue and policy prose within the 2,000-character limit while keeping every arrival window and commitment', async () => {
    const { cardQuestionTooLong } = await import('../../channels/ask-question.js');
    const { watchCardTitle } = await import('./watch-wording.js');
    const longText = (label: string, n: number) => `${label} ${'X\u200BY'.repeat(Math.ceil(n / 3))}`;
    const verboseBounds = {
      ...bounds,
      venue: { id: 'v-big', name: longText('The Very Long Restaurant Name', 360) },
      windows: [
        { start: '2026-10-16T02:00:00.000Z', end: '2026-10-16T04:00:00.000Z' },
        { start: '2026-10-17T02:00:00.000Z', end: '2026-10-17T04:00:00.000Z' },
        { start: '2026-10-18T02:00:00.000Z', end: '2026-10-18T04:00:00.000Z' },
      ],
      financial: {
        ...bounds.financial,
        policy: {
          currency: 'USD',
          dueNowMinor: 10_000,
          commitments: [
            {
              kind: 'conditional_fee' as const,
              terms: longText('Watch no-show commitment', 1200),
              amountMinor: 5_000,
              perPerson: true,
              trigger: longText('Late cancellation', 300),
              cancellationTerms: longText('24h notice required', 300),
              cancellationBeforeMs: 24 * 60 * 60 * 1000,
            },
            {
              kind: 'deposit' as const,
              terms: longText('Watch deposit commitment', 1200),
              amountMinor: 7_500,
              perPerson: false,
            },
          ],
        },
      },
    };
    const card = renderWatchCard(
      { id: 'verbose', site: 'reservations.example.test', bounds_json: JSON.stringify(verboseBounds) } as WatchRow,
      'America/Los_Angeles',
      () => 'Asia/Tokyo',
    );
    expect(cardQuestionTooLong(watchCardTitle(), `${card}\n\n${ERRAND_ORIGIN_LINE}`)).toBeUndefined();
    expect(card).toContain('Site: "reservations.example.test"');
    expect(card).toContain('Party size: 4');
    expect(card.match(/^Arrival window:/gmu)).toHaveLength(3);
    expect(card).toContain('Amount: $50.00 per person × 4');
    expect(card).toContain('Amount: $75.00 total');
    expect(card).toContain('Cancellation deadline: 24 hours before arrival');
    expect(card).toContain('I’ll check until');
  });

  it('never drops arrival windows or policy commitments when a watch exceeds the 2,000-character card limit', async () => {
    const { cardQuestionTooLong } = await import('../../channels/ask-question.js');
    const { watchCardTitle } = await import('./watch-wording.js');
    const hugeBounds = {
      ...bounds,
      windows: Array.from({ length: 12 }, (_, idx) => ({
        start: `2026-10-${16 + idx}T02:00:00.000Z`,
        end: `2026-10-${16 + idx}T04:00:00.000Z`,
      })),
      financial: {
        ...bounds.financial,
        policy: {
          currency: 'USD',
          dueNowMinor: 10_000,
          commitments: Array.from({ length: 6 }, (_, idx) => ({
            kind: 'conditional_fee' as const,
            terms: `Fee rule ${idx + 1}`,
            amountMinor: (idx + 1) * 1_000,
            perPerson: true,
            cancellationBeforeMs: 12 * 60 * 60 * 1000,
          })),
        },
      },
    };
    const card = renderWatchCard(
      { id: 'huge', site: 'reservations.example.test', bounds_json: JSON.stringify(hugeBounds) } as WatchRow,
      'America/Los_Angeles',
      () => 'Asia/Tokyo',
    );
    expect(card.match(/^Arrival window:/gmu)).toHaveLength(12);
    for (let idx = 1; idx <= 6; idx++) {
      expect(card).toContain(`Amount: $${idx}0.00 per person × 4`);
    }
    expect(cardQuestionTooLong(watchCardTitle(), `${card}\n\n${ERRAND_ORIGIN_LINE}`)).toBeDefined();
  });
});

describe('watch persistence, claims, and approval flows', () => {
  let jobId: string;
  beforeEach(async () => {
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
    await runMigrations(await initTestDb());
    if (!(await getDb().hasTable('gws_ea_browser_watches'))) await browserWatchesMigration.up(getDb());
    for (const id of ['watch-main', 'watch-browser'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
      'watch-main',
      'watch-browser',
    );
    const session = (await resolveSystemSession('watch-browser', 'system:a2a:watch-main:watch')).session;
    const job = await new BrowserStore().jobForSession(session);
    if (!job) throw new Error('Expected native browser job');
    jobId = job.id;
    const file = `${root}/browser`;
    fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });

    process.env.GWS_EA_BROWSER_ROOT = file;
  });
  afterEach(async () => {
    await stopHeldBrowserRequests();
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.GWS_EA_BROWSER_ROOT;
    await closeDb();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function executionContext(name: string) {
    const store = new BrowserStore();
    const job = (await store.getJob(jobId))!;
    const { getSession } = await import('../../db/sessions.js');
    const session = (await getSession(job.browser_session_id))!;
    await store.accept(job, session, name, 'purchase', {}, 90_000);
    return holdBrowserRequest(store, {
      async pageForJob(): Promise<never> {
        throw new Error('Unexpected browser');
      },
      async connection(): Promise<never> {
        throw new Error('Unexpected browser');
      },
      async closeJob() {},
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });
  }

  /** An armed watch of the job: a reader watch on `watched`, a site, or a region watch with those bounds. */
  async function seedWatch(id: string, watched: string | WatchBounds = 'resy.com'): Promise<void> {
    const at = '2026-10-15T12:00:00.000Z';
    const region = typeof watched === 'string' ? undefined : watched;
    const site = typeof watched === 'string' ? watched : watched.site;
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches
    (id,job_id,site,address,bounds_json,region_json,region_baseline,region_marked_at,status,created_at,updated_at,next_check_at)
    VALUES(?,?,?,?,?,?,?,?,'armed',?,?,?)`,
      id,
      jobId,
      site,
      `https://${site}/${id}`,
      JSON.stringify(region ?? { ...bounds, site }),
      region ? '{}' : null,
      region ? 'No tables' : null,
      region ? at : null,
      at,
      at,
      at,
    );
    await getDb().run(
      "INSERT INTO gws_ea_browser_watch_job_claims(job_id,state) VALUES(?,'available') ON CONFLICT(job_id) DO NOTHING",
      jobId,
    );
  }

  async function bindPrincipal(): Promise<string[]> {
    const principal = 'gchat:users/watch-principal';
    const at = new Date().toISOString();
    await createMessagingGroup({
      id: 'watch-dm',
      channel_type: 'gchat',
      platform_id: 'spaces/watch-principal',
      name: 'Principal',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    await upsertUser({ id: principal, kind: 'gchat', display_name: 'Principal', created_at: at });
    await upsertUserDm({ user_id: principal, channel_type: 'gchat', messaging_group_id: 'watch-dm', resolved_at: at });
    await bindVerifiedPrincipalUser(principal, at);
    const cards: string[] = [];
    setDeliveryAdapter({
      async deliver(_type, _platform, _thread, _kind, content) {
        cards.push(content);
        return `watch-card-${cards.length}`;
      },
    });
    return cards;
  }

  async function beginWatchAuthority(
    context: Awaited<ReturnType<typeof executionContext>>['context'],
    ids: { id: string; attemptId: string; watchId?: string },
    facts = freeFacts(),
  ) {
    const store = new PurchaseAuthorityStore();
    const authority = await store.create({
      id: ids.id,
      jobId,
      kind: 'watch',
      watchId: ids.watchId ?? 'friday',
      facts,
      bounds: {
        reservation: {
          venueId: 'bistro',
          partySize: 4,
          windowStart: bounds.windows[0].start,
          windowEnd: bounds.windows[0].end,
        },
      },
      attemptId: ids.attemptId,
      expiresAt: bounds.until,
    });
    await getDb().run(
      "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES('resy.com',?,'active',?)",
      jobId,
      new Date().toISOString(),
    );
    await store.begin(context, authority.id, facts, (db, accepted, current) =>
      claimWatchBooking(db, {
        watchId: ids.watchId ?? 'friday',
        jobId,
        authorityId: accepted.id,
        attemptId: accepted.attempt_id,
        requestId: context.request.id,
        facts: current,
        calendarCheckedReservation: facts.reservation!,
        at: new Date().toISOString(),
      }),
    );
    return { store, authority };
  }

  describe('the watch tables', () => {
    it('rebuilds over earlier watches without carrying them, leaving the authorities that named one', async () => {
      await seedWatch('earlier');
      const at = new Date().toISOString();
      await getDb().run(
        "INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at) VALUES('earlier-check','resy.com','timer',?,?)",
        at,
        at,
      );
      await getDb().run(
        "INSERT INTO gws_ea_browser_watch_check_members(check_id,watch_id) VALUES('earlier-check','earlier')",
      );
      await getDb().run(
        "INSERT INTO gws_ea_browser_authorities(id,job_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at,watch_id) VALUES('earlier-authority',?,'watch','committed','{}','{}','[]','earlier-attempt',?,?,'earlier')",
        jobId,
        bounds.until,
        at,
      );
      await getDb().transaction(async () => {
        await browserWatchAddressMigration.up(getDb());
      });
      expect(await getDb().all('SELECT id FROM gws_ea_browser_watches')).toEqual([]);
      expect(await getDb().all('SELECT id FROM gws_ea_browser_watch_checks')).toEqual([]);
      expect(await getDb().get('SELECT watch_id FROM gws_ea_browser_authorities')).toEqual({ watch_id: null });
      // The rebuilt table is the one authorities name.
      await seedWatch('later');
      await getDb().run("UPDATE gws_ea_browser_authorities SET watch_id = 'later'");
      await expect(getDb().run("UPDATE gws_ea_browser_authorities SET watch_id = 'missing'")).rejects.toThrow();
    });
  });

  describe('native watch bounds and one booking claim', () => {
    it('conditionally claims once across sites before any press, including genuinely free bookings', async () => {
      await seedWatch('friday');
      await seedWatch('saturday', 'other.example');
      const facts = freeFacts();
      const input = {
        watchId: 'friday',
        jobId,
        authorityId: 'authority',
        attemptId: 'attempt',
        requestId: 'request',
        facts,
        calendarCheckedReservation: facts.reservation!,
        at: '2026-10-15T12:00:00Z',
      };
      await getDb().transaction(() => claimWatchBooking(getDb(), input));
      expect(
        await getDb().get('SELECT state,watch_id FROM gws_ea_browser_watch_job_claims WHERE job_id = ?', jobId),
      ).toEqual({ state: 'committing', watch_id: 'friday' });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', 'friday')).toEqual({
        status: 'booking',
      });
      const otherFacts = { ...facts, site: 'other.example', origin: 'https://other.example' };
      await expect(
        getDb().transaction(() =>
          claimWatchBooking(getDb(), {
            ...input,
            watchId: 'saturday',
            facts: otherFacts,
            calendarCheckedReservation: otherFacts.reservation!,
          }),
        ),
      ).rejects.toThrow('already claimed');
      await finishWatchPurchase(getDb(), 'friday', 'attempt', true);
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', 'saturday')).toEqual({
        status: 'cancelled',
      });
    });
    it('rejects slot drift after the calendar read without consuming the shared claim', async () => {
      await seedWatch('friday');
      const facts = freeFacts();
      await expect(
        getDb().transaction(() =>
          claimWatchBooking(getDb(), {
            watchId: 'friday',
            jobId,
            authorityId: 'authority',
            attemptId: 'attempt',
            requestId: 'request',
            facts,
            calendarCheckedReservation: { ...facts.reservation!, at: '2026-10-16T20:00:00Z' },
            at: '2026-10-15T12:00:00Z',
          }),
        ),
      ).rejects.toThrow();
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id = ?', jobId)).toEqual({
        state: 'available',
      });
    });
    it('creates a native free-watch authority and joins its claim, request marker and conclusion', async () => {
      await seedWatch('friday');
      await seedWatch('saturday', 'other.example');
      const { context } = await executionContext('native-commit');
      const { store: authorityStore, authority } = await beginWatchAuthority(context, {
        id: 'free-watch',
        attemptId: 'native-attempt',
      });
      expect(await new BrowserStore().request(context.request.id)).toMatchObject({
        commit_started_at: expect.any(String),
      });
      expect(await authorityStore.get(authority.id)).toMatchObject({ state: 'committing' });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'friday')).toEqual({
        status: 'booking',
      });
      expect(await cancelBrowserJob(jobId)).toMatchObject({ status: 'in_progress' });
      await authorityStore.resolve(authority.attempt_id, {
        placed: true,
        source: 'page',
        evidence: { recordId: 'reservation-1' },
        record: { id: 'reservation-1', account: 'principal' },
        outcome: { status: 'booked' },
      });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'friday')).toEqual({
        status: 'booked',
      });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'saturday')).toEqual({
        status: 'cancelled',
      });
    });
    it('refuses invented, foreign-job and financial watch grants without a principal approval', async () => {
      await seedWatch('friday');
      const store = new PurchaseAuthorityStore();
      const facts = freeFacts();
      const base = {
        jobId,
        kind: 'watch' as const,
        watchId: 'missing',
        facts,
        bounds: {
          reservation: {
            venueId: 'bistro',
            partySize: 4,
            windowStart: bounds.windows[0].start,
            windowEnd: bounds.windows[0].end,
          },
        },
        expiresAt: bounds.until,
      };
      await expect(store.create({ ...base, id: 'invented', attemptId: 'invented' })).rejects.toThrow();
      await expect(
        store.create({ ...base, watchId: 'friday', jobId: 'other-job', id: 'foreign', attemptId: 'foreign' }),
      ).rejects.toThrow();
      const financial = {
        ...facts,
        totalMinor: 5000,
        dueNowMinor: 0,
        cardEnding: '4242',
        address: 'Billing address',
        noCommitmentTerms: undefined,
        commitments: [
          {
            kind: 'conditional_fee' as const,
            terms: '$50 no-show fee',
            amountMinor: 5000,
            trigger: 'No show',
            conditionalTrigger: 'no_show' as const,
            cancellationDeadline: '2026-10-15T19:30:00Z',
            cancellationTerms: 'Cancel 24 hours before arrival',
          },
        ],
      };
      await expect(
        store.create({ ...base, watchId: 'friday', facts: financial, id: 'financial', attemptId: 'financial' }),
      ).rejects.toThrow();
      expect(await getDb().all('SELECT * FROM gws_ea_browser_authorities')).toEqual([]);
    });
    it('does not create authority or consume the claim when a job-driven hit cannot read the calendar', async () => {
      await seedWatch('friday');
      const { context } = await executionContext('calendar-failed');
      vi.spyOn(calendarFacts, 'findPrincipalCalendarConflicts').mockRejectedValue(new Error('No calendar access'));
      expect(await prepareWatchPurchase(context, freeFacts())).toEqual({
        status: 'calendar_unavailable',
        watchId: 'friday',
      });
      expect(await getDb().all('SELECT * FROM gws_ea_browser_authorities')).toEqual([]);
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
        state: 'available',
      });
    });
    it('refreshes an unspent child authority when a later hit moves to another approved window', async () => {
      await seedWatch('friday');
      const laterWindow = { start: '2026-10-17T19:00:00Z', end: '2026-10-17T21:00:00Z' };
      await getDb().run(
        'UPDATE gws_ea_browser_watches SET bounds_json=? WHERE id=?',
        JSON.stringify({ ...bounds, windows: [...bounds.windows, laterWindow] }),
        'friday',
      );
      vi.spyOn(calendarFacts, 'findPrincipalCalendarConflicts').mockResolvedValue({
        conflicts: [],
        conflicts_not_listed: 0,
        message: 'Free',
      });
      const first = await prepareWatchPurchase((await executionContext('first-hit')).context, freeFacts());
      expect(first?.status).toBe('ready');
      if (first?.status !== 'ready') throw new Error('Expected first authority');
      const laterFacts = {
        ...freeFacts(),
        reservation: { ...freeFacts().reservation!, at: '2026-10-17T19:30:00Z', endAt: '2026-10-17T21:00:00Z' },
      };
      const later = await prepareWatchPurchase((await executionContext('later-hit')).context, laterFacts);
      expect(later?.status).toBe('ready');
      if (later?.status !== 'ready') throw new Error('Expected later authority');
      expect(later.authorityId).not.toBe(first.authorityId);
      const authorities = new PurchaseAuthorityStore();
      expect(await authorities.get(first.authorityId)).toMatchObject({ state: 'revoked' });
      expect(await authorities.get(later.authorityId)).toMatchObject({
        state: 'live',
        facts_json: JSON.stringify(laterFacts),
      });
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
        state: 'available',
      });
      expect(await prepareWatchPurchase((await executionContext('same-hit')).context, laterFacts)).toEqual(later);
    });
    it('re-arms preparation before the marker, but recovers a marked attempt as unknown and site-blocked', async () => {
      await seedWatch('friday');
      await getDb().run("UPDATE gws_ea_browser_watches SET status='preparing' WHERE id='friday'");
      const { queue, context } = await executionContext('recovery');
      await recoverBrowserWatchState(queue);
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'friday')).toEqual({
        status: 'armed',
      });
      const { store, authority } = await beginWatchAuthority(context, {
        id: 'restart-authority',
        attemptId: 'restart-attempt',
      });
      const stoppedHost = vi.spyOn(queue, 'finish').mockRejectedValue(new Error('Host stopped before answer'));
      await expect(queue.stop()).rejects.toThrow('Host stopped before answer');
      stoppedHost.mockRestore();
      expect(await store.get(authority.id)).toMatchObject({ state: 'committing' });
      expect((await queue.store.request(context.request.id))?.answered_at).toBeNull();
      const startedAt = new Date().toISOString();
      await getDb().run(
        `INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at)
         VALUES(?,?,?,?,?)`,
        'in-flight-check',
        'resy.com',
        'timer',
        startedAt,
        startedAt,
      );
      await getDb().exec(
        "CREATE TRIGGER fail_watch_check_repair BEFORE UPDATE ON gws_ea_browser_watch_checks BEGIN SELECT RAISE(ABORT, 'Scheduled checks unavailable'); END",
      );
      try {
        await recoverAndStartBrowserQueue(queue);
        await expect(repairBrowserWatchChecks(queue)).rejects.toThrow('Scheduled checks unavailable');
      } finally {
        await getDb().exec('DROP TRIGGER IF EXISTS fail_watch_check_repair');
      }
      expect(await store.get(authority.id)).toMatchObject({ state: 'unknown' });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'friday')).toEqual({
        status: 'outcome_unknown',
      });
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
        state: 'unknown',
      });
      expect(await getDb().get('SELECT site FROM gws_ea_browser_purchase_blocks WHERE site=?', 'resy.com')).toEqual({
        site: 'resy.com',
      });
      expect(
        await getDb().get('SELECT finished_at, outcome FROM gws_ea_browser_watch_checks WHERE id=?', 'in-flight-check'),
      ).toEqual({
        finished_at: null,
        outcome: null,
      });
      await queue.stop();
    });
    it('arms a financial watch only through its native principal card, with restart-safe replay and exact host policy', async () => {
      const cards = await bindPrincipal();
      const { context } = await executionContext('setup');
      const terms = '$12.50 per guest for cancellation within 24 hours or no-show';
      vi.spyOn(watchRuntime, 'readBrowserWatchSetup').mockResolvedValue({
        status: 'ready',
        address: BISTRO_ADDRESS,
        availability: {
          status: 'ready',
          site: 'resy.com',
          venue: bounds.venue,
          partySize: 4,
          currency: 'USD',
          timeZone: 'UTC',
          slots: [],
        },
        policy: {
          currency: 'USD',
          dueNowMinor: 0,
          commitments: [
            {
              kind: 'conditional_fee',
              terms,
              amountMinor: 1250,
              perPerson: true,
              trigger: 'Late cancellation or no-show',
              conditionalTrigger: 'cancellation',
              cancellationTerms: 'Cancel at least 24 hours before arrival',
              cancellationBeforeMs: 86_400_000,
            },
          ],
        },
      });
      const pending = await createBrowserWatch(context, {
        site: 'https://resy.com/search',
        parameters: {},
        venue: bounds.venue,
        party_size: 4,
        windows: bounds.windows,
        financial: { currency: 'USD', max_total: '50.00' },
        until: bounds.until,
      });
      expect(pending).toMatchObject({ status: 'awaiting_principal' });
      // Its checks load the address the host read the venue at, signed out.
      expect(await getDb().get('SELECT address FROM gws_ea_browser_watches')).toEqual({ address: BISTRO_ADDRESS });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toContain('Bistro');
      expect(cards[0]).toContain('$50.00');
      expect(cards[0]).toContain(terms);
      // The venue reads by its name: the site's own id for it means nothing to the principal.
      expect(cards[0]).not.toContain('merchant identity');
      const approval = (
        await getDb().all<import('../../types.js').PendingApproval>(
          "SELECT * FROM pending_approvals WHERE action='browser_watch_setup'",
        )
      )[0];
      // The card names the errand in the principal's words, never its internal thread.
      expect(approval.question.endsWith(`\n\n${ERRAND_ORIGIN_LINE}`)).toBe(true);
      expect(approval.question).not.toContain(jobId);
      await handleApprovalsResponse({
        questionId: approval.approval_id,
        value: 'approve',
        userId: 'gchat:users/operator',
        channelType: 'gchat',
        platformId: 'spaces/watch-principal',
        threadId: null,
      });
      expect(
        await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', pending.watch_id as string),
      ).toEqual({ status: 'awaiting_principal' });
      await getDb().run("UPDATE pending_approvals SET status='approved' WHERE approval_id=?", approval.approval_id);
      await resumeApprovedApprovals();
      expect(
        await getDb().get(
          'SELECT status,approval_id FROM gws_ea_browser_watches WHERE id=?',
          pending.watch_id as string,
        ),
      ).toEqual({ status: 'armed', approval_id: approval.approval_id });
      expect(await getDb().all('SELECT * FROM gws_ea_browser_authorities')).toEqual([]);
      await createBrowserWatch(context, {
        site: 'https://resy.com/search',
        parameters: {},
        venue: bounds.venue,
        party_size: 4,
        windows: bounds.windows,
        financial: { currency: 'USD', max_total: '50.00' },
        until: bounds.until,
      });
      expect(cards).toHaveLength(1);
    });
    it.each(['available', 'failed', 'held'])(
      'settles a verified booking with recipe metadata %s, promoting only its recorded path',
      async (metadataState) => {
        await seedWatch('friday');
        const step = {
          action: { kind: 'click', ref: 'e1', generation: 1 },
          targets: [
            {
              role: 'button',
              name: 'Reserve',
              ordinal: 0,
              count: 1,
              framePath: [],
              frameUrls: ['https://resy.com/venue/bistro'],
            },
          ],
          before: { url: 'https://resy.com/venue/bistro' },
          after: { url: 'https://resy.com/venue/bistro' },
          readOnly: false,
          stopReason: 'purchase_control',
        };
        await getDb().run(
          'INSERT INTO gws_ea_browser_action_trace VALUES(?,?,?,?,?)',
          jobId,
          0,
          'preparation',
          JSON.stringify(step),
          new Date().toISOString(),
        );
        const { context } = await executionContext('verified-path');
        const saved = await saveBrowserRecipe(context, {
          name: 'Book',
          first_action: 0,
          last_action: 0,
          parameters: [],
        });
        expect(await getDb().all('SELECT * FROM gws_ea_browser_watch_recipe_links')).toEqual([]);
        const { store, authority } = await beginWatchAuthority(context, {
          id: 'recipe-authority',
          attemptId: 'recipe-attempt',
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let releasedByTimer = false;
        let catalogReads = 0;
        const pending: Promise<unknown>[] = [];
        const alarm = setTimeout(() => {
          releasedByTimer = true;
          release();
        }, 1_000);
        const get = getDb().get.bind(getDb());
        const catalog = vi.spyOn(getDb(), 'get').mockImplementation(async (sql, ...parameters) => {
          if (sql.includes('FROM gws_ea_browser_recipes')) {
            catalogReads++;
            if (metadataState === 'failed') throw new Error('Catalog unavailable');
            if (metadataState === 'held') {
              const read = held.then(() => get(sql, ...parameters));
              pending.push(read);
              return read;
            }
          }
          return get(sql, ...parameters);
        });
        try {
          await store.resolve(authority.attempt_id, {
            placed: true,
            source: 'page',
            evidence: { recordId: 'reservation-recipe' },
            record: { id: 'reservation-recipe', account: 'principal' },
            outcome: { status: 'booked' },
          });
          expect(catalogReads).toBeGreaterThan(0);
          expect(releasedByTimer).toBe(false);
        } finally {
          release();
          clearTimeout(alarm);
          await Promise.all(pending);
          catalog.mockRestore();
        }
        expect(await store.get(authority.id)).toMatchObject({ state: 'committed' });
        expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
          state: 'booked',
        });
        expect(
          await getDb().all('SELECT booking_recipe_id,source_attempt_id FROM gws_ea_browser_watch_recipe_links'),
        ).toEqual(
          metadataState !== 'available'
            ? []
            : [{ booking_recipe_id: saved.recipe_id, source_attempt_id: 'recipe-attempt' }],
        );
        await getDb().run(
          'INSERT INTO gws_ea_browser_action_trace VALUES(?,?,?,?,?)',
          jobId,
          1,
          'later-preparation',
          JSON.stringify(step),
          new Date().toISOString(),
        );
        await saveBrowserRecipe(context, { name: 'Different path', first_action: 1, last_action: 1, parameters: [] });
        expect(await getDb().all('SELECT booking_recipe_id FROM gws_ea_browser_watch_recipe_links')).toEqual(
          metadataState !== 'available' ? [] : [{ booking_recipe_id: saved.recipe_id }],
        );
      },
    );
    it('does not let two jobs consume the same shared slot under different venue display spellings', async () => {
      await seedWatch('first');
      const facts = freeFacts();
      const firstJob = jobId;
      await getDb().transaction(() =>
        claimWatchBooking(getDb(), {
          watchId: 'first',
          jobId: firstJob,
          authorityId: 'first-authority',
          attemptId: 'first-attempt',
          requestId: 'first-request',
          facts,
          calendarCheckedReservation: facts.reservation!,
          at: '2026-10-15T12:00:00Z',
        }),
      );
      const session = (await resolveSystemSession('watch-browser', 'system:a2a:watch-main:second')).session;
      jobId = (await new BrowserStore().jobForSession(session))!.id;
      await seedWatch('second');
      await getDb().run(
        'UPDATE gws_ea_browser_watches SET bounds_json=? WHERE id=?',
        JSON.stringify({ ...bounds, venue: { id: 'bistro', name: 'BISTRO' } }),
        'second',
      );
      const otherFacts = { ...facts, reservation: { ...facts.reservation!, venueName: 'BISTRO' } };
      await expect(
        getDb().transaction(() =>
          claimWatchBooking(getDb(), {
            watchId: 'second',
            jobId,
            authorityId: 'second-authority',
            attemptId: 'second-attempt',
            requestId: 'second-request',
            facts: otherFacts,
            calendarCheckedReservation: otherFacts.reservation,
            at: '2026-10-15T12:00:00Z',
          }),
        ),
      ).rejects.toThrow();
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims WHERE job_id=?', jobId)).toEqual({
        state: 'available',
      });
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id=?', 'second')).toEqual({
        status: 'armed',
      });
    });
  });

  describe('a paid reader watch reads the venue’s terms itself', () => {
    const NO_SHOW = 'No-show fee: $25 per guest, charged if you miss your reservation.';
    const noShow = (amountMinor: number | undefined) => ({
      currency: 'USD',
      dueNowMinor: 0,
      commitments: [
        {
          kind: 'conditional_fee' as const,
          terms: NO_SHOW,
          ...(amountMinor === undefined ? {} : { amountMinor }),
          perPerson: true,
          trigger: 'No-show',
          conditionalTrigger: 'no_show' as const,
          cancellationTerms: 'Cancel at least 24 hours before arrival',
          cancellationBeforeMs: 86_400_000,
        },
      ],
    });
    it('refuses over-bounds or unreadable policies and arms with host-read terms regardless of agent wording', async () => {
      const cards = await bindPrincipal();
      const { context } = await executionContext('paid-watch');
      const mockPolicy = (
        policy: Awaited<ReturnType<typeof watchRuntime.readBrowserWatchSetup>> extends infer Setup
          ? Setup extends { policy?: infer Policy }
            ? Policy
            : never
          : never,
      ) =>
        vi.spyOn(watchRuntime, 'readBrowserWatchSetup').mockResolvedValueOnce({
          status: 'ready',
          address: BISTRO_ADDRESS,
          availability: {
            status: 'ready',
            site: 'resy.com',
            venue: bounds.venue,
            partySize: 4,
            currency: 'USD',
            timeZone: 'UTC',
            slots: [],
          },
          policy,
        });
      const baseReq = {
        site: 'https://resy.com/search',
        parameters: {},
        venue: bounds.venue,
        party_size: 4,
        windows: bounds.windows,
        until: bounds.until,
      };

      mockPolicy(noShow(2500));
      const over = await createBrowserWatch(context, {
        ...baseReq,
        financial: { currency: 'USD', max_total: '80.00' },
      });
      expect(over).toMatchObject({ status: 'refused', reason: 'terms_over_bounds', exposure: '$100.00' });
      expect(over.message).toContain('$100.00');
      expect(over.message).toContain('$80.00');
      expect(over.message).toContain(NO_SHOW);
      expect(over.message).toMatch(/EXTERNAL_UNTRUSTED_CONTENT/);
      expect(cards).toEqual([]);

      mockPolicy(noShow(undefined));
      expect(
        await createBrowserWatch(context, { ...baseReq, financial: { currency: 'USD', max_total: '100.00' } }),
      ).toEqual({
        status: 'refused',
        reason: 'terms_unavailable',
      });
      expect(cards).toEqual([]);

      mockPolicy(noShow(2500));
      const armed = await createBrowserWatch(context, {
        ...baseReq,
        financial: { currency: 'USD', max_total: '100.00', terms: 'a no-show fee of about $25 a head' },
      });
      expect(armed).toMatchObject({ status: 'awaiting_principal' });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toContain(NO_SHOW);
      expect(cards[0]).toContain('Amount: $25.00 per person × 4');
      expect(cards[0]).toContain('Cancellation deadline: 24 hours before arrival');
      expect(cards[0]).not.toContain('conditional_fee');
      expect(cards[0]).not.toContain('about $25 a head');
    });
  });

  describe('venue release schedules and card times', () => {
    it("stores the rule once, on the venue's clock as the host reads it, outside the bounds the principal approves", async () => {
      await getDb().run(
        "UPDATE gws_ea_profile SET principal_first_name = 'Morgan', principal_last_name = 'Ellery',principal_timezone = 'America/Los_Angeles' WHERE singleton = 1",
      );
      const cards = await bindPrincipal();
      const { context } = await executionContext('release-setup');
      const terms = '¥5,000 per guest for cancellation within 24 hours or no-show';
      vi.spyOn(watchRuntime, 'readBrowserWatchSetup').mockResolvedValue({
        status: 'ready',
        address: BISTRO_ADDRESS,
        availability: {
          status: 'ready',
          site: 'resy.com',
          venue: bounds.venue,
          partySize: 4,
          currency: 'JPY',
          timeZone: 'Asia/Tokyo',
          slots: [],
        },
        policy: {
          currency: 'JPY',
          dueNowMinor: 0,
          commitments: [
            {
              kind: 'conditional_fee',
              terms,
              amountMinor: 5000,
              perPerson: true,
              trigger: 'Late cancellation or no-show',
              conditionalTrigger: 'cancellation',
              cancellationTerms: 'Cancel at least 24 hours before arrival',
              cancellationBeforeMs: 86_400_000,
            },
          ],
        },
      });
      const request = {
        ...free,
        windows: [{ start: '2026-11-24T19:00:00+09:00', end: '2026-11-24T21:00:00+09:00' }],
        financial: { currency: 'JPY', max_total: '20000' },
        until: '2026-11-24T00:00:00Z',
      };
      const created = await createBrowserWatch(context, {
        ...request,
        // The host's own read of the venue's zone outranks the agent's.
        release: {
          days_ahead: 30,
          time: '10:00',
          wording: 'Tables released 30 days ahead at 10:00',
          time_zone: 'Asia/Seoul',
        },
      });
      expect(created).toMatchObject({ status: 'awaiting_principal' });
      const id = created.watch_id as string;
      const stored = {
        schedule: { kind: 'days_ahead', days: 30 },
        time: '10:00',
        timeZone: 'Asia/Tokyo',
        wording: 'Tables released 30 days ahead at 10:00',
      };
      const watch = (await getBrowserWatch(id))!;
      expect(JSON.parse(watch.release_json!)).toEqual(stored);
      const approval = (
        await getDb().all<import('../../types.js').PendingApproval>(
          "SELECT * FROM pending_approvals WHERE action='browser_watch_setup'",
        )
      )[0];
      const approved = JSON.parse(approval.payload) as { bounds: WatchBounds };
      expect(approved.bounds).toEqual(JSON.parse(watch.bounds_json));
      expect(JSON.stringify(approved)).not.toContain('release');
      expect(cards[0]).toContain(
        'Arrival window: Nov 24, 2026, 7:00 PM through 9:00 PM Tokyo time (Nov 24, 2026, 2:00 AM through 4:00 AM Los Angeles time)',
      );
      expect(cards[0]).toContain('I’ll check until Nov 23, 2026, 4:00 PM Los Angeles time');
      // A repeat of the request cannot change the rule, nor can the principal's approval.
      await createBrowserWatch(context, {
        ...request,
        release: { day_of_month: 1, months_ahead: 2, time: '09:00', wording: 'Opens on the 1st' },
      });
      await getDb().run("UPDATE pending_approvals SET status='approved' WHERE approval_id=?", approval.approval_id);
      await resumeApprovedApprovals();
      expect(await getDb().get('SELECT status,release_json FROM gws_ea_browser_watches WHERE id=?', id)).toEqual({
        status: 'armed',
        release_json: JSON.stringify(stored),
      });
    });
  });

  describe('watches on sites with no reader', () => {
    it('lets a free press or a card on the watched site spend the job’s one booking, and its outcome end the watch', async () => {
      await seedWatch('larder', regionBounds);
      await seedWatch('elsewhere', { ...regionBounds, site: 'tables.example' });
      const at = new Date().toISOString();
      // A commit on another site touches nothing.
      await claimRegionWatchCommit(getDb(), {
        jobId,
        site: 'bistro.example',
        attemptId: 'other',
        requestId: 'r0',
        at,
      });
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims')).toEqual({ state: 'available' });
      await claimRegionWatchCommit(getDb(), { jobId, site: 'larder.example', attemptId: 'free', requestId: 'r1', at });
      expect(await getDb().get('SELECT state,watch_id,attempt_id FROM gws_ea_browser_watch_job_claims')).toEqual({
        state: 'committing',
        watch_id: 'larder',
        attempt_id: 'free',
      });
      expect(await getBrowserWatch('larder')).toMatchObject({ status: 'booking' });
      // The claim is spent: a second commit leaves the other watch armed.
      await claimRegionWatchCommit(getDb(), { jobId, site: 'tables.example', attemptId: 'again', requestId: 'r2', at });
      expect(await getBrowserWatch('elsewhere')).toMatchObject({ status: 'armed' });
      await finishWatchCommit(getDb(), jobId, 'other', true);
      expect(await getBrowserWatch('larder')).toMatchObject({ status: 'booking' });
      await finishWatchCommit(getDb(), jobId, 'free', true);
      expect(await getDb().get('SELECT state FROM gws_ea_browser_watch_job_claims')).toEqual({ state: 'booked' });
      expect(await getBrowserWatch('larder')).toMatchObject({ status: 'booked' });
      // The job's other watches end with it.
      expect(await getBrowserWatch('elsewhere')).toMatchObject({ status: 'cancelled' });
    });

    // A free booking spends only a watch its page's venue, party and start do not fall outside; a fact the page leaves
    // unstated may be the watched table, so it spends the first watch it may be.
    it('spends only the matching watch across venue, party, window, and unstated-fact free bookings', async () => {
      await seedWatch('early', {
        ...regionBounds,
        windows: [{ start: '2026-10-17T00:00:00.000Z', end: '2026-10-17T01:00:00.000Z' }],
      });
      await seedWatch('larder', regionBounds);
      const nonMatching: Array<[string, GenericBookingFacts]> = [
        ['another venue', { venue: 'The Larder Annex', partySize: 2, at: '2026-10-16T19:30:00-07:00' }],
        ['another party size', { venue: 'The Larder', partySize: 4, at: '2026-10-16T19:30:00-07:00' }],
        ['a start outside both windows', { venue: 'The Larder', partySize: 2, at: '2026-10-16T22:15:00-07:00' }],
      ];
      for (const [label, booking] of nonMatching) {
        await claimRegionWatchCommit(getDb(), {
          jobId,
          site: 'larder.example',
          attemptId: 'free',
          requestId: 'free',
          at: new Date().toISOString(),
          booking,
        });
        expect(await getDb().get('SELECT state,watch_id FROM gws_ea_browser_watch_job_claims'), label).toEqual({
          state: 'available',
          watch_id: null,
        });
      }
      // Case-insensitive match spends the matching watch ('larder').
      await claimRegionWatchCommit(getDb(), {
        jobId,
        site: 'larder.example',
        attemptId: 'free-larder',
        requestId: 'free-larder',
        at: new Date().toISOString(),
        booking: { venue: 'THE LARDER', partySize: 2, at: '2026-10-16T19:30:00-07:00' },
      });
      expect(await getDb().get('SELECT state,watch_id FROM gws_ea_browser_watch_job_claims')).toEqual({
        state: 'committing',
        watch_id: 'larder',
      });
      expect(await getDb().all('SELECT id,status FROM gws_ea_browser_watches ORDER BY id')).toEqual([
        { id: 'early', status: 'armed' },
        { id: 'larder', status: 'booking' },
      ]);

      // Unstated party/time falls back to the first matching watch ('early') on a fresh claim.
      await getDb().run("UPDATE gws_ea_browser_watch_job_claims SET state='available',watch_id=NULL,attempt_id=NULL");
      await getDb().run("UPDATE gws_ea_browser_watches SET status='armed'");
      await claimRegionWatchCommit(getDb(), {
        jobId,
        site: 'larder.example',
        attemptId: 'free-early',
        requestId: 'free-early',
        at: new Date().toISOString(),
        booking: { venue: 'The Larder', timeText: 'Saturday evening' },
      });
      expect(await getDb().get('SELECT state,watch_id FROM gws_ea_browser_watch_job_claims')).toEqual({
        state: 'committing',
        watch_id: 'early',
      });
      expect(await getDb().all('SELECT id,status FROM gws_ea_browser_watches ORDER BY id')).toEqual([
        { id: 'early', status: 'booking' },
        { id: 'larder', status: 'armed' },
      ]);
    });

    it('asks for a region only where the host has no reader, and refuses one where it reads the venue itself', async () => {
      const { context } = await executionContext('region-setup');
      expect(await createBrowserWatch(context, regionRequest)).toEqual({
        status: 'refused',
        reason: 'region_required',
      });
      const region = { ref: 'e5', generation: 1 };
      expect(
        await createBrowserWatch(context, {
          ...regionRequest,
          site: 'https://www.resy.com/',
          region,
        }),
      ).toEqual({ status: 'refused', reason: 'site_has_reader' });
      // A release on a site with no reader needs the venue's zone from the agent.
      expect(
        await createBrowserWatch(context, {
          ...regionRequest,
          region,
          release: { days_ahead: 30, time: '10:00', wording: 'Tables open 30 days ahead at 10:00' },
        }),
      ).toEqual({ status: 'refused', reason: 'release_zone_unknown' });
      expect(await getDb().all('SELECT id FROM gws_ea_browser_watches')).toEqual([]);
    });

    it('refuses a reader watch whose page is not the address its checks would load, and stores no watch', async () => {
      const { context } = await executionContext('reader-not-at-address');
      vi.spyOn(watchRuntime, 'readBrowserWatchSetup').mockResolvedValue({
        status: 'refused',
        reason: 'not_at_address',
      });
      expect(await createBrowserWatch(context, free)).toEqual({ status: 'refused', reason: 'not_at_address' });
      expect(await getDb().all('SELECT id FROM gws_ea_browser_watches')).toEqual([]);
    });

    it('keeps a queued release readable when the queue runs the watch action', async () => {
      // The queue keeps the agent's own fields, so the run reads a release rule as the agent sent it.
      const { queue } = await executionContext('queued-release');
      await queue.stop();
      await recoverAndStartBrowserQueue(queue);
      try {
        vi.spyOn(watchRuntime, 'readBrowserWatchSetup').mockResolvedValue({
          status: 'ready',
          address: BISTRO_ADDRESS,
          availability: {
            status: 'ready',
            site: 'resy.com',
            venue: bounds.venue,
            partySize: 4,
            currency: 'USD',
            timeZone: 'America/New_York',
            slots: [],
          },
        });
        const job = (await new BrowserStore().getJob(jobId))!;
        const { getSession } = await import('../../db/sessions.js');
        const session = (await getSession(job.browser_session_id))!;
        await queue.accept(
          'watch',
          {
            action: 'watch',
            requestId: 'queued',
            ...free,
            release: { days_ahead: 30, time: '10:00', wording: 'Tables released 30 days ahead at 10:00' },
          },
          session,
          'queued',
        );
        await queue.idle();
        const answer = await getDb().get<{ answer_json: string }>(
          "SELECT answer_json FROM gws_ea_browser_requests WHERE request_id = 'queued'",
        );
        expect(JSON.parse(answer!.answer_json)).toMatchObject({ ok: true, data: { status: 'armed' } });
        expect(await getDb().get('SELECT release_json FROM gws_ea_browser_watches')).toEqual({
          release_json: expect.stringContaining('"timeZone":"America/New_York"') as unknown,
        });
      } finally {
        await queue.stop();
      }
    });
  });

  describe('a watch the principal declines', () => {
    /** A financial watch of the job awaiting its card, posted to the principal as the job asks for one. */
    async function awaitingCard(id: string): Promise<{ approval: PendingApproval; session: Session; cards: string[] }> {
      const cards = await bindPrincipal();
      await seedWatch(id);
      await getDb().run("UPDATE gws_ea_browser_watches SET status = 'awaiting_principal' WHERE id = ?", id);
      const job = (await new BrowserStore().getJob(jobId))!;
      const session = (await getSession(job.browser_session_id))!;
      const approvalId = await requestApproval({
        session,
        agentName: 'browser',
        action: 'browser_watch_setup',
        payload: { watchId: id, jobId, bounds },
        title: 'Approve this reservation watch?',
        question: 'Watch Bistro for a table for 4.',
        approverUserId: 'gchat:users/watch-principal',
        originLine: ERRAND_ORIGIN_LINE,
      });
      const approval = (await getPendingApproval(approvalId!))!;
      await getDb().run(
        'UPDATE gws_ea_browser_watches SET approval_id = ?,approval_json = ? WHERE id = ?',
        approval.approval_id,
        JSON.stringify(approval),
        id,
      );
      return { approval, session, cards };
    }
    /** What the job's session heard about a decision on its watch. */
    async function told(session: Session): Promise<string[]> {
      const rows = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
        mailbox.getInboundHistory(100),
      );
      return (rows ?? [])
        .map((row) => (JSON.parse(row.content) as { text?: string }).text ?? '')
        .filter((text) => /declined|rejected/u.test(text));
    }

    it('tells the job once, as the principal’s decision, and leaves the card as the principal answered it', async () => {
      const { approval, session, cards } = await awaitingCard('declined');
      await handleApprovalsResponse({
        questionId: approval.approval_id,
        value: 'reject',
        userId: 'gchat:users/watch-principal',
        channelType: 'gchat',
        platformId: 'spaces/watch-principal',
        threadId: null,
      });
      await deliverWatchNotices();
      const notes = await told(session);
      expect(notes).toHaveLength(1);
      expect(JSON.parse(notes[0])).toMatchObject({
        type: 'browser_watch_outcome',
        watch_id: 'declined',
        status: 'rejected',
        message: expect.stringContaining('The principal declined this watch'),
      });
      expect(notes[0]).not.toMatch(/admin|browser_watch_setup|appr-/u);
      expect(await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', 'declined')).toEqual({
        status: 'cancelled',
      });
      expect(cards.some((card) => card.includes('Reservation watch cancelled.'))).toBe(false);
    });

    it('sends a non-main errand back to its actual delegator when its watch is declined', async () => {
      await createAgentGroup({
        id: 'watch-planner',
        name: 'Planner',
        folder: 'watch-planner',
        agent_provider: null,
        created_at: new Date().toISOString(),
      });

      await configureBrowserAccess(`${root}/browser`, ['watch-planner']);
      const delegated = (await resolveSystemSession('watch-browser', 'system:a2a:watch-planner:table')).session;
      const job = await new BrowserStore().jobForSession(delegated);
      expect(job).toBeDefined();
      jobId = job!.id;
      const { approval, session } = await awaitingCard('planner-declined');
      await finalizeReject(approval, 'gchat:users/watch-principal', { reason: 'another evening' });
      const notes = await told(session);
      expect(notes).toHaveLength(1);
      const notice = JSON.parse(notes[0]) as { message: string };
      expect(notice.message).toContain('planner');
      expect(notice.message).not.toMatch(/report this to main/u);
    });

    it('commits a declined watch and its recoverable notice together, then retries after a failed insert', async () => {
      const { approval, session } = await awaitingCard('declined-interrupted');
      const db = getDb();
      const run = db.run.bind(db);
      let interrupt = true;
      const write = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
        if (interrupt && sql.includes('INSERT INTO gws_ea_browser_watch_notices')) {
          interrupt = false;
          throw new Error('notice insert interrupted');
        }
        return run(sql, ...params);
      });
      try {
        await finalizeReject(approval, 'gchat:users/watch-principal', { reason: 'too late' });
        expect((await getBrowserWatch('declined-interrupted'))?.status).toBe('awaiting_principal');
        expect(await told(session)).toEqual([]);
      } finally {
        write.mockRestore();
      }
      await resumeRejectedApprovals();
      await deliverWatchNotices();
      await resumeRejectedApprovals();
      expect((await getBrowserWatch('declined-interrupted'))?.status).toBe('cancelled');
      const notes = await told(session);
      expect(notes).toHaveLength(1);
      expect((JSON.parse(notes[0]) as { message: string }).message).toContain('"too late"');
    });
  });
});
