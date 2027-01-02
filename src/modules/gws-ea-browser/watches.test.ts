import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  return `${tmpdir()}/browser-watch-tests-${process.pid}`;
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import type { Page } from 'playwright-core';
import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getPendingApproval } from '../../db/sessions.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { finalizeReject } from '../approvals/finalize.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import * as calendarFacts from '../gws-ea-meetings/calendar-facts.js';
import '../gws-ea-privacy/index.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import '../gws-ea-profile/index.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import './index.js';
import * as loginStoreModule from './login-store.js';
import * as managementPolicy from './management-url-policy.js';
import { ERRAND_PAYMENT_ORIGIN_LINE } from './payment-types.js';
import { purchaseAction } from './purchase.js';
import { configureBrowserAccess } from './testing/browser-access.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import * as watchRuntime from './watch-runtime.js';
import {
  boundsOf,
  getBrowserWatch,
  parseWatchBaseline,
  watchConsentCookies,
  type WatchRow,
  watchIgnoreText,
  watchSubtractiveSelectors,
} from './watch-state.js';
import { renderWatchCard } from './watch-wording.js';
import {
  applyPrincipalWatchAction,
  createBrowserWatch,
  rearmBrowserWatch,
  validateWatchRequest,
  watchPageAction,
} from './watches.js';

let prevAdapter: ChannelDeliveryAdapter | undefined;
let session: Session;
let errandId: string;
let coordinator: ErrandControlCoordinator;
let sentQuestions: Array<{ title?: string; question: string }>;

