import type { ElementHandle, Frame, Locator, Page } from 'playwright-core';

import { getSession } from '../../db/sessions.js';
import type { BrowserExecutionContext } from './actions.js';
import { browserAvailability } from './availability.js';
import { credentialSiteHeldByOther, hasActiveTakeoverOnSite, SiteLeaseStore, type SiteLease } from './leases.js';
import { registrableDomain } from './login-store.js';
import { ensureLeanNavigationGuard, registrableSite } from './navigation-guard.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  hasBrowserChallenge,
  invalidateBrowserRefs,
  observedPageText,
  pinBrowserRefs,
  type BrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { BrowserOperation } from './operation.js';
import { browserPageReplayUrl, collectSecretFields, redactPageText } from './page-privacy.js';
import type { BrowserQueue } from './queue.js';
import type { BrowserWatchCheckInput } from './scheduler.js';
import { withSignedOutBrowserPage } from './signed-out.js';
import { waitForStableDom } from './vendor/settling.js';
import { WATCH_REGION_TEXT_LIMIT } from './watch-policy.js';
import {
  currentPlaywrightVersion,
  type GenericWatchCheckRead,
  type StructuredOfferSnapshot,
  type WatchConsentCookie,
  type WatchRegionLocator,
  type WatchRegionStep,
} from './watch-state.js';

const UNIT = String.raw`(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)`;
const DURATION = String.raw`(?:\d{1,2}:\d{2}(?::\d{2})?|\d+\s*${UNIT}\b(?:\s*,?\s*(?:and\s+)?\d+\s*${UNIT}\b)*)`;
const PEOPLE = String.raw`(?:people|persons?|others?|users?|guests?|diners?|visitors?|travell?ers?|shoppers?|customers?)`;
const SINCE = String.raw`(?:today|this\s+week|(?:in\s+)?the\s+(?:last|past)\s+\d+\s+(?:hours?|days?))`;

/**
 * Text in a region that changes on its own, never availability: stripped before the region is compared. A slot's own
 * time ("7:30 PM", "19:30") is availability and stays; a clock's is not.
 */
