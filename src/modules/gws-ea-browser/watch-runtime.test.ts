import http from 'node:http';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { observePage, pinBrowserRefs } from './observe.js';
import {
  captureWatchRegionLocator,
  extractNonAuthConsentCookies,
  extractStructuredAvailability,
  normalizeWatchRegion,
  readWatchRegionText,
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
});
