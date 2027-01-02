import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { chromium, type Browser, type Frame, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from '../../db/index.js';
import '../gws-ea-privacy/index.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import type { BrowserExecutionContext } from './actions.js';
import * as availabilityModule from './availability.js';
import { BrowserStore } from './db.js';
import './index.js';
import * as loginStores from './login-store.js';
import * as managementPolicy from './management-url-policy.js';
import * as navigationGuard from './navigation-guard.js';
import * as observeModule from './observe.js';
import { observePage, pinBrowserRefs, type PinnedBrowserRef } from './observe.js';
import { browserPaths } from './paths.js';
import type { BrowserQueue } from './queue.js';
import * as signedOutModule from './signed-out.js';
import { testLoginStore } from './testing/login-store.js';
import {
  captureWatchRegionLocator,
  extractNonAuthConsentCookies,
  extractStructuredAvailability,
  normalizeWatchRegion,
  prepareGenericWatchSetup,
  readWatchRegionText,
  refreshWatchBaseline,
  runBrowserWatchCheck,
  watchCheckFailure,
} from './watch-runtime.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

/** A page the host observed: sixty listings, more than one snapshot holds, then `ending` as its last line. */
async function observedListings(ending: string): Promise<{ page: Page; snapshot: string }> {
  const tree = [
    ...Array.from({ length: 60 }, (_value, index) => ({
      role: 'region',
      name: `Listing ${index + 1}`,
      ref: `e${10 + index}`,
      text: 'Garden flat near the river with morning light. '.repeat(8),
    })),
    { role: 'paragraph', ref: 'e99', text: ending },
  ];
  const page = {
    url: () => 'https://larder.example/tables',
    on() {},
    frames: () => [],
    locator: () => ({ ariaSnapshotJSON: async () => tree }),
  } as unknown as Page;
  return { page, snapshot: (await observePage(page)).snapshot };
}

it('carries a check’s stop reasons into site backoff instead of treating challenges as ordinary drift', async () => {
  const { page } = await observedListings('Book a table');
  expect(watchCheckFailure({ reason: 'challenge' }, page)).toEqual({ status: 'blocked' });
  expect(watchCheckFailure({ reason: 'sign_in_wall' }, page)).toEqual({ status: 'blocked' });
  expect(watchCheckFailure({ reason: 'off_site_redirect' }, page)).toEqual({
    status: 'blocked',
    reason: 'off_site_redirect',
  });
  expect(watchCheckFailure({ reason: 'site_busy' }, page)).toEqual({ status: 'site_busy' });
  expect(watchCheckFailure({ reason: 'navigation_failed' }, page)).toEqual({ status: 'failed' });
});

it('finds a challenge in the whole page read when the agent’s cut of it leaves the challenge out', async () => {
  const { page, snapshot } = await observedListings('Please verify you are human to continue browsing.');
  expect(snapshot).not.toContain('verify you are human');
  expect(watchCheckFailure({ reason: 'timeout' }, page)).toEqual({ status: 'blocked' });
});

it('compares a region without its countdowns, viewers, clocks, relative times, tallies, link addresses, and ignoreText', () => {
  const view = (served: number, slots: string): string =>
    [
      '- region "Available tables":',
      `  - paragraph: Offer ends in 0${served}:4${served}`,
      `  - paragraph: ${10 + served} people viewing`,
      `  - paragraph: Updated 7:1${served} PM · ${served + 2} others are looking at this`,
      `  - paragraph: Last checked ${served} minutes ago`,
      `  - text: Booked ${served + 20} times today · 19:4${served}:0${served}`,
      `  - paragraph: Releases in ${served}h 1${served}m`,
      `  - paragraph: Flash banner promo #${served}`,
      '  - list:',
      ...slots
        .split(',')
        .flatMap((slot) => [
          '    - listitem:',
          `      - link "${slot}":`,
          `        - /url: /book?slot=${slot}&session=${served}`,
        ]),
    ].join('\n');
  const first = normalizeWatchRegion(view(1, '7:30 PM,19:45'), ['Flash banner promo #1']);
  expect(first).toBe(
    [
      '- region "Available tables":',
      '  - paragraph: Offer',
      '  - list:',
      '    - listitem:',
      '      - link "7:30 PM":',
      '    - listitem:',
      '      - link "19:45":',
    ].join('\n'),
  );
  expect(normalizeWatchRegion(view(2, '7:30 PM,19:45'), ['Flash banner promo #2'])).toBe(first);
  expect(normalizeWatchRegion(view(3, '7:30 PM,20:00'), ['Flash banner promo #3'])).not.toBe(first);
});

it('keeps what surrounds volatile text and a slot that a booking word sits beside', () => {
  expect(normalizeWatchRegion('- paragraph: 7:30 PM · 8:00 PM · 12 people viewing · 9:00 PM')).toBe(
    '- paragraph: 7:30 PM · 8:00 PM · 9:00 PM',
  );
  expect(normalizeWatchRegion('- paragraph: 3 people viewing · Bar seats only')).toBe('- paragraph: Bar seats only');
  expect(normalizeWatchRegion('- button "Book now 7:30 PM"')).toBe('- button "Book now 7:30 PM"');
  expect(normalizeWatchRegion('- button "7:00 PM" [disabled]')).not.toBe(normalizeWatchRegion('- button "7:00 PM"'));
  expect(normalizeWatchRegion('- paragraph: Only 2 tables left')).toBe('- paragraph: Only 2 tables left');
});

describe.skipIf(!chromePath)('generic watch DOM extraction, subtractive selectors, and consent-cookie jar', () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl: string;
  let available = false;
  let countdown = 59;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/schema') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head>
          <script type="application/ld+json">${JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'Event',
            name: 'Lagos Jazz Night',
            offers: {
              '@type': 'Offer',
              availability: available ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut',
              price: '50860',
              priceCurrency: 'NGN',
              url: 'https://tickets.example/lagos-jazz',
            },
          })}</script>
        </head><body><main><section aria-label="Ticket tiers"><p>${available ? 'General Admission Available' : 'Sold Out'}</p></section></main></body></html>`);
        return;
      }
      if (url.pathname === '/og') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head>
          <meta property="product:availability" content="in stock" />
          <meta property="product:price:amount" content="120.00" />
          <meta property="product:price:currency" content="USD" />
        </head><body><main><h1>Item</h1></main></body></html>`);
        return;
      }
      if (url.pathname === '/multi-schema') {
        const order = url.searchParams.get('order') ?? 'normal';
        const swapped = url.searchParams.get('swapped') === '1';
        const friday = {
          '@type': 'Offer',
          name: 'Friday Show',
          availability: swapped ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock',
          price: '50.00',
          priceCurrency: 'USD',
          url: 'https://tickets.example/fri',
        };
        const saturday = {
          '@type': 'Offer',
          name: 'Saturday Show',
          availability: swapped ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut',
          price: '75.00',
          priceCurrency: 'USD',
          url: 'https://tickets.example/sat',
        };
        const offerList = order === 'reversed' ? [saturday, friday] : [friday, saturday];
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head>
          <script type="application/ld+json">${JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'Event',
            name: 'Weekend Jazz',
            offers: offerList,
          })}</script>
        </head><body><main><h1>Weekend Jazz</h1></main></body></html>`);
        return;
      }
      if (url.pathname === '/hidden-regions') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <main>
            <section aria-label="Dinner slots" hidden><p>Hidden slots</p></section>
            <section aria-label="Dinner slots"><p>First visible slots</p></section>
            <section aria-label="Dinner slots"><p>Second visible slots</p></section>
          </main>
        </body></html>`);
        return;
      }
      if (url.pathname === '/region') {
        const hasConsent = (req.headers.cookie ?? '').includes('gdpr_consent=accepted');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          ${
            hasConsent
              ? ''
              : '<div role="dialog" aria-label="Cookie settings"><button id="accept" onclick="document.cookie=\'gdpr_consent=accepted; path=/\'; this.closest(\'[role=dialog]\').remove(); document.getElementById(\'main\').removeAttribute(\'aria-hidden\')">Accept</button></div>'
          }
          <main id="main" ${hasConsent ? '' : 'aria-hidden="true"'}>
            <section aria-label="Dinner slots">
              <div class="promo-ticker">Live ticker #${countdown}</div>
              <ul>
                <li>${available ? '<button>7:30 PM</button>' : '<span>No tables available</span>'}</li>
              </ul>
            </section>
          </main>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ executablePath: chromePath, headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  it('extracts Schema.org JSON-LD offers and OpenGraph availability cleanly', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      available = false;
      await page.goto(`${baseUrl}/schema`);
      expect(await extractStructuredAvailability(page)).toEqual({
        availability: 'SoldOut',
        price: '50860',
        currency: 'NGN',
        url: 'https://tickets.example/lagos-jazz',
      });

      available = true;
      await page.reload();
      expect(await extractStructuredAvailability(page)).toEqual({
        availability: 'InStock',
        price: '50860',
        currency: 'NGN',
        url: 'https://tickets.example/lagos-jazz',
      });

      await page.goto(`${baseUrl}/og`);
      expect(await extractStructuredAvailability(page)).toEqual({
        availability: 'in stock',
        price: '120.00',
        currency: 'USD',
        url: null,
      });
    } finally {
      await context.close();
    }
  });

  it('captures a structural ARIA region locator, applies reversible subtractiveSelectors, and persists non-auth consent cookies across ephemeral reload', async () => {
    available = false;
    countdown = 11;
    const setupCtx = await browser.newContext();
    let capturedLocator;
    let baselineText: string | undefined;
    try {
      const page = await setupCtx.newPage();
      await page.goto(`${baseUrl}/region`);
      // Dismiss first-visit GDPR dialog so main loses aria-hidden and consent cookie is set.
      await page.click('#accept');

      const observed = await observePage(page);
      const sectionMatch = /region "Dinner slots" \[ref=(e\d+)\]/u.exec(observed.snapshot);
      expect(sectionMatch).not.toBeNull();
      const ref = { ref: sectionMatch![1], generation: observed.generation };
      const pinned = await pinBrowserRefs(page, [ref]);
      capturedLocator = await captureWatchRegionLocator(page, pinned.get(ref.ref)!);
      expect(capturedLocator).toMatchObject({ role: 'region', name: 'Dinner slots' });

      baselineText = await readWatchRegionText(page, capturedLocator!, {
        subtractiveSelectors: ['.promo-ticker'],
      });
      expect(baselineText).toContain('No tables available');
      expect(baselineText).not.toContain('Live ticker');
      // Verify aria-hidden was restored cleanly after read.
      const ariaHiddenAfter = await page.locator('.promo-ticker').getAttribute('aria-hidden');
      expect(ariaHiddenAfter).toBeNull();
    } finally {
      await setupCtx.close();
    }

    // Ephemeral guest poll with consent cookie replayed suppresses returning GDPR modal & ignores volatile promo ticker.
    countdown = 99;
    const guestCtx = await browser.newContext();
    try {
      await guestCtx.addCookies([
        {
          name: 'gdpr_consent',
          value: 'accepted',
          domain: '127.0.0.1',
          path: '/',
          httpOnly: false,
          secure: false,
          sameSite: 'Lax',
        },
      ]);
      const guestPage = await guestCtx.newPage();
      await guestPage.goto(`${baseUrl}/region`);
      expect(await guestPage.locator('[role="dialog"]').count()).toBe(0);
      const unchanged = await readWatchRegionText(guestPage, capturedLocator!, {
        subtractiveSelectors: ['.promo-ticker'],
      });
      expect(unchanged).toBe(baselineText);

      available = true;
      await guestPage.reload();
      const flipped = await readWatchRegionText(guestPage, capturedLocator!, {
        subtractiveSelectors: ['.promo-ticker'],
      });
      expect(flipped).not.toBe(baselineText);
      expect(flipped).toContain('7:30 PM');
    } finally {
      await guestCtx.close();
    }
  });

  it('extractNonAuthConsentCookies strictly filters out HttpOnly, auth/session, and cross-site cookies', async () => {
    const fakePage = {
      url: () => 'https://tickets.example/event/1',
      context: () => ({
        cookies: async () => [
          {
            name: 'gdpr_consent_v2',
            value: 'accepted',
            domain: '.tickets.example',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'consent_session_id',
            value: 'secret',
            domain: '.tickets.example',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'cookie_banner_dismissed',
            value: '1',
            domain: '.tickets.example',
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'auth_token',
            value: 'jwt',
            domain: '.tickets.example',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'cookie_consent',
            value: 'yes',
            domain: '.other-site.example',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
        ],
      }),
    } as unknown as Page;

    const cookies = await extractNonAuthConsentCookies(fakePage, 'tickets.example');
    expect(cookies).toHaveLength(1);
    expect(cookies[0]?.name).toBe('gdpr_consent_v2');
  });

  it('keeps multi-offer availability bound per offer while remaining insensitive to offer order', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/multi-schema?order=normal&swapped=0`);
      const baseline = await extractStructuredAvailability(page);
      expect(baseline).not.toBeNull();

      await page.goto(`${baseUrl}/multi-schema?order=reversed&swapped=0`);
      const reordered = await extractStructuredAvailability(page);
      expect(reordered).toEqual(baseline);

      await page.goto(`${baseUrl}/multi-schema?order=normal&swapped=1`);
      const swapped = await extractStructuredAvailability(page);
      expect(swapped).not.toEqual(baseline);
    } finally {
      await context.close();
    }
  });

  it('pins the first visible region when a hidden region with the same name precedes two visible ones', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/hidden-regions`);
      const observed = await observePage(page);
      const matches = [...observed.snapshot.matchAll(/region "Dinner slots" \[ref=(e\d+)\]/gu)];
      expect(matches).toHaveLength(2);
      const firstVisibleRef = { ref: matches[0]![1], generation: observed.generation };
      const pinned = await pinBrowserRefs(page, [firstVisibleRef]);
      const captured = await captureWatchRegionLocator(page, pinned.get(firstVisibleRef.ref)!);
      expect(captured).toBeDefined();
      expect(captured?.nth).toBe(0);

      const text = await readWatchRegionText(page, captured!);
      expect(text).toContain('First visible slots');
      expect(text).not.toContain('Second visible slots');
    } finally {
      await context.close();
    }
  });
});