function makeContext(requestId: string): BrowserExecutionContext {
  const store = new BrowserStore();
  return {
    kind: 'request',
    job: {
      id: errandId,
      thread_id: `thread-${errandId}`,
      source_agent_group_id: 'watch-main',
      browser_session_id: session.id,
      cancelled: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    session,
    request: { id: requestId },
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    store,
    runtime: {
      pageForJob: async () => {
        throw new Error('Unexpected pageForJob');
      },
      connection: async () => {
        throw new Error('Unexpected connection');
      },
      discardPage: async () => undefined,
      closeJob: async () => undefined,
      withActivity: <T>(op: () => Promise<T>) => op(),
      onDisconnected: () => () => undefined,
    },
    page: async () => ({ url: () => 'https://tickets.example/event/1', isClosed: () => false }) as unknown as Page,
    assertActive: async () => undefined,
    wakeWaiters: async () => undefined,
    remaining: () => 60_000,
    markCommitStarted: async () => undefined,
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-15T12:00:00Z'));
  fs.mkdirSync(`${root}/browser`, { recursive: true, mode: 0o700 });
  process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
  vi.spyOn(managementPolicy, 'blocksManagedLogins').mockImplementation(async (rawUrl) => rawUrl.includes('/logins'));
  useAvailableBrowser();
  sentQuestions = [];
  prevAdapter = setDeliveryAdapter({
    deliver: async (_channelType, _platformId, _threadId, _kind, content) => {
      try {
        const parsed = JSON.parse(content) as { title?: string; question?: string; text?: string };
        sentQuestions.push({ title: parsed.title, question: parsed.question ?? parsed.text ?? content });
      } catch (error) {
        if (error instanceof SyntaxError) sentQuestions.push({ question: content });
        else throw error;
      }
      return `msg-${sentQuestions.length}`;
    },
  });

  const db = await initTestDb();
  await runMigrations(db);
  for (const id of ['watch-main', 'watch-browser', 'watch-sub']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  }
  await db.run(
    `UPDATE gws_ea_profile
     SET assistant_first_name = 'Juno', principal_first_name = 'Morgan',
         main_agent_group_id = 'watch-main', browser_agent_group_id = 'watch-browser'
     WHERE singleton = 1`,
  );
  await configureBrowserAccess(`${root}/browser`, ['watch-main', 'watch-sub']);
  await upsertUser({
    id: 'slack:U_PRINCIPAL',
    kind: 'human',
    display_name: 'Morgan',
    created_at: new Date().toISOString(),
  });
  await createMessagingGroup({
    id: 'slack:D_PRINCIPAL',
    channel_type: 'slack',
    instance: 'slack',
    platform_id: 'D_PRINCIPAL',
    name: 'Morgan DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
  await upsertUserDm({
    user_id: 'slack:U_PRINCIPAL',
    channel_type: 'slack',
    messaging_group_id: 'slack:D_PRINCIPAL',
    resolved_at: new Date().toISOString(),
  });
  await bindVerifiedPrincipalUser('slack:U_PRINCIPAL', new Date().toISOString());

  session = (await resolveSystemSession('watch-browser', 'system:errand:watch-1')).session;
  coordinator = new ErrandControlCoordinator(db);
  const created = await coordinator.createErrand({
    id: 'errand-watch-1',
    threadId: 'system:errand:watch-1',
    browserSessionId: session.id,
    sourceAgentGroupId: 'watch-main',
    isMainDelegator: true,
    title: 'Watch concert tickets',
    goal: 'Monitor tickets.example and book within $50 if available',
    identityContext: 'assistant',
    mandate: {
      spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
      effects: ['navigate', 'fill', 'choose', 'book', 'pay_via_pay_tool'],
    },
  });
  if (!created.ok) throw new Error(created.message);
  errandId = created.errand.id;
});

afterEach(async () => {
  if (prevAdapter) setDeliveryAdapter(prevAdapter);
  vi.restoreAllMocks();
  delete process.env.GWS_EA_BROWSER_ROOT;
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

const readySetup: watchRuntime.GenericWatchSetupResult = {
  status: 'ready',
  address: 'https://tickets.example/event/1',
  playwrightVersion: '1.64.0',
  schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: 'https://tickets.example/event/1' },
  consentCookies: [
    {
      name: 'gdpr_consent',
      value: 'accepted',
      domain: '.tickets.example',
      path: '/',
      expires: -1,
      secure: true,
      sameSite: 'Lax',
    },
  ],
};

describe('watch_page validation and security URL gates', () => {
  it('validates create/list/cancel/rearm operations and filter limits', () => {
    expect(() => watchPageAction.validate({ operation: 'bogus' })).toThrow();
    expect(() => validateWatchRequest({ site: 'http://tickets.example/a', until: '2026-10-16T18:00:00Z' })).toThrow();
    expect(() =>
      validateWatchRequest({
        site: 'https://tickets.example/a',
        until: '2026-10-16T18:00:00Z',
        on_match: 'wake_to_book',
      }),
    ).toThrow();
    expect(() =>
      validateWatchRequest({
        site: 'https://tickets.example/a',
        until: '2026-10-16T18:00:00Z',
        ignore_text: Array.from({ length: 21 }, (_, i) => `item-${i}`),
      }),
    ).toThrow();

    const parsed = validateWatchRequest({
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_confirm',
      ignore_text: ['Flash sale'],
      subtractive_selectors: ['.countdown'],
    });
    expect(parsed.on_match).toBe('wake_to_confirm');
    expect(parsed.ignore_text).toEqual(['Flash sale']);
    expect(parsed.subtractive_selectors).toEqual(['.countdown']);
  });

  it('refuses /logins URLs and URLs carrying undisclosed personal data', async () => {
    const setupSpy = vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const blockedLogin = await createBrowserWatch(makeContext('req-login-url'), {
      site: 'https://app.example/logins',
      until: '2026-10-16T18:00:00Z',
    });
    expect(blockedLogin).toMatchObject({ status: 'refused', reason: 'blocked_address' });
    expect(setupSpy).not.toHaveBeenCalled();

    await addPrivateValue({ kind: 'phone', label: 'Mobile', value: '+14155550199' });
    const blockedPersonal = await createBrowserWatch(makeContext('req-phone-url'), {
      site: 'https://tickets.example/event/1?phone=%2B14155550199',
      until: '2026-10-16T18:00:00Z',
    });
    expect(blockedPersonal).toMatchObject({ status: 'refused', reason: 'personal_data' });
    expect(setupSpy).not.toHaveBeenCalled();
  });

  it('keeps verbose venue labels within the 2,000-character card limit while retaining every window and financial cap', async () => {
    const { cardQuestionTooLong } = await import('../../channels/ask-question.js');
    const { watchCardTitle } = await import('./watch-wording.js');
    const longText = (label: string, n: number) => `${label} ${'X\u200BY'.repeat(Math.ceil(n / 3))}`;
    const verboseBounds = {
      site: 'reservations.example.test',
      venue: { id: 'v-big', name: longText('The Very Long Restaurant Name', 360) },
      partySize: 4,
      windows: [
        { start: '2026-10-16T02:00:00.000Z', end: '2026-10-16T04:00:00.000Z' },
        { start: '2026-10-17T02:00:00.000Z', end: '2026-10-17T04:00:00.000Z' },
        { start: '2026-10-18T02:00:00.000Z', end: '2026-10-18T04:00:00.000Z' },
      ],
      financial: {
        freeOnly: false,
        currency: 'USD',
        maxTotalMinor: 25_000,
        maxDueNowMinor: 10_000,
      },
      until: '2026-10-18T18:00:00.000Z',
    };
    const card = renderWatchCard(
      {
        id: 'verbose',
        site: 'reservations.example.test',
        address: 'https://reservations.example.test/venues/the-very-long-restaurant/tables',
        bounds_json: JSON.stringify(verboseBounds),
      } as WatchRow,
      'America/Los_Angeles',
      () => 'Asia/Tokyo',
    );
    expect(cardQuestionTooLong(watchCardTitle(false), `${card}\n\n${ERRAND_PAYMENT_ORIGIN_LINE}`)).toBeUndefined();
    expect(card).toContain('Site: "reservations.example.test"');
    expect(card).toContain('Page: "https://reservations.example.test/venues/the-very-long-restaurant/tables"');
    expect(card).toContain('Party size: 4');
    expect(card.match(/^Window:/gmu)).toHaveLength(3);
    expect(card).toContain('Maximum total: up to $250.00 (USD)');
    expect(card).toContain('I will monitor until');
  });

  it('distinguishes same-site wake_to_book approval cards by page address even without a venue', () => {
    const sharedBounds = {
      site: 'tickets.example',
      windows: [{ start: '2026-10-16T19:00:00Z', end: '2026-10-16T21:00:00Z' }],
      financial: { freeOnly: false, currency: 'USD', maxTotalMinor: 4_500, maxDueNowMinor: 4_500 },
      until: '2026-10-16T18:00:00Z',
    };
    const cardA = renderWatchCard(
      {
        id: 'watch-a',
        site: 'tickets.example',
        address: 'https://tickets.example/event/1',
        bounds_json: JSON.stringify(sharedBounds),
      } as WatchRow,
      'UTC',
      () => 'UTC',
    );
    const cardB = renderWatchCard(
      {
        id: 'watch-b',
        site: 'tickets.example',
        address: 'https://tickets.example/event/2',
        bounds_json: JSON.stringify(sharedBounds),
      } as WatchRow,
      'UTC',
      () => 'UTC',
    );
    expect(cardA).toContain('Page: "https://tickets.example/event/1"');
    expect(cardB).toContain('Page: "https://tickets.example/event/2"');
    expect(cardA).not.toBe(cardB);
  });

  it('never drops authorized windows when a watch exceeds the 2,000-character card limit', async () => {
    const { cardQuestionTooLong } = await import('../../channels/ask-question.js');
    const { watchCardTitle } = await import('./watch-wording.js');
    const hugeBounds = {
      site: 'reservations.example.test',
      partySize: 4,
      windows: Array.from({ length: 30 }, (_, idx) => ({
        start: `2026-10-${String(1 + (idx % 28)).padStart(2, '0')}T02:00:00.000Z`,
        end: `2026-10-${String(1 + (idx % 28)).padStart(2, '0')}T04:00:00.000Z`,
      })),
      financial: {
        freeOnly: false,
        currency: 'USD',
        maxTotalMinor: 25_000,
        maxDueNowMinor: 10_000,
      },
      until: '2026-10-30T18:00:00.000Z',
    };
    const card = renderWatchCard(
      { id: 'huge', site: 'reservations.example.test', bounds_json: JSON.stringify(hugeBounds) } as WatchRow,
      'America/Los_Angeles',
      () => 'Asia/Tokyo',
    );
    expect(card.match(/^Window:/gmu)).toHaveLength(30);
    expect(cardQuestionTooLong(watchCardTitle(false), `${card}\n\n${ERRAND_PAYMENT_ORIGIN_LINE}`)).toBeDefined();
  });
});

describe('wake_to_confirm and upfront-approved wake_to_book lifecycle', () => {
  it('arms wake_to_confirm immediately without an approval card and persists baseline, filters, and consent cookies', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const res = await watchPageAction.execute(makeContext('req-confirm'), {
      operation: 'create',
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_confirm',
      ignore_text: ['Flash sale'],
      subtractive_selectors: ['.promo-banner'],
    });
    expect(res).toMatchObject({
      status: 'armed',
      on_match: 'wake_to_confirm',
      schema_offer: readySetup.schemaOffer,
    });
    expect(sentQuestions).toHaveLength(0);

    const watch = await getBrowserWatch(String(res.watch_id));
    expect(watch?.status).toBe('armed');
    expect(watch?.playwright_version).toBe('1.64.0');
    expect(watchIgnoreText(watch!)).toEqual(['Flash sale']);
    expect(watchSubtractiveSelectors(watch!)).toEqual(['.promo-banner']);
    expect(watchConsentCookies(watch!)).toHaveLength(1);
    expect(parseWatchBaseline(watch!)).toEqual({
      playwrightVersion: '1.64.0',
      schemaOffer: readySetup.schemaOffer,
      regionText: null,
    });

    const listed = await watchPageAction.execute(makeContext('req-list'), { operation: 'list' });
    expect(listed.watches).toHaveLength(1);
  });

  it('requires upfront principal approval for $0 wake_to_book watches and discloses Link Balance policy for paid watches', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);

    // $0 wake_to_book STILL requires upfront principal approval!
    const freeRes = await createBrowserWatch(makeContext('req-free-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      venue: { id: 'larder', name: 'The Larder' },
      party_size: 2,
      windows: [{ start: '2026-10-16T19:00:00Z', end: '2026-10-16T21:00:00Z' }],
      financial: { currency: 'USD', max_total: '0' },
    });
    expect(freeRes).toMatchObject({ status: 'awaiting_principal', on_match: 'wake_to_book', free_only: true });
    expect(sentQuestions).toHaveLength(1);
    expect(sentQuestions[0]?.title).toContain('$0');
    expect(sentQuestions[0]?.question).toContain('cancellation policies');

    const freeWatch = (await getBrowserWatch(String(freeRes.watch_id)))!;
    expect(freeWatch.status).toBe('awaiting_principal');
    const approval = (await getPendingApproval(freeWatch.approval_id!))!;
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value: 'approve',
      userId: 'U_PRINCIPAL',
      channelType: 'slack',
      platformId: 'D_PRINCIPAL',
      threadId: null,
    });
    expect((await getBrowserWatch(freeWatch.id))?.status).toBe('armed');

    // Paid wake_to_book discloses Link Balance autonomous policy requirement on the approval card.
    const paidRes = await createBrowserWatch(makeContext('req-paid-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '45.00' },
    });
    expect(paidRes).toMatchObject({ status: 'awaiting_principal', on_match: 'wake_to_book', free_only: false });
    expect(sentQuestions[1]?.question).toContain('Link Balance autonomous approval policy');
    const paidWatch = (await getBrowserWatch(String(paidRes.watch_id)))!;
    expect(renderWatchCard(paidWatch, 'UTC', () => 'UTC')).toContain('Link Balance');

    // Rejection cancels watch and delivers a rejection notice naming the delegator.
    const paidApproval = (await getPendingApproval(paidWatch.approval_id!))!;
    await finalizeReject(paidApproval, 'slack:U_PRINCIPAL', { reason: 'Too expensive' });
    expect((await getBrowserWatch(paidWatch.id))?.status).toBe('cancelled');
    const inboxMessages =
      (await withExistingMailboxSession(session.agent_group_id, session.id, (mb) => mb.getInboundHistory(20))) ?? [];
    expect(inboxMessages.some((m) => m.content.includes('Too expensive'))).toBe(true);
  });

  it('enforces errand spend mandate, non-main delegator limits, and cancels wake_to_book watches when mandate narrows', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);

    // Over-cap wake_to_book refused deterministically.
    const overCap = await createBrowserWatch(makeContext('req-overcap'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '75.00' },
    });
    expect(overCap).toMatchObject({ status: 'refused', reason: 'terms_over_bounds' });

    // Create one wake_to_confirm and one wake_to_book watch.
    const confirmRes = await createBrowserWatch(makeContext('req-keep-confirm'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_confirm',
    });
    const bookRes = await createBrowserWatch(makeContext('req-cancel-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '40.00' },
    });
    const bookApproval = (await getPendingApproval((await getBrowserWatch(String(bookRes.watch_id)))!.approval_id!))!;
    await handleApprovalsResponse({
      questionId: bookApproval.approval_id,
      value: 'approve',
      userId: 'U_PRINCIPAL',
      channelType: 'slack',
      platformId: 'D_PRINCIPAL',
      threadId: null,
    });
    expect((await getBrowserWatch(String(bookRes.watch_id)))?.status).toBe('armed');

    // Narrow mandate to spend: none -> cancels wake_to_book watch, preserves wake_to_confirm watch.
    const amended = await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'watch-main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'none' },
        effects: ['navigate', 'fill'],
      },
    });
    expect(amended.ok).toBe(true);
    if (amended.ok) {
      expect(amended.cancelledWatchIds).toEqual([String(bookRes.watch_id)]);
    }
    expect((await getBrowserWatch(String(bookRes.watch_id)))?.status).toBe('cancelled');
    expect((await getBrowserWatch(String(confirmRes.watch_id)))?.status).toBe('armed');

    // Under spend: none, new wake_to_book is refused immediately.
    const underNone = await createBrowserWatch(makeContext('req-none-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '0' },
    });
    expect(underNone).toMatchObject({ status: 'refused', reason: 'spend_forbidden' });

    // Non-main delegator cannot create paid wake_to_book watch.
    await getDb().run("UPDATE gws_ea_browser_errands SET source_agent_group_id = 'watch-sub' WHERE id = ?", errandId);
    await getDb().run(
      `UPDATE gws_ea_browser_errands SET mandate_json = ? WHERE id = ?`,
      JSON.stringify({ spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'pay_via_pay_tool'] }),
      errandId,
    );
    const subPaid = await createBrowserWatch(makeContext('req-sub-paid'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '25.00' },
    });
    expect(subPaid).toMatchObject({ status: 'refused', reason: 'spend_forbidden' });
  });

  it('rearms triggered watches with updated filters and exponential anti-flap backoff', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const created = await createBrowserWatch(makeContext('req-rearm-create'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-25T18:00:00Z',
      on_match: 'wake_to_confirm',
    });
    const watchId = String(created.watch_id);
    await getDb().run("UPDATE gws_ea_browser_watches SET status = 'triggered' WHERE id = ?", watchId);

    vi.spyOn(watchRuntime, 'refreshWatchBaseline').mockResolvedValue({
      ...readySetup,
      schemaOffer: { availability: 'SoldOut', price: '45.00', currency: 'USD', url: 'https://tickets.example/event/1' },
    });

    const firstRearm = await rearmBrowserWatch(makeContext('req-rearm-1'), {
      watch_id: watchId,
      ignore_text: ['Flash promo'],
      subtractive_selectors: ['.ticker'],
    });
    expect(firstRearm).toMatchObject({ status: 'armed', watch_id: watchId, rearm_count: 1 });
    const afterFirst = (await getBrowserWatch(watchId))!;
    expect(afterFirst.status).toBe('armed');
    expect(afterFirst.rearm_count).toBe(1);
    expect(watchIgnoreText(afterFirst)).toEqual(['Flash promo']);
    expect(watchSubtractiveSelectors(afterFirst)).toEqual(['.ticker']);
    const firstDelay = Date.parse(afterFirst.next_check_at) - Date.now();

    const secondRearm = await rearmBrowserWatch(makeContext('req-rearm-2'), { watch_id: watchId });
    expect(secondRearm).toMatchObject({ status: 'armed', watch_id: watchId, rearm_count: 2 });
    const afterSecond = (await getBrowserWatch(watchId))!;
    const secondDelay = Date.parse(afterSecond.next_check_at) - Date.now();
    // Exponential anti-flap backoff increases delay on repeated rearms.
    expect(secondDelay).toBeGreaterThan(firstDelay);
  });

  it('cancels a pending watch and withdraws its approval card', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const created = await createBrowserWatch(makeContext('req-cancel-create'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '0' },
    });
    const watchId = String(created.watch_id);
    const cancelled = await watchPageAction.execute(makeContext('req-cancel-do'), {
      operation: 'cancel',
      watch_id: watchId,
    });
    expect(cancelled).toEqual({ status: 'cancelled', watch_id: watchId });
    expect((await getBrowserWatch(watchId))?.status).toBe('cancelled');
  });

  it('refuses changing the replay address when rearming a wake_to_book watch, while allowing recapture on the approved page', async () => {
    const setupSpy = vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const created = await createBrowserWatch(makeContext('req-pin-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-25T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '45.00' },
    });
    const watchId = String(created.watch_id);
    const approval = (await getPendingApproval((await getBrowserWatch(watchId))!.approval_id!))!;
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value: 'approve',
      userId: 'U_PRINCIPAL',
      channelType: 'slack',
      platformId: 'D_PRINCIPAL',
      threadId: null,
    });

    // Attempting to rearm with a region captured on /event/2 is refused and preserves /event/1.
    setupSpy.mockResolvedValueOnce({
      ...readySetup,
      address: 'https://tickets.example/event/2',
      region: {
        locator: {
          frameUrl: 'https://tickets.example/event/2',
          role: 'region',
          name: 'Slots',
          nth: 0,
          landmarks: [],
        },
        text: 'Sold out',
      },
    });
    const rejected = await rearmBrowserWatch(makeContext('req-rearm-other-page'), {
      watch_id: watchId,
      region: { ref: 'e5', generation: 2 },
    });
    expect(rejected).toMatchObject({ status: 'refused', reason: 'address_changed', watch_id: watchId });
    expect((await getBrowserWatch(watchId))?.address).toBe('https://tickets.example/event/1');

    // Recapturing a region on the approved /event/1 page succeeds.
    setupSpy.mockResolvedValueOnce({
      ...readySetup,
      address: 'https://tickets.example/event/1',
      region: {
        locator: {
          frameUrl: 'https://tickets.example/event/1',
          role: 'region',
          name: 'Slots',
          nth: 0,
          landmarks: [],
        },
        text: 'Sold out',
      },
    });
    const recaptured = await rearmBrowserWatch(makeContext('req-rearm-same-page'), {
      watch_id: watchId,
      region: { ref: 'e6', generation: 3 },
      ignore_text: ['Flash sale'],
    });
    expect(recaptured).toMatchObject({ status: 'armed', watch_id: watchId, rearm_count: 1 });
    expect((await getBrowserWatch(watchId))?.address).toBe('https://tickets.example/event/1');
  });

  it('forwards pinnedAddress on wake_to_book baseline refresh without overwriting stored region on redirect, while wake_to_confirm allows redirect', async () => {
    const initialSetup: watchRuntime.GenericWatchSetupResult = {
      ...readySetup,
      region: {
        locator: {
          frameUrl: 'https://tickets.example/event/1',
          mainFrame: true,
          role: 'region',
          name: 'Slots',
          nth: 0,
          landmarks: [],
        },
        text: 'Sold out',
      },
    };
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(initialSetup);

    // 1. wake_to_book watch: rearm without a new region passes pinnedAddress and refuses address_changed without mutating stored locator.
    const bookCreated = await createBrowserWatch(makeContext('req-pin-refresh-book'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-25T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '45.00' },
    });
    const bookWatchId = String(bookCreated.watch_id);
    const approval = (await getPendingApproval((await getBrowserWatch(bookWatchId))!.approval_id!))!;
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value: 'approve',
      userId: 'U_PRINCIPAL',
      channelType: 'slack',
      platformId: 'D_PRINCIPAL',
      threadId: null,
    });
    const beforeRegionJson = (await getBrowserWatch(bookWatchId))?.region_json;

    const refreshSpy = vi
      .spyOn(watchRuntime, 'refreshWatchBaseline')
      .mockResolvedValueOnce({ status: 'refused', reason: 'address_changed', message: 'Address changed' });
    const refusedBookRearm = await rearmBrowserWatch(makeContext('req-rearm-book-redirect'), {
      watch_id: bookWatchId,
      ignore_text: ['Promo'],
    });
    expect(refusedBookRearm).toMatchObject({
      status: 'refused',
      reason: 'address_changed',
      watch_id: bookWatchId,
    });
    expect(refreshSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        address: 'https://tickets.example/event/1',
        pinnedAddress: 'https://tickets.example/event/1',
      }),
    );
    expect((await getBrowserWatch(bookWatchId))?.region_json).toBe(beforeRegionJson);

    // 2. wake_to_confirm watch: rearm without a new region omits pinnedAddress and preserves redirect locator updates.
    const confirmCreated = await createBrowserWatch(makeContext('req-pin-refresh-confirm'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-25T18:00:00Z',
      on_match: 'wake_to_confirm',
    });
    const confirmWatchId = String(confirmCreated.watch_id);
    refreshSpy.mockResolvedValueOnce({
      ...initialSetup,
      region: {
        locator: {
          frameUrl: 'https://tickets.example/event/2',
          mainFrame: true,
          role: 'region',
          name: 'Slots',
          nth: 0,
          landmarks: [],
        },
        text: 'Still sold out',
      },
    });
    const confirmRearmed = await rearmBrowserWatch(makeContext('req-rearm-confirm-redirect'), {
      watch_id: confirmWatchId,
      ignore_text: ['Promo'],
    });
    expect(confirmRearmed).toMatchObject({ status: 'armed', watch_id: confirmWatchId });
    const confirmCallInput = refreshSpy.mock.calls[1]?.[1];
    expect(confirmCallInput?.pinnedAddress).toBeUndefined();
    expect(JSON.parse((await getBrowserWatch(confirmWatchId))!.region_json!)).toMatchObject({
      frameUrl: 'https://tickets.example/event/2',
    });
  });

  it('does not overwrite a principal approval or pause that commits during rearm baseline refresh', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);

    // Case 1: rearm starts while awaiting_principal, principal approves mid-refresh -> stays armed.
    const created = await createBrowserWatch(makeContext('req-race-approve'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-25T18:00:00Z',
      on_match: 'wake_to_book',
      financial: { currency: 'USD', max_total: '45.00' },
    });
    const watchId = String(created.watch_id);
    const approval = (await getPendingApproval((await getBrowserWatch(watchId))!.approval_id!))!;

    const refreshSpy = vi.spyOn(watchRuntime, 'refreshWatchBaseline').mockImplementationOnce(async () => {
      await handleApprovalsResponse({
        questionId: approval.approval_id,
        value: 'approve',
        userId: 'U_PRINCIPAL',
        channelType: 'slack',
        platformId: 'D_PRINCIPAL',
        threadId: null,
      });
      return readySetup;
    });

    const approveRace = await rearmBrowserWatch(makeContext('req-rearm-during-approve'), {
      watch_id: watchId,
      ignore_text: ['Promo'],
    });
    expect(approveRace).toEqual({ status: 'armed', watch_id: watchId });
    expect((await getBrowserWatch(watchId))?.status).toBe('armed');

    // Case 2: rearm starts while armed, principal pauses mid-refresh -> stays blocked.
    refreshSpy.mockImplementationOnce(async () => {
      const paused = await applyPrincipalWatchAction({ errandId, watchId, op: 'pause' });
      expect(paused).toEqual({ ok: true, watchId, status: 'blocked' });
      return readySetup;
    });

    const pauseRace = await rearmBrowserWatch(makeContext('req-rearm-during-pause'), {
      watch_id: watchId,
      ignore_text: ['Ticker'],
    });
    expect(pauseRace).toEqual({ status: 'blocked', watch_id: watchId });
    expect((await getBrowserWatch(watchId))?.status).toBe('blocked');
  });
});