const VOLATILE_REGION_TEXT: Readonly<Record<string, RegExp>> = {
  /** A clock with seconds, which no slot shows: "19:42:13", "7:42:13 PM". */
  clockSeconds: /\b\d{1,2}:\d{2}:\d{2}(?:\s*[ap]\.?m\.?)?/giu,
  /** A clock reading the page's own time: "Updated 7:42 PM", "As of 19:42", "Local time 7 PM". */
  clockReading:
    /\b(?:as\s+of|(?:last\s+)?(?:updated|checked|refreshed|synced)(?:\s+at)?|(?:current|local)\s+time(?:\s+is)?|time\s+now|it(?:'|’)?s\s+now)\s*:?\s*\d{1,2}(?::\d{2}(?:\s*[ap]\.?m\.?)?|\s*[ap]\.?m\.?)/giu,
  /** A countdown: "ends in 04:59", "opens in 2h 13m", "12 minutes left". */
  countdown: new RegExp(
    String.raw`\b(?:(?:ends?|ending|closes?|closing|expires?|expiring|opens?|opening|releases?|starts?|starting|resets?|refreshes|updates?)\s+in\s+${DURATION}|${DURATION}\s+(?:left|remaining|to\s+go)\b)`,
    'giu',
  ),
  /** A relative time, with what it dates: "5 minutes ago", "Last checked an hour ago", "Updated just now". */
  relative: new RegExp(
    String.raw`\b(?:(?:last\s+)?(?:updated|checked|refreshed|synced)\s+)?(?:(?:\d+|an?|one|a\s+few)\s+${UNIT}\s+ago|just\s+now|moments?\s+ago)\b`,
    'giu',
  ),
  /** Who else is looking: "12 people viewing", "3 others are looking at this". */
  viewers: new RegExp(
    String.raw`\b\d[\d,]*\+?\s+(?:other\s+)?${PEOPLE}\s+(?:are\s+|is\s+)?(?:(?:currently|now|also|right\s+now)\s+)?(?:viewing|looking|watching|browsing|considering|searching)\b(?:\s+(?:at\s+)?(?:this|it)\b)?(?:\s+(?:right\s+)?now\b)?`,
    'giu',
  ),
  /** A running tally: "Booked 23 times today", "40 bookings in the last 24 hours". */
  tally: new RegExp(
    String.raw`\b(?:(?:booked|reserved|viewed|searched|ordered)\s+\d[\d,]*\+?\s+times?(?:\s+${SINCE})?|\d[\d,]*\+?\s+(?:bookings?|reservations?|views?|orders?)\s+${SINCE})\b`,
    'giu',
  ),
};

const SEPARATOR = '[·•|,;–—]';
const STRIPPED = '\u0000';
const VOLATILE_SPANS = Object.values(VOLATILE_REGION_TEXT).map(
  (pattern) => new RegExp(`(?:\\s*${SEPARATOR})?\\s*(?:${pattern.source})`, pattern.flags),
);

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * A region's accessibility snapshot as a watch compares it: its roles, names, states and text, without link addresses
 * (which carry sessions and cache keys), volatile text, or caller-supplied `ignoreText` literals.
 */
export function normalizeWatchRegion(snapshot: string, ignoreText: readonly string[] = []): string {
  const customSpans = ignoreText
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => new RegExp(`(?:\\s*${SEPARATOR})?\\s*(?:${escapeRegexLiteral(entry)})`, 'giu'));
  const spans = customSpans.length > 0 ? [...VOLATILE_SPANS, ...customSpans] : VOLATILE_SPANS;
  const lines: string[] = [];
  for (const line of snapshot.split('\n')) {
    if (/^\s*- \/url:/u.test(line)) continue;
    let text = line;
    for (const span of spans) text = text.replace(span, STRIPPED);
    if (text === line) {
      if (line.trim()) lines.push(line.trimEnd());
      continue;
    }
    const indent = /^\s*/u.exec(line)?.[0] ?? '';
    const body = text
      .slice(indent.length)
      .replaceAll(STRIPPED, ' ')
      .replace(new RegExp(`(:\\s*)${SEPARATOR}\\s*`, 'u'), '$1')
      .replace(new RegExp(`\\s*${SEPARATOR}\\s*$`, 'u'), '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (body.replace(/^-\s*[a-z]+\b/u, '').replace(/[^\p{L}\p{N}]+/gu, '')) lines.push(`${indent}${body}`);
  }
  return lines.join('\n');
}

export function canonicalWatchFrameUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (error) {
    if (error instanceof TypeError) return rawUrl;
    throw error;
  }
}

type PlaywrightAriaRole = Parameters<Page['getByRole']>[0];

/**
 * Extracts Schema.org JSON-LD (`offers.availability`, `price`, `priceCurrency`, `url`)
 * and OpenGraph/product availability metadata before falling back to ARIA region diffing.
 */
export async function extractStructuredAvailability(page: Page): Promise<StructuredOfferSnapshot | null> {
  const raw = await page
    .evaluate<StructuredOfferSnapshot | null>(
      `(() => {
        const normalizeAvailability = (value) => {
          if (typeof value !== 'string') return null;
          const trimmed = value.trim();
          if (!trimmed) return null;
          const schemaMatch = /^https?:\\/\\/schema\\.org\\/([A-Za-z0-9_]+)$/iu.exec(trimmed);
          return schemaMatch ? schemaMatch[1] : trimmed;
        };
        const asText = (value) => {
          if (typeof value === 'string') return value.trim() || null;
          if (typeof value === 'number' && Number.isFinite(value)) return String(value);
          return null;
        };
        const INTERESTING_TYPES = new Set([
          'product', 'offer', 'aggregateoffer', 'event', 'foodestablishment',
          'restaurant', 'reservation', 'service', 'ticket', 'course', 'hotel', 'lodgingbusiness',
        ]);
        const hasInterestingType = (node) => {
          const t = node['@type'];
          if (typeof t === 'string') return INTERESTING_TYPES.has(t.toLowerCase());
          if (Array.isArray(t)) return t.some((v) => typeof v === 'string' && INTERESTING_TYPES.has(v.toLowerCase()));
          return false;
        };
        const offers = [];
        const collectOffer = (offer) => {
          if (!offer || typeof offer !== 'object' || Array.isArray(offer)) return;
          const availability = normalizeAvailability(offer.availability);
          const price = asText(offer.price ?? offer.lowPrice ?? offer.highPrice);
          const currency = asText(offer.priceCurrency);
          const url = asText(offer.url);
          if (availability || price) {
            offers.push({ availability, price, currency, url });
          }
        };
        const visit = (node, depth) => {
          if (!node || depth > 8) return;
          if (Array.isArray(node)) {
            for (const item of node) visit(item, depth + 1);
            return;
          }
          if (typeof node !== 'object') return;
          if (Array.isArray(node['@graph'])) visit(node['@graph'], depth + 1);
          if (node.offers) {
            const list = Array.isArray(node.offers) ? node.offers : [node.offers];
            for (const entry of list) collectOffer(entry);
          } else if (hasInterestingType(node) && (node.availability !== undefined || node.price !== undefined)) {
            collectOffer(node);
          }
        };
        const scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (const script of scripts) {
          const text = script.textContent;
          if (!text || !text.trim()) continue;
          try {
            visit(JSON.parse(text), 0);
          } catch {
            // ignore malformed JSON-LD script blocks
          }
        }
        if (offers.length === 1) return offers[0];
        if (offers.length > 1) {
          const availabilities = [...new Set(offers.map((o) => o.availability).filter(Boolean))].sort();
          const firstWithPrice = offers.find((o) => o.price !== null) ?? offers[0];
          return {
            availability: availabilities.length > 0 ? availabilities.join(',') : null,
            price: firstWithPrice.price,
            currency: firstWithPrice.currency,
            url: firstWithPrice.url,
          };
        }
        const meta = (prop) => {
          const el =
            document.querySelector('meta[property="' + prop + '"]') ??
            document.querySelector('meta[name="' + prop + '"]');
          const content = el ? el.getAttribute('content') : null;
          return content && content.trim() ? content.trim() : null;
        };
        const ogAvail = normalizeAvailability(meta('product:availability') ?? meta('og:availability'));
        const ogPrice = meta('product:price:amount') ?? meta('og:price:amount');
        const ogCurrency = meta('product:price:currency') ?? meta('og:price:currency');
        const ogUrl = meta('og:url');
        if (ogAvail || ogPrice) {
          return { availability: ogAvail, price: ogPrice, currency: ogCurrency, url: ogUrl };
        }
        return null;
      })()`,
    )
    .catch(() => null);

  if (!raw) return null;
  const redact = (value: string | null): string | null => (value === null ? null : redactPageText(page, value));
  return {
    availability: redact(raw.availability),
    price: redact(raw.price),
    currency: redact(raw.currency),
    url: redact(raw.url),
  };
}

const CAPTURE_WATCH_REGION_EXPR = `(el) => {
  if (!el || typeof el.tagName !== 'string') return null;
  const LANDMARK_ROLES = new Set([
    'main', 'region', 'dialog', 'article', 'complementary', 'navigation', 'form',
  ]);
  const SUPPORTED_ROLES = new Set([
    ...LANDMARK_ROLES,
    'list', 'listbox', 'listitem', 'table', 'grid', 'rowgroup',
    'tablist', 'tabpanel', 'group', 'status', 'alert', 'button', 'link', 'heading',
  ]);
  const accessibleName = (node) => {
    const labelledBy = node.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\\s+/u)
        .map((id) => node.ownerDocument.getElementById(id)?.textContent?.trim() ?? '')
        .filter(Boolean)
        .join(' ')
        .trim();
      if (text) return text.slice(0, 120);
    }
    const ariaLabel = node.getAttribute('aria-label')?.trim();
    if (ariaLabel) return ariaLabel.slice(0, 120);
    if (node.tagName === 'FIELDSET') {
      const legend = node.querySelector(':scope > legend')?.textContent?.trim();
      if (legend) return legend.slice(0, 120);
    }
    const title = node.getAttribute('title')?.trim();
    if (title) return title.slice(0, 120);
    const tag = node.tagName.toLowerCase();
    if (tag === 'button' || tag === 'a' || /^h[1-6]$/u.test(tag)) {
      const text = node.textContent?.replace(/\\s+/gu, ' ').trim();
      if (text && text.length <= 120) return text;
    }
    return undefined;
  };
  const implicitRole = (node, name) => {
    const explicit = node.getAttribute('role')?.trim().split(/\\s+/u)[0]?.toLowerCase();
    if (explicit && SUPPORTED_ROLES.has(explicit)) return explicit;
    const tag = node.tagName.toLowerCase();
    if (tag === 'main') return 'main';
    if (tag === 'article') return 'article';
    if (tag === 'aside') return 'complementary';
    if (tag === 'nav') return 'navigation';
    if (tag === 'form') return 'form';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'section') return name ? 'region' : undefined;
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'button') return 'button';
    if (tag === 'a' && node.hasAttribute('href')) return 'link';
    if (/^h[1-6]$/u.test(tag)) return 'heading';
    if (tag === 'fieldset') return 'group';
    return undefined;
  };
  const nthInScope = (scope, candidate, role, name) => {
    let index = 0;
    const walker = candidate.ownerDocument.createTreeWalker(scope, 1);
    let current = walker.nextNode();
    while (current) {
      const cName = accessibleName(current);
      const cRole = implicitRole(current, cName);
      if (cRole === role && (name === undefined || cName === name)) {
        if (current === candidate) return index;
        index += 1;
      }
      current = walker.nextNode();
    }
    return 0;
  };

  const targetName = accessibleName(el);
  const targetRole = implicitRole(el, targetName);
  if (!targetRole) return null;

  const ancestorNodes = [];
  let parent = el.parentElement;
  while (parent) {
    const pName = accessibleName(parent);
    const pRole = implicitRole(parent, pName);
    if (pRole && LANDMARK_ROLES.has(pRole)) {
      ancestorNodes.unshift({ node: parent, role: pRole, ...(pName ? { name: pName } : {}) });
    }
    parent = parent.parentElement;
  }

  const landmarks = [];
  let scope = el.ownerDocument;
  for (const anc of ancestorNodes) {
    const nth = nthInScope(scope, anc.node, anc.role, anc.name);
    landmarks.push({ role: anc.role, ...(anc.name ? { name: anc.name } : {}), nth });
    scope = anc.node;
  }
  const nth = nthInScope(scope, el, targetRole, targetName);
  return { role: targetRole, ...(targetName ? { name: targetName } : {}), nth, landmarks };
}`;

const CAPTURE_WATCH_REGION_FN = new Function('el', `return (${CAPTURE_WATCH_REGION_EXPR})(el);`) as (
  el: unknown,
) => { role: string; name?: string; nth: number; landmarks: WatchRegionStep[] } | null;

const APPLY_SUBTRACTIVE_FN = new Function(
  'targetEl',
  'selList',
  `
  const ATTR = 'data-gws-watch-prev-aria-hidden';
  let changed = false;
  for (const selector of selList) {
    let matches;
    try {
      matches = targetEl.ownerDocument.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (const node of matches) {
      if (node === targetEl || node.contains(targetEl)) continue;
      if (!node.hasAttribute(ATTR)) {
        node.setAttribute(ATTR, node.getAttribute('aria-hidden') ?? '__NONE__');
      }
      node.setAttribute('aria-hidden', 'true');
      changed = true;
    }
  }
  return changed;
`,
) as (targetEl: unknown, selList: readonly string[]) => boolean;

const RESTORE_SUBTRACTIVE_FN = new Function(
  'targetEl',
  `
  const ATTR = 'data-gws-watch-prev-aria-hidden';
  for (const node of targetEl.ownerDocument.querySelectorAll('[' + ATTR + ']')) {
    const prev = node.getAttribute(ATTR);
    node.removeAttribute(ATTR);
    if (prev === '__NONE__' || prev === null) node.removeAttribute('aria-hidden');
    else node.setAttribute('aria-hidden', prev);
  }
`,
) as (targetEl: unknown) => void;

/**
 * Captures a minimal structural ARIA region locator (role, accessible name, nth, and ancestor landmark path)
 * directly from a pinned DOM element handle without any legacy locator registry.
 */
export async function captureWatchRegionLocator(
  page: Page,
  target: PinnedBrowserRef,
): Promise<WatchRegionLocator | undefined> {
  const frameUrl = canonicalWatchFrameUrl(target.frame.url());
  const extracted = await target.element.evaluate(CAPTURE_WATCH_REGION_FN).catch(() => null);

  if (!extracted) return undefined;
  const candidate: WatchRegionLocator = {
    frameUrl,
    role: extracted.role,
    ...(extracted.name ? { name: extracted.name } : {}),
    nth: extracted.nth,
    landmarks: extracted.landmarks,
  };
  const verified = await locateWatchRegion(page, candidate);
  return verified ? candidate : undefined;
}

function findWatchFrame(page: Page, frameUrl: string): Frame {
  const frames = page.frames();
  const exact = frames.find((frame) => !frame.isDetached() && canonicalWatchFrameUrl(frame.url()) === frameUrl);
  return exact ?? page.mainFrame();
}

export async function locateWatchRegion(page: Page, locator: WatchRegionLocator): Promise<Locator | undefined> {
  const frame = findWatchFrame(page, locator.frameUrl);
  if (frame.isDetached()) return undefined;
  let scope: Frame | Locator = frame;
  for (const step of locator.landmarks) {
    const next = scope
      .getByRole(step.role as PlaywrightAriaRole, step.name ? { name: step.name, exact: true } : undefined)
      .nth(step.nth);
    const count = await next.count().catch(() => 0);
    if (count > 0) scope = next;
  }
  const target = scope
    .getByRole(locator.role as PlaywrightAriaRole, locator.name ? { name: locator.name, exact: true } : undefined)
    .nth(locator.nth);
  const count = await target.count().catch(() => 0);
  return count > 0 ? target : undefined;
}

/**
 * Reads a marked region's ARIA snapshot while reversibly applying optional `subtractiveSelectors`
 * (`aria-hidden="true"` restored in `finally`), redacting secrets, and normalizing volatile + `ignoreText`.
 */
export async function readWatchRegionText(
  page: Page,
  locator: WatchRegionLocator,
  options: {
    readonly ignoreText?: readonly string[];
    readonly subtractiveSelectors?: readonly string[];
  } = {},
): Promise<string | undefined> {
  await collectSecretFields(page);
  const target = await locateWatchRegion(page, locator);
  if (!target) return undefined;

  const selectors = (options.subtractiveSelectors ?? []).map((sel) => sel.trim()).filter(Boolean);
  let targetHandle: ElementHandle | null = null;
  let masked = false;
  try {
    if (selectors.length > 0) {
      targetHandle = await target.elementHandle({ timeout: 1_500 }).catch(() => null);
      if (targetHandle) {
        masked = await targetHandle.evaluate(APPLY_SUBTRACTIVE_FN, selectors).catch(() => false);
      }
    }
    invalidateBrowserRefs(page);
    const rawSnapshot = await target.ariaSnapshot({ timeout: 2_000 });
    return normalizeWatchRegion(redactPageText(page, rawSnapshot), options.ignoreText);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  } finally {
    if (masked && targetHandle) {
      await targetHandle.evaluate(RESTORE_SUBTRACTIVE_FN).catch(() => undefined);
    }
    await targetHandle?.dispose().catch(() => undefined);
  }
}

const CONSENT_COOKIE_NAME =
  /(?:consent|cookie|gdpr|ccpa|optanon|onetrust|cookiebot|cookieyes|cmplz|complianz|didomi|quantcast|euconsent|usprivacy|iubenda|borlabs|termly|civic|banner|notice|accept|dismiss|cmp)/iu;
const AUTH_OR_SENSITIVE_COOKIE_NAME =
  /(?:sess|session|auth|token|jwt|sid|csrf|xsrf|login|logged|user|account|uid|pass|secret|key|oauth|sso|id_token|access|refresh|cart|basket|checkout)/iu;

/**
 * Extracts strictly non-authenticated, non-HttpOnly consent/cookie-banner cookies for `site`
 * so zero-LLM ephemeral guest polls do not get covered by a returning first-visit GDPR modal.
 */
export async function extractNonAuthConsentCookies(page: Page, site: string): Promise<WatchConsentCookie[]> {
  const url = page.url();
  if (!URL.canParse(url)) return [];
  const cookies = await page
    .context()
    .cookies([url])
    .catch(() => []);
  const result: WatchConsentCookie[] = [];
  for (const cookie of cookies) {
    if (result.length >= 16) break;
    if (cookie.httpOnly) continue;
    if (!cookie.name || cookie.value.length > 2_048) continue;
    if (!CONSENT_COOKIE_NAME.test(cookie.name) || AUTH_OR_SENSITIVE_COOKIE_NAME.test(cookie.name)) continue;
    const host = cookie.domain.replace(/^\./u, '');
    if (registrableDomain(`https://${host}`) !== site) continue;
    result.push({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || '/',
      expires: Number.isFinite(cookie.expires) ? cookie.expires : -1,
      secure: cookie.secure,
      sameSite: cookie.sameSite === 'Strict' || cookie.sameSite === 'None' ? cookie.sameSite : 'Lax',
    });
  }
  return result;
}

const BLOCKING_STOPS: ReadonlySet<string> = new Set([
  'challenge',
  'blocked_address',
  'sign_in_wall',
  'off_site_redirect',
]);

/** Maps an unsuccessful watch read stop reason + full-page challenge scan to site backoff classification. */
export function watchCheckFailure(
  result: { readonly reason?: string },
  page: Page,
): Extract<GenericWatchCheckRead, { readonly status: 'blocked' | 'failed' | 'site_busy' }> {
  if (result.reason === 'site_busy') return { status: 'site_busy' };
  const blocked =
    (result.reason !== undefined && BLOCKING_STOPS.has(result.reason)) || hasBrowserChallenge(observedPageText(page));
  return {
    status: blocked ? 'blocked' : 'failed',
    ...(result.reason === 'off_site_redirect' ? { reason: 'off_site_redirect' } : {}),
  };
}

function watchAddress(page: Page, site: string): string | undefined {
  const address = browserPageReplayUrl(page);
  return address && registrableDomain(address) === site ? address : undefined;
}

async function navigateSignedOutPinned(
  page: Page,
  site: string,
  address: string,
  consentCookies: readonly WatchConsentCookie[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: 'off_site_redirect' | 'challenge' | 'failed' }
> {
  if (consentCookies.length > 0) {
    await page
      .context()
      .addCookies(consentCookies.map((cookie) => ({ ...cookie, httpOnly: false })))
      .catch(() => undefined);
  }
  let offSiteBlocked = false;
  const guard = await ensureLeanNavigationGuard(page);
  try {
    await guard.runWithPolicy(
      {
        async beforeNavigate(url) {
          if (url.protocol !== 'https:' || registrableSite(url.href) !== site) {
            offSiteBlocked = true;
            return 'deny';
          }
          return 'allow';
        },
      },
      async () => {
        await page.goto(address, {
          waitUntil: 'domcontentloaded',
          timeout: Math.max(1_000, Math.min(20_000, timeoutMs)),
        });
      },
    );
  } catch (error) {
    if (offSiteBlocked) return { ok: false, reason: 'off_site_redirect' };
    if (error instanceof Error) return { ok: false, reason: 'failed' };
    throw error;
  }
  await waitForStableDom(page, { quietMs: 100, capMs: 600, signal }).catch(() => undefined);
  const landed = page.url();
  if (!landed.startsWith('https://') || registrableSite(landed) !== site) {
    return { ok: false, reason: 'off_site_redirect' };
  }
  const pageText = await page
    .locator('body')
    .innerText({ timeout: 1_500 })
    .catch(() => observedPageText(page));
  if (hasBrowserChallenge(pageText) || hasBrowserChallenge(observedPageText(page))) {
    return { ok: false, reason: 'challenge' };
  }
  return { ok: true };
}

export type GenericWatchSetupResult =
  | {
      readonly status: 'ready';
      readonly address: string;
      readonly playwrightVersion: string;
      readonly schemaOffer: StructuredOfferSnapshot | null;
      readonly region?: { readonly locator: WatchRegionLocator; readonly text: string };
      readonly consentCookies: readonly WatchConsentCookie[];
    }
  | {
      readonly status: 'refused';
      readonly reason:
        | 'stale_ref'
        | 'region_required'
        | 'region_unmarkable'
        | 'region_too_large'
        | 'not_at_address'
        | 'site_busy'
        | 'challenge'
        | 'off_site_redirect';
    };

/**
 * Prepares a generic availability watch during `watch_page(create)` or `watch_page(rearm)`:
 * - Captures structural ARIA region locator (if a `region` ref was passed) and non-auth consent cookies from the live page.
 * - Verifies signed-out replay on an ephemeral `guest` page with consent cookies injected and strict site pinning.
 * - Extracts Schema.org JSON-LD / OpenGraph availability + filtered region baseline + current Playwright version.
 */
export async function prepareGenericWatchSetup(
  context: BrowserExecutionContext,
  input: {
    readonly site: string;
    readonly requestedUrl: string;
    readonly region?: BrowserRef;
    readonly ignoreText: readonly string[];
    readonly subtractiveSelectors: readonly string[];
  },
): Promise<GenericWatchSetupResult> {
  await context.assertActive();
  const db = context.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'refused', reason: 'site_busy' };
  if (await credentialSiteHeldByOther(context.job.id, input.site)) return { status: 'refused', reason: 'site_busy' };

  const livePage = await context.page().catch(() => undefined);
  let capturedLocator: WatchRegionLocator | undefined;
  let liveSeenText: string | undefined;
  let consentCookies: WatchConsentCookie[] = [];
  let address = input.requestedUrl;

  if (livePage && !livePage.isClosed()) {
    const liveAddress = watchAddress(livePage, input.site);
    if (liveAddress) {
      consentCookies = await extractNonAuthConsentCookies(livePage, input.site);
      if (input.region) address = liveAddress;
    }
  }

  if (input.region) {
    if (!livePage || livePage.isClosed()) return { status: 'refused', reason: 'stale_ref' };
    let pinned;
    try {
      pinned = await pinBrowserRefs(livePage, [input.region]);
    } catch (error) {
      if (error instanceof BrowserRefError) return { status: 'refused', reason: 'stale_ref' };
      throw error;
    }
    try {
      const target = pinned.get(input.region.ref);
      capturedLocator = target ? await captureWatchRegionLocator(livePage, target) : undefined;
      liveSeenText = capturedLocator
        ? await readWatchRegionText(livePage, capturedLocator, {
            ignoreText: input.ignoreText,
            subtractiveSelectors: input.subtractiveSelectors,
          })
        : undefined;
      await context.assertActive();
    } finally {
      await disposeBrowserRefs(pinned);
    }
    if (!capturedLocator || liveSeenText === undefined) {
      return { status: 'refused', reason: 'region_unmarkable' };
    }
    if (liveSeenText.length > WATCH_REGION_TEXT_LIMIT) {
      return { status: 'refused', reason: 'region_too_large' };
    }
    const replay = watchAddress(livePage, input.site);
    if (!replay) return { status: 'refused', reason: 'not_at_address' };
    address = replay;
  }

  const lease = await new SiteLeaseStore(db).acquire(context.job.id, address);
  await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:watch-setup`);
  if (!lease.acquired) return { status: 'refused', reason: 'site_busy' };

  const playwrightVersion = currentPlaywrightVersion();
  return withSignedOutBrowserPage(await context.runtime.connection(), async (signedOut) => {
    await context.assertActive();
    const nav = await navigateSignedOutPinned(
      signedOut,
      input.site,
      address,
      consentCookies,
      context.remaining(),
      context.signal,
    );
    if (!nav.ok) {
      return {
        status: 'refused' as const,
        reason: nav.reason === 'challenge' || nav.reason === 'off_site_redirect' ? nav.reason : 'not_at_address',
      };
    }
    const schemaOffer = await extractStructuredAvailability(signedOut);
    if (capturedLocator) {
      const signedOutText = await readWatchRegionText(signedOut, capturedLocator, {
        ignoreText: input.ignoreText,
        subtractiveSelectors: input.subtractiveSelectors,
      });
      await context.assertActive();
      if (signedOutText === undefined) return { status: 'refused' as const, reason: 'not_at_address' };
      if (signedOutText.length > WATCH_REGION_TEXT_LIMIT) {
        return { status: 'refused' as const, reason: 'region_too_large' };
      }
      return {
        status: 'ready' as const,
        address,
        playwrightVersion,
        schemaOffer,
        region: {
          locator: { ...capturedLocator, frameUrl: canonicalWatchFrameUrl(signedOut.url()) },
          text: signedOutText,
        },
        consentCookies,
      };
    }
    if (!schemaOffer) {
      return { status: 'refused' as const, reason: 'region_required' };
    }
    return {
      status: 'ready' as const,
      address,
      playwrightVersion,
      schemaOffer,
      consentCookies,
    };
  });
}

/**
 * Refreshes a watch's baseline during `watch_page(rearm)` when no new region ref is provided,
 * loading the watch's pinned public URL signed out with its stored consent cookies and existing region locator.
 */
export async function refreshWatchBaseline(
  context: BrowserExecutionContext,
  input: {
    readonly site: string;
    readonly address: string;
    readonly region?: WatchRegionLocator;
    readonly consentCookies: readonly WatchConsentCookie[];
    readonly ignoreText: readonly string[];
    readonly subtractiveSelectors: readonly string[];
  },
): Promise<GenericWatchSetupResult> {
  await context.assertActive();
  const db = context.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'refused', reason: 'site_busy' };
  if (await credentialSiteHeldByOther(context.job.id, input.site)) return { status: 'refused', reason: 'site_busy' };

  const playwrightVersion = currentPlaywrightVersion();
  return withSignedOutBrowserPage(await context.runtime.connection(), async (signedOut) => {
    await context.assertActive();
    const nav = await navigateSignedOutPinned(
      signedOut,
      input.site,
      input.address,
      input.consentCookies,
      context.remaining(),
      context.signal,
    );
    if (!nav.ok) {
      return {
        status: 'refused' as const,
        reason: nav.reason === 'challenge' || nav.reason === 'off_site_redirect' ? nav.reason : 'not_at_address',
      };
    }
    const schemaOffer = await extractStructuredAvailability(signedOut);
    if (input.region) {
      const signedOutText = await readWatchRegionText(signedOut, input.region, {
        ignoreText: input.ignoreText,
        subtractiveSelectors: input.subtractiveSelectors,
      });
      await context.assertActive();
      if (signedOutText === undefined) return { status: 'refused' as const, reason: 'not_at_address' };
      return {
        status: 'ready' as const,
        address: input.address,
        playwrightVersion,
        schemaOffer,
        region: {
          locator: { ...input.region, frameUrl: canonicalWatchFrameUrl(signedOut.url()) },
          text: signedOutText,
        },
        consentCookies: input.consentCookies,
      };
    }
    return {
      status: 'ready' as const,
      address: input.address,
      playwrightVersion,
      schemaOffer,
      consentCookies: input.consentCookies,
    };
  });
}

/**
 * Zero-LLM steady-state watch check executed in an ephemeral signed-out `guest` page:
 * injects isolated non-auth consent cookies, enforces site pinning, checks Schema.org JSON-LD / OpenGraph first,
 * then diffs the targeted structural ARIA region with `ignoreText` and `subtractiveSelectors`.
 */
export async function runBrowserWatchCheck(
  queue: BrowserQueue,
  input: BrowserWatchCheckInput,
  signal: AbortSignal,
): Promise<GenericWatchCheckRead> {
  const db = queue.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'site_busy' };
  if (await credentialSiteHeldByOther(input.jobId, input.site)) return { status: 'site_busy' };
  const initial = await db.get<SiteLease>('SELECT * FROM gws_ea_browser_site_leases WHERE site = ?', input.site);
  if (initial && initial.job_id !== input.jobId) return { status: 'site_busy' };

  const locked = await queue.tryWithJobLocks([input.jobId], () =>
    queue.runtime.withActivity(async (): Promise<GenericWatchCheckRead> => {
      const errand = (await db.hasTable('gws_ea_browser_errands'))
        ? await db.get<{ id: string; browser_session_id: string | null; controller: string }>(
            'SELECT id, browser_session_id, controller FROM gws_ea_browser_errands WHERE id = ?',
            input.jobId,
          )
        : undefined;
      const job = !errand ? await queue.store.getJob(input.jobId) : undefined;
      const sessionId = errand?.browser_session_id ?? job?.browser_session_id ?? undefined;
      const session = sessionId ? await getSession(sessionId) : undefined;
      const liveErrand = errand
        ? errand.controller !== 'completed' && errand.controller !== 'cancelled'
        : Boolean(job && !job.cancelled);
      if (!liveErrand || !session || session.status !== 'active') return { status: 'failed' };

      const operation = new BrowserOperation(Date.now() + 90_000, undefined, signal);
      let temporaryLease = false;
      const assertActive = async (): Promise<void> => {
        operation.assertActive();
        const check = await db.get<{ finished_at: string | null }>(
          'SELECT finished_at FROM gws_ea_browser_watch_checks WHERE id = ?',
          input.id,
        );
        if (!check || check.finished_at || !(await browserAvailability()).available) {
          throw new Error('Watch check is no longer active');
        }
        operation.assertActive();
      };

      try {
        await assertActive();
        const lease = await db.get<SiteLease>('SELECT * FROM gws_ea_browser_site_leases WHERE site = ?', input.site);
        if (!lease) {
          const acquired = await queue.leases.acquire(input.jobId, input.address);
          if (!acquired.acquired) return { status: 'site_busy' };
          temporaryLease = true;
        } else if (lease.job_id !== input.jobId) {
          return { status: 'site_busy' };
        }

        const outcome = await operation.run<GenericWatchCheckRead>(async () =>
          withSignedOutBrowserPage(await queue.runtime.connection(), async (signedOut) => {
            operation.ownPage(signedOut);
            await assertActive();
            const nav = await navigateSignedOutPinned(
              signedOut,
              input.site,
              input.address,
              input.consentCookies,
              operation.remaining(),
              operation.signal,
            );
            if (!nav.ok) {
              if (nav.reason === 'off_site_redirect') return { status: 'blocked', reason: 'off_site_redirect' };
              if (nav.reason === 'challenge') return { status: 'blocked', reason: 'challenge' };
              return { status: 'failed' };
            }
            const schemaOffer = await extractStructuredAvailability(signedOut);
            let regionText: string | null = null;
            let regionMissingReason: 'region_not_found' | 'route_changed' | undefined;
            if (input.region) {
              const read = await readWatchRegionText(signedOut, input.region, {
                ignoreText: input.ignoreText,
                subtractiveSelectors: input.subtractiveSelectors,
              });
              if (read !== undefined) {
                regionText = read;
              } else {
                regionMissingReason =
                  canonicalWatchFrameUrl(signedOut.url()) === input.region.frameUrl
                    ? 'region_not_found'
                    : 'route_changed';
              }
            }
            await assertActive();
            return {
              status: 'checked',
              playwrightVersion: currentPlaywrightVersion(),
              schemaOffer,
              regionText,
              ...(regionMissingReason ? { regionMissingReason } : {}),
            };
          }),
        );
        return 'value' in outcome ? outcome.value : { status: 'failed' };
        // eslint-disable-next-line no-catch-all/no-catch-all -- every unexpected check failure maps to failed for site backoff
      } catch {
        return { status: 'failed' };
      } finally {
        await operation.finish();
        if (temporaryLease) {
          await queue.wakeWaiters(await queue.leases.release(input.jobId, input.site), `watch-check-${input.id}`);
        }
      }
    }),
  );
  return locked.acquired ? locked.value : { status: 'site_busy' };
}