describe('watch runtime unit verification for region capture, frame URLs, replay match, and URL privacy', () => {
  const vaultRoot = `${tmpdir()}/watch-runtime-unit-${process.pid}`;

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb().catch(() => undefined);
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  it('keeps multi-offer availability associated with each offer and ignores source reordering', async () => {
    const makePage = (offers: readonly Record<string, string | null>[]): Page =>
      ({
        url: () => 'https://tickets.example/weekend',
        frames: () => [],
        evaluate: async () => ({ kind: 'ld', offers }),
      }) as unknown as Page;

    const fridayInStock = {
      availability: 'InStock',
      price: '50.00',
      currency: 'USD',
      url: 'https://tickets.example/fri',
      parentUrl: null,
      id: null,
      name: 'Friday',
      starts: null,
      ends: null,
      category: null,
    };
    const saturdaySoldOut = {
      availability: 'SoldOut',
      price: '50.00',
      currency: 'USD',
      url: 'https://tickets.example/sat',
      parentUrl: null,
      id: null,
      name: 'Saturday',
      starts: null,
      ends: null,
      category: null,
    };

    const first = await extractStructuredAvailability(makePage([fridayInStock, saturdaySoldOut]));
    const reordered = await extractStructuredAvailability(makePage([saturdaySoldOut, fridayInStock]));
    expect(reordered).toEqual(first);

    const swapped = await extractStructuredAvailability(
      makePage([
        { ...fridayInStock, availability: 'SoldOut' },
        { ...saturdaySoldOut, availability: 'InStock' },
      ]),
    );
    expect(swapped).not.toEqual(first);
  });

  it('rejects captureWatchRegionLocator when locateWatchRegion resolves to a different element handle', async () => {
    const pinnedHandle = {
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({ role: 'region', name: 'Dinner slots', landmarks: [] })
        .mockResolvedValueOnce(false),
      dispose: vi.fn(async () => undefined),
    };
    const wrongHandle = { dispose: vi.fn(async () => undefined) };
    const fakeLocator = {
      evaluateAll: vi.fn(async () => 0),
      nth: () => fakeLocator,
      count: async () => 1,
      elementHandle: async () => wrongHandle,
    } as unknown as Locator;
    const fakeFrame = {
      url: () => 'https://tickets.example/event',
      isDetached: () => false,
      getByRole: () => fakeLocator,
    } as unknown as Frame;
    const fakePage = {
      url: () => 'https://tickets.example/event',
      frames: () => [fakeFrame],
      mainFrame: () => fakeFrame,
    } as unknown as Page;

    const captured = await captureWatchRegionLocator(fakePage, {
      ref: 'e1',
      generation: 1,
      frame: fakeFrame,
      element: pinnedHandle as unknown as PinnedBrowserRef['element'],
    });
    expect(captured).toBeUndefined();
    expect(wrongHandle.dispose).toHaveBeenCalledTimes(1);
  });

  function makeFakeFrame(url: string, text: string | null, elementId = 'el-1'): Frame {
    const handle = {
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        if (arg !== undefined) return arg === handle;
        return { role: 'region', name: 'Dinner slots', landmarks: [] };
      }),
      dispose: vi.fn(async () => undefined),
      id: elementId,
    };
    const makeLocator = (): Locator =>
      ({
        evaluateAll: async () => (text !== null ? 0 : -1),
        nth: () => makeLocator(),
        count: async () => (text !== null ? 1 : 0),
        elementHandle: async () => (text !== null ? handle : null),
        ariaSnapshot: async () => {
          if (text === null) throw new Error('missing');
          return `- region "Dinner slots":\n  - text: ${text}`;
        },
        innerText: async () => text ?? '',
      }) as unknown as Locator;
    return {
      url: () => url,
      isDetached: () => false,
      getByRole: () => makeLocator(),
    } as unknown as Frame;
  }

  function makeFakePage(mainUrl: string, frames: readonly Frame[]): Page {
    const mainFrame = frames[0];
    return {
      url: () => mainUrl,
      isClosed: () => false,
      frames: () => [...frames],
      mainFrame: () => mainFrame,
      goto: async () => null,
      evaluate: async () => null,
      locator: () => ({ innerText: async () => 'Normal page' }),
      context: () => ({ cookies: async () => [], addCookies: async () => undefined }),
      on() {},
    } as unknown as Page;
  }

  function makeSetupContext(livePage: Page, onConnection = vi.fn(async () => ({}) as never)): BrowserExecutionContext {
    const store = new BrowserStore();
    return {
      kind: 'request',
      job: {
        id: 'errand-runtime-1',
        thread_id: 'thread-runtime-1',
        source_agent_group_id: 'main',
        browser_session_id: 'sess-1',
        cancelled: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      session: { id: 'sess-1', agent_group_id: 'browser' } as BrowserExecutionContext['session'],
      request: { id: 'req-runtime-1' },
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      store,
      runtime: {
        pageForJob: async () => livePage,
        connection: onConnection,
        discardPage: async () => undefined,
        closeJob: async () => undefined,
        withActivity: <T>(op: () => Promise<T>) => op(),
        onDisconnected: () => () => undefined,
      },
      page: async () => livePage,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      remaining: () => 60_000,
      markCommitStarted: async () => undefined,
    };
  }

  it('preserves iframe frameUrl during setup and updates main-frame URL on redirect', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(managementPolicy, 'blocksManagedLogins').mockResolvedValue(false);
    vi.spyOn(navigationGuard, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async <T>(_policy: unknown, op: () => Promise<T>): Promise<T> => op(),
    } as unknown as Awaited<ReturnType<typeof navigationGuard.ensureLeanNavigationGuard>>);

    // Case 1: region lives in /widget iframe on /event page -> persisted frameUrl must be /widget, not /event.
    const liveMain = makeFakeFrame('https://tickets.example/event', null, 'main');
    const liveWidget = makeFakeFrame('https://tickets.example/widget', '7:30 PM', 'widget');
    const livePage = makeFakePage('https://tickets.example/event', [liveMain, liveWidget]);
    const liveHandle = await liveWidget.getByRole('region', { name: 'Dinner slots', exact: true }).elementHandle();
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e1', { ref: 'e1', generation: 1, frame: liveWidget, element: liveHandle! }]]),
    );

    const signedOutMain = makeFakeFrame('https://tickets.example/event', null, 'so-main');
    const signedOutWidget = makeFakeFrame('https://tickets.example/widget', '7:30 PM', 'so-widget');
    const signedOutPage = makeFakePage('https://tickets.example/event', [signedOutMain, signedOutWidget]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementationOnce(async (_conn, op) =>
      op(signedOutPage),
    );

    const iframeResult = await prepareGenericWatchSetup(makeSetupContext(livePage), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/event',
      region: { ref: 'e1', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(iframeResult.status).toBe('ready');
    if (iframeResult.status === 'ready') {
      expect(iframeResult.region?.locator.frameUrl).toBe('https://tickets.example/widget');
      expect(iframeResult.region?.locator.mainFrame).toBe(false);
    }

    // Case 2: region lives in main frame and signed-out replay redirects -> persisted frameUrl is landed main URL.
    const redirectLiveMain = makeFakeFrame('https://tickets.example/old-event', '7:30 PM', 'live-main');
    const redirectLivePage = makeFakePage('https://tickets.example/old-event', [redirectLiveMain]);
    const redirectHandle = await redirectLiveMain
      .getByRole('region', { name: 'Dinner slots', exact: true })
      .elementHandle();
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e2', { ref: 'e2', generation: 1, frame: redirectLiveMain, element: redirectHandle! }]]),
    );

    const landedMain = makeFakeFrame('https://tickets.example/new-event', '7:30 PM', 'landed-main');
    const landedPage = makeFakePage('https://tickets.example/new-event', [landedMain]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementationOnce(async (_conn, op) => op(landedPage));

    const redirectResult = await prepareGenericWatchSetup(makeSetupContext(redirectLivePage), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/old-event',
      region: { ref: 'e2', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(redirectResult.status).toBe('ready');
    if (redirectResult.status === 'ready') {
      expect(redirectResult.region?.locator.frameUrl).toBe('https://tickets.example/new-event');
      expect(redirectResult.region?.locator.mainFrame).toBe(true);
    }
  });

  it('keeps AggregateOffer price when nested offers are unresolved @id references, resolves @graph @id refs, and inherits currency for concrete child offers', async () => {
    const evalJsonLd = async (docs: readonly unknown[]) => {
      const fakeDocument = {
        querySelectorAll: (selector: string) =>
          selector === 'script[type="application/ld+json"]'
            ? docs.map((doc) => ({ textContent: JSON.stringify(doc) }))
            : [],
        querySelector: () => null,
      };
      const fakePage = {
        url: () => 'https://shop.example/item',
        frames: () => [],
        evaluate: async (expr: string) => new Function('document', `return ${expr};`)(fakeDocument),
      } as unknown as Page;
      return extractStructuredAvailability(fakePage);
    };

    // Unresolved @id-only child must not inherit availability and suppress parent AggregateOffer lowPrice.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Widget',
          offers: {
            '@type': 'AggregateOffer',
            lowPrice: '25',
            priceCurrency: 'USD',
            availability: 'https://schema.org/InStock',
            offers: [{ '@id': 'https://shop.example/#offer-1' }],
          },
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '25',
      currency: 'USD',
      url: null,
    });

    // Concrete child offer with its own price still inherits parent currency and availability.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Widget',
          offers: {
            '@type': 'AggregateOffer',
            lowPrice: '25',
            priceCurrency: 'USD',
            availability: 'https://schema.org/InStock',
            offers: [{ '@type': 'Offer', price: '30' }],
          },
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '30',
      currency: 'USD',
      url: null,
    });

    // Resolvable @id child defined in @graph inherits parent currency/availability without duplicating the offer.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'Product',
              name: 'Widget',
              offers: {
                '@type': 'AggregateOffer',
                lowPrice: '25',
                priceCurrency: 'USD',
                availability: 'https://schema.org/InStock',
                offers: [{ '@id': 'https://shop.example/#offer-1' }],
              },
            },
            {
              '@id': 'https://shop.example/#offer-1',
              '@type': 'Offer',
              price: '28',
            },
          ],
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '28',
      currency: 'USD',
      url: null,
    });
  });

  it('merges split JSON-LD offer properties sharing an @id into one complete offer while keeping aggregate fallback for unusable refs', async () => {
    const evalJsonLd = async (docs: readonly unknown[]) => {
      const fakeDocument = {
        querySelectorAll: (selector: string) =>
          selector === 'script[type="application/ld+json"]'
            ? docs.map((doc) => ({ textContent: JSON.stringify(doc) }))
            : [],
        querySelector: () => null,
      };
      const fakePage = {
        url: () => 'https://shop.example/item',
        frames: () => [],
        evaluate: async (expr: string) => new Function('document', `return ${expr};`)(fakeDocument),
      } as unknown as Page;
      return extractStructuredAvailability(fakePage);
    };

    // Split price and availability across two @graph nodes sharing the same @id -> one complete merged offer.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'Product',
              name: 'Widget',
              offers: [{ '@id': 'https://shop.example/#offer-split' }],
            },
            {
              '@id': 'https://shop.example/#offer-split',
              '@type': 'Offer',
              price: '28',
              priceCurrency: 'USD',
            },
            {
              '@id': 'https://shop.example/#offer-split',
              '@type': 'Offer',
              availability: 'https://schema.org/InStock',
              url: 'https://shop.example/buy',
            },
          ],
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '28',
      currency: 'USD',
      url: 'https://shop.example/buy',
    });

    // Inline partial offer on Product merged with a second script node sharing @id -> one complete merged offer.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Widget',
          offers: {
            '@id': 'https://shop.example/#offer-inline-split',
            '@type': 'Offer',
            price: '28',
          },
        },
        {
          '@context': 'https://schema.org',
          '@id': 'https://shop.example/#offer-inline-split',
          '@type': 'Offer',
          availability: 'https://schema.org/InStock',
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '28',
      currency: null,
      url: null,
    });

    // AggregateOffer referencing an @id whose only indexed node lacks offer data keeps the aggregate fallback.
    expect(
      await evalJsonLd([
        {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'Product',
              name: 'Widget',
              offers: {
                '@type': 'AggregateOffer',
                lowPrice: '25',
                priceCurrency: 'USD',
                availability: 'https://schema.org/InStock',
                offers: [{ '@id': 'https://shop.example/#offer-empty' }],
              },
            },
            {
              '@id': 'https://shop.example/#offer-empty',
              '@type': 'Offer',
              name: 'Placeholder',
            },
          ],
        },
      ]),
    ).toEqual({
      availability: 'InStock',
      price: '25',
      currency: 'USD',
      url: null,
    });
  });

  it('resolves main-frame regions in page.mainFrame() before exact-URL matching can select an iframe, while preserving iframe and legacy locator matching', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(managementPolicy, 'blocksManagedLogins').mockResolvedValue(false);
    vi.spyOn(navigationGuard, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async <T>(_policy: unknown, op: () => Promise<T>): Promise<T> => op(),
    } as unknown as Awaited<ReturnType<typeof navigationGuard.ensureLeanNavigationGuard>>);

    const liveMain = makeFakeFrame('https://tickets.example/offers', '7:30 PM', 'live-main');
    const livePage = makeFakePage('https://tickets.example/offers', [liveMain]);
    const liveHandle = await liveMain.getByRole('region', { name: 'Dinner slots', exact: true }).elementHandle();

    // Case 1: signed-out replay lands at /public-offers (main frame matches) with an /offers iframe also matching.
    // Main frame must win so persisted frameUrl is /public-offers, not the /offers iframe.
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e1', { ref: 'e1', generation: 1, frame: liveMain, element: liveHandle! }]]),
    );
    const landedMainMatching = makeFakeFrame('https://tickets.example/public-offers', '7:30 PM', 'so-main-match');
    const decoyIframeMatching = makeFakeFrame('https://tickets.example/offers', '7:30 PM', 'so-iframe-match');
    const landedPageMatching = makeFakePage('https://tickets.example/public-offers', [
      landedMainMatching,
      decoyIframeMatching,
    ]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementationOnce(async (_conn, op) =>
      op(landedPageMatching),
    );

    const mainWins = await prepareGenericWatchSetup(makeSetupContext(livePage), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/offers',
      region: { ref: 'e1', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(mainWins.status).toBe('ready');
    if (mainWins.status === 'ready') {
      expect(mainWins.region?.locator.frameUrl).toBe('https://tickets.example/public-offers');
      expect(mainWins.region?.locator.mainFrame).toBe(true);
    }

    // Case 2: signed-out replay lands at /public-offers whose main frame has different content,
    // while an /offers iframe has the same role/name/initial text -> must refuse instead of binding to the iframe.
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e2', { ref: 'e2', generation: 1, frame: liveMain, element: liveHandle! }]]),
    );
    const landedMainMismatch = makeFakeFrame(
      'https://tickets.example/public-offers',
      'Sign in to view offers',
      'so-main-mismatch',
    );
    const decoyIframeSameText = makeFakeFrame('https://tickets.example/offers', '7:30 PM', 'so-iframe-decoy');
    const landedPageMismatch = makeFakePage('https://tickets.example/public-offers', [
      landedMainMismatch,
      decoyIframeSameText,
    ]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementationOnce(async (_conn, op) =>
      op(landedPageMismatch),
    );

    const refusedDecoy = await prepareGenericWatchSetup(makeSetupContext(livePage), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/offers',
      region: { ref: 'e2', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(refusedDecoy).toEqual({ status: 'refused', reason: 'not_at_address' });

    // Case 3: direct replay behavior across mainFrame: true (with and without setup fallback), mainFrame: false, and legacy mainFrame: undefined.
    const replayPage = makeFakePage('https://tickets.example/public-offers', [
      makeFakeFrame('https://tickets.example/public-offers', 'Main frame slots', 'replay-main'),
      makeFakeFrame('https://tickets.example/offers', 'Iframe slots', 'replay-iframe'),
    ]);
    expect(
      await readWatchRegionText(
        replayPage,
        {
          frameUrl: 'https://tickets.example/offers',
          mainFrame: true,
          role: 'region',
          name: 'Dinner slots',
          nth: 0,
          landmarks: [],
        },
        { allowMainFrameFallback: true },
      ),
    ).toContain('Main frame slots');
    expect(
      await readWatchRegionText(replayPage, {
        frameUrl: 'https://tickets.example/public-offers',
        mainFrame: true,
        role: 'region',
        name: 'Dinner slots',
        nth: 0,
        landmarks: [],
      }),
    ).toContain('Main frame slots');
    expect(
      await readWatchRegionText(replayPage, {
        frameUrl: 'https://tickets.example/offers',
        mainFrame: true,
        role: 'region',
        name: 'Dinner slots',
        nth: 0,
        landmarks: [],
      }),
    ).toBeUndefined();
    expect(
      await readWatchRegionText(replayPage, {
        frameUrl: 'https://tickets.example/offers',
        mainFrame: false,
        role: 'region',
        name: 'Dinner slots',
        nth: 0,
        landmarks: [],
      }),
    ).toContain('Iframe slots');
    expect(
      await readWatchRegionText(replayPage, {
        frameUrl: 'https://tickets.example/offers',
        role: 'region',
        name: 'Dinner slots',
        nth: 0,
        landmarks: [],
      }),
    ).toContain('Iframe slots');
  });

  it('validates the saved main-frame route during scheduled polls, accepting /public-offers and rejecting /archive', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(availabilityModule, 'browserAvailability').mockResolvedValue({
      available: true,
      paths: browserPaths(vaultRoot),
      chromePath: '/usr/bin/chrome',
    });
    vi.spyOn(navigationGuard, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async <T>(_policy: unknown, op: () => Promise<T>): Promise<T> => op(),
    } as unknown as Awaited<ReturnType<typeof navigationGuard.ensureLeanNavigationGuard>>);

    const now = new Date().toISOString();
    await createAgentGroup({
      id: 'main',
      name: 'Main',
      folder: 'main',
      agent_provider: null,
      created_at: now,
    });
    await createAgentGroup({
      id: 'browser',
      name: 'Browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    await createSession({
      id: 'sess-poll-1',
      agent_group_id: 'browser',
      messaging_group_id: null,
      thread_id: 'thread-poll-1',
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: now,
      created_at: now,
    });
    await db.run(
      `INSERT INTO gws_ea_browser_errands (
         id, thread_id, browser_session_id, source_agent_group_id, matter_id,
         title, goal, identity_context, mandate_json, mandate_revision,
         controller, control_epoch, created_at, updated_at
       ) VALUES (?, ?, ?, 'main', NULL, 'Watch', 'Watch', 'guest', '{}', 1, 'agent', 1, ?, ?)`,
      'errand-poll-1',
      'thread-poll-1',
      'sess-poll-1',
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, status, on_match, bounds_json, next_check_at, created_at, updated_at
       ) VALUES ('watch-poll-1', 'errand-poll-1', 'tickets.example', 'https://tickets.example/offers', 'armed', 'wake_to_confirm', '{}', ?, ?, ?)`,
      now,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_watch_checks (id, site, trigger, scheduled_at, started_at)
       VALUES ('check-poll-ok', 'tickets.example', 'timer', ?, ?),
              ('check-poll-redirect', 'tickets.example', 'timer', ?, ?)`,
      now,
      now,
      now,
      now,
    );

    const savedLocator = {
      frameUrl: 'https://tickets.example/public-offers',
      mainFrame: true,
      role: 'region',
      name: 'Dinner slots',
      nth: 0,
      landmarks: [],
    };
    const publicOffersPage = makeFakePage('https://tickets.example/public-offers?refresh=1', [
      makeFakeFrame('https://tickets.example/public-offers?refresh=1', '7:30 PM', 'poll-ok'),
    ]);
    const archivePage = makeFakePage('https://tickets.example/archive', [
      makeFakeFrame('https://tickets.example/archive', 'Old archived slots', 'poll-archive'),
    ]);

    expect(await readWatchRegionText(publicOffersPage, savedLocator)).toContain('7:30 PM');
    expect(await readWatchRegionText(archivePage, savedLocator)).toBeUndefined();

    const queue = {
      store: new BrowserStore(db),
      leases: { acquire: vi.fn(), release: vi.fn() },
      tryWithJobLocks: async <T>(_ids: readonly string[], op: () => Promise<T>) => ({
        acquired: true,
        value: await op(),
      }),
      runtime: {
        withActivity: <T>(op: () => Promise<T>) => op(),
        connection: async () => ({}) as never,
      },
      wakeWaiters: vi.fn(async () => undefined),
    } as unknown as BrowserQueue;

    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage')
      .mockImplementationOnce(async (_conn, op) => op(publicOffersPage))
      .mockImplementationOnce(async (_conn, op) => op(archivePage));

    const accepted = await runBrowserWatchCheck(
      queue,
      {
        id: 'check-poll-ok',
        jobId: 'errand-poll-1',
        site: 'tickets.example',
        address: 'https://tickets.example/offers',
        region: savedLocator,
        consentCookies: [],
        ignoreText: [],
        subtractiveSelectors: [],
      },
      new AbortController().signal,
    );
    expect(accepted).toMatchObject({ status: 'checked', regionText: expect.stringContaining('7:30 PM') });
    expect(accepted.status === 'checked' ? accepted.regionMissingReason : undefined).toBeUndefined();

    const rejected = await runBrowserWatchCheck(
      queue,
      {
        id: 'check-poll-redirect',
        jobId: 'errand-poll-1',
        site: 'tickets.example',
        address: 'https://tickets.example/offers',
        region: savedLocator,
        consentCookies: [],
        ignoreText: [],
        subtractiveSelectors: [],
      },
      new AbortController().signal,
    );
    expect(rejected).toMatchObject({ status: 'checked', regionText: null, regionMissingReason: 'route_changed' });
  });

  it('refuses redirected landings in refreshWatchBaseline when pinnedAddress is set, while allowing redirects without pinnedAddress', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(managementPolicy, 'blocksManagedLogins').mockResolvedValue(false);
    vi.spyOn(navigationGuard, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async <T>(_policy: unknown, op: () => Promise<T>): Promise<T> => op(),
    } as unknown as Awaited<ReturnType<typeof navigationGuard.ensureLeanNavigationGuard>>);

    const livePage = makeFakePage('https://tickets.example/event/1', [
      makeFakeFrame('https://tickets.example/event/1', 'Sold out', 'live'),
    ]);
    const redirectedSignedOut = makeFakePage('https://tickets.example/event/2', [
      makeFakeFrame('https://tickets.example/event/2', 'Different event slots', 'redirected'),
    ]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementation(async (_conn, op) =>
      op(redirectedSignedOut),
    );

    const storedLocator = {
      frameUrl: 'https://tickets.example/event/1',
      mainFrame: true,
      role: 'region',
      name: 'Dinner slots',
      nth: 0,
      landmarks: [],
    };

    const pinned = await refreshWatchBaseline(makeSetupContext(livePage), {
      site: 'tickets.example',
      address: 'https://tickets.example/event/1',
      pinnedAddress: 'https://tickets.example/event/1',
      region: storedLocator,
      consentCookies: [],
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(pinned).toMatchObject({ status: 'refused', reason: 'address_changed' });

    const unpinned = await refreshWatchBaseline(makeSetupContext(livePage), {
      site: 'tickets.example',
      address: 'https://tickets.example/event/1',
      region: storedLocator,
      consentCookies: [],
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(unpinned.status).toBe('ready');
    if (unpinned.status === 'ready') {
      expect(unpinned.region?.locator.frameUrl).toBe('https://tickets.example/event/2');
    }
  });

  it('rejects region setup when signed-out replay text differs from live text, but allows baseline refresh without a new selection', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(managementPolicy, 'blocksManagedLogins').mockResolvedValue(false);
    vi.spyOn(navigationGuard, 'ensureLeanNavigationGuard').mockResolvedValue({
      runWithPolicy: async <T>(_policy: unknown, op: () => Promise<T>): Promise<T> => op(),
    } as unknown as Awaited<ReturnType<typeof navigationGuard.ensureLeanNavigationGuard>>);

    const liveMain = makeFakeFrame('https://tickets.example/event', '7:30 PM', 'live');
    const livePage = makeFakePage('https://tickets.example/event', [liveMain]);
    const liveHandle = await liveMain.getByRole('region', { name: 'Dinner slots', exact: true }).elementHandle();
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e1', { ref: 'e1', generation: 1, frame: liveMain, element: liveHandle! }]]),
    );

    const signedOutMain = makeFakeFrame('https://tickets.example/event', 'Choose a date', 'signed-out');
    const signedOutPage = makeFakePage('https://tickets.example/event', [signedOutMain]);
    vi.spyOn(signedOutModule, 'withSignedOutBrowserPage').mockImplementation(async (_conn, op) => op(signedOutPage));

    const setupResult = await prepareGenericWatchSetup(makeSetupContext(livePage), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/event',
      region: { ref: 'e1', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(setupResult).toEqual({ status: 'refused', reason: 'not_at_address' });

    const refreshResult = await refreshWatchBaseline(makeSetupContext(livePage), {
      site: 'tickets.example',
      address: 'https://tickets.example/event',
      region: {
        frameUrl: 'https://tickets.example/event',
        role: 'region',
        name: 'Dinner slots',
        nth: 0,
        landmarks: [],
      },
      consentCookies: [],
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(refreshResult.status).toBe('ready');
    if (refreshResult.status === 'ready') {
      expect(refreshResult.region?.text).toContain('Choose a date');
    }
  });

  it('refuses a live replay URL carrying undisclosed personal data before acquiring a site lease or navigating, on setup and rearm', async () => {
    const db = await initTestDb();
    await runMigrations(db);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(vaultRoot).store);
    vi.spyOn(managementPolicy, 'blocksManagedLogins').mockResolvedValue(false);
    await addPrivateValue({ kind: 'phone', label: 'Mobile', value: '+14155550199' });

    const piiUrl = 'https://tickets.example/event/1?phone=%2B14155550199';
    const liveMain = makeFakeFrame(piiUrl, '7:30 PM', 'live');
    const livePage = makeFakePage(piiUrl, [liveMain]);
    const liveHandle = await liveMain.getByRole('region', { name: 'Dinner slots', exact: true }).elementHandle();
    vi.spyOn(observeModule, 'pinBrowserRefs').mockResolvedValueOnce(
      new Map([['e1', { ref: 'e1', generation: 1, frame: liveMain, element: liveHandle! }]]),
    );

    const connectionSpy = vi.fn(async () => ({}) as never);
    const setupResult = await prepareGenericWatchSetup(makeSetupContext(livePage, connectionSpy), {
      site: 'tickets.example',
      requestedUrl: 'https://tickets.example/event/1',
      region: { ref: 'e1', generation: 1 },
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(setupResult).toMatchObject({ status: 'refused', reason: 'personal_data' });
    expect(connectionSpy).not.toHaveBeenCalled();
    const leases = await db.all('SELECT * FROM gws_ea_browser_site_leases');
    expect(leases).toEqual([]);

    const refreshResult = await refreshWatchBaseline(makeSetupContext(livePage, connectionSpy), {
      site: 'tickets.example',
      address: piiUrl,
      consentCookies: [],
      ignoreText: [],
      subtractiveSelectors: [],
    });
    expect(refreshResult).toMatchObject({ status: 'refused', reason: 'personal_data' });
    expect(connectionSpy).not.toHaveBeenCalled();
  });
});