describe('watch-bound pay enforcement', () => {
  it('enforces watch site pinning, bounds ceiling, and fail-closed calendar check before booking commit', async () => {
    vi.spyOn(watchRuntime, 'prepareGenericWatchSetup').mockResolvedValue(readySetup);
    const created = await createBrowserWatch(makeContext('req-pay-watch'), {
      site: 'https://tickets.example/event/1',
      until: '2026-10-16T18:00:00Z',
      on_match: 'wake_to_book',
      windows: [{ start: '2026-10-16T19:00:00Z', end: '2026-10-16T21:00:00Z' }],
      financial: { currency: 'USD', max_total: '45.00' },
    });
    const watchId = String(created.watch_id);
    const watch = (await getBrowserWatch(watchId))!;
    const approval = (await getPendingApproval(watch.approval_id!))!;
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value: 'approve',
      userId: 'U_PRINCIPAL',
      channelType: 'slack',
      platformId: 'D_PRINCIPAL',
      threadId: null,
    });
    expect(boundsOf((await getBrowserWatch(watchId))!).site).toBe('tickets.example');

    // Mock a live page at a different site -> watch_site_mismatch!
    const fakeFrame = { url: () => 'https://other-merchant.example/checkout', isDetached: () => false };
    const fakeElement = {
      ownerFrame: async () => fakeFrame,
      dispose: async () => undefined,
      evaluate: async () => ({
        connected: true,
        tag: 'button',
        role: 'button',
        accessibleName: 'Book',
        href: '',
        formAction: '',
        textContent: 'Book',
      }),
      boundingBox: async () => ({ x: 10, y: 10, width: 100, height: 40 }),
    };
    const fakePage = (url: string) =>
      ({
        url: () => url,
        isClosed: () => false,
        frames: () => [fakeFrame],
        mainFrame: () => fakeFrame,
        context: () => ({
          newCDPSession: async () => ({ send: async () => ({}), on() {}, off() {}, detach: async () => undefined }),
        }),
        getByRef: () => ({ elementHandle: async () => fakeElement }),
        on() {},
        off() {},
      }) as unknown as Page;

    const observeMod = await import('./observe.js');
    const navMod = await import('./navigation-guard.js');
    vi.spyOn(navMod, 'withErrandNavigationGuard').mockImplementation(async (_opts, _page, fn) => fn());
    const destMod = await import('./payment-destinations.js');
    vi.spyOn(destMod, 'hasUnallowlistedCardFrame').mockResolvedValue(false);
    vi.spyOn(observeMod, 'pinBrowserRefs').mockResolvedValue(
      new Map([['e1', { ref: 'e1', generation: 1, element: fakeElement, frame: fakeFrame }]]) as unknown as Awaited<
        ReturnType<typeof observeMod.pinBrowserRefs>
      >,
    );

    const makePayContext = (url: string): BrowserExecutionContext => ({
      ...makeContext(`pay-${url}`),
      page: async () => fakePage(url),
    });

    // 1. Off-site checkout refused by watch site pinning.
    const offSite = await purchaseAction.execute(
      makePayContext('https://other-merchant.example/checkout'),
      purchaseAction.validate({
        operation: 'commit',
        target: { ref: 'e1', generation: 1 },
        watch_id: watchId,
        summary: {
          merchant: 'Other',
          total: '40.00',
          currency: 'USD',
          items: ['Ticket'],
          payment_method: 'Visa ending in 4242',
        },
      }),
    );
    expect(offSite).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_site_mismatch' });

    // 2. Over-bounds total escalates to principal instead of committing.
    fakeFrame.url = () => 'https://tickets.example/checkout';
    const overBounds = await purchaseAction.execute(
      makePayContext('https://tickets.example/checkout'),
      purchaseAction.validate({
        operation: 'commit',
        target: { ref: 'e1', generation: 1 },
        watch_id: watchId,
        summary: {
          merchant: 'Tickets',
          total: '49.00',
          currency: 'USD',
          items: ['Ticket'],
          payment_method: 'Visa ending in 4242',
        },
      }),
    );
    expect(overBounds).toMatchObject({ status: 'stopped', reason: 'needs_principal', cause: 'terms_over_bounds' });

    // 3. Calendar conflict fails closed before booking commit.
    vi.spyOn(calendarFacts, 'findPrincipalCalendarConflicts').mockResolvedValueOnce({
      conflicts: [
        {
          calendars: ['primary'],
          event_id: 'ev-1',
          ical_uid: 'uid-1',
          title: 'Flight',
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
    });
    const calConflict = await purchaseAction.execute(
      makePayContext('https://tickets.example/checkout'),
      purchaseAction.validate({
        operation: 'commit',
        target: { ref: 'e1', generation: 1 },
        watch_id: watchId,
        summary: {
          merchant: 'Tickets',
          total: '40.00',
          currency: 'USD',
          items: ['Ticket'],
          payment_method: 'Visa ending in 4242',
        },
      }),
    );
    expect(calConflict).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'calendar_conflict' });

    // 4. Calendar error fails closed as calendar_unavailable.
    vi.spyOn(calendarFacts, 'findPrincipalCalendarConflicts').mockRejectedValueOnce(new Error('Google API 503'));
    const calError = await purchaseAction.execute(
      makePayContext('https://tickets.example/checkout'),
      purchaseAction.validate({
        operation: 'commit',
        target: { ref: 'e1', generation: 1 },
        watch_id: watchId,
        summary: {
          merchant: 'Tickets',
          total: '40.00',
          currency: 'USD',
          items: ['Ticket'],
          payment_method: 'Visa ending in 4242',
        },
      }),
    );
    expect(calError).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'calendar_unavailable' });
  });
});
