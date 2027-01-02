import type { ElementHandle, Frame, Locator, Page } from 'playwright-core';

import type { DbDriver } from '../../db/driver.js';
import { getSession } from '../../db/sessions.js';
import type { BrowserExecutionContext } from './actions.js';
import { browserAvailability } from './availability.js';
import { addressFields, personalDataStop } from './disclosures.js';
import type { BrowserIdentityContext } from './errands.js';
import { credentialSiteHeldByOther, hasActiveTakeoverOnSite, SiteLeaseStore, type SiteLease } from './leases.js';
import { registrableDomain } from './login-store.js';
import { blocksManagedLogins } from './management-url-policy.js';
import { ensureLeanNavigationGuard, registrableSite } from './navigation-guard.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  hasBrowserChallenge,
  invalidateBrowserRefs,
  observedPageText,
  pinBrowserRefs,
  redactAriaText,
  type BrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { BrowserOperation } from './operation.js';
import { browserPageReplayUrl, collectSecretFields, redactPageText } from './page-privacy.js';
import type { BrowserQueue } from './queue.js';
import type { BrowserWatchCheckInput } from './scheduler.js';
import { withSignedOutBrowserPage } from './signed-out.js';
import { escapeRegExp } from './submission-hold.js';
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
import { watchMessage } from './watch-wording.js';
import { givenAddressStop } from './web-address.js';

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

export function normalizeWatchRegion(snapshot: string, ignoreText: readonly string[] = []): string {
  const customSpans = ignoreText
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => new RegExp(`(?:\\s*${SEPARATOR})?\\s*(?:${escapeRegExp(entry)})`, 'giu'));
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

export function sameWatchAddress(left: string, right: string): boolean {
  const normalize = (raw: string): string => (URL.canParse(raw) ? new URL(raw).href : raw.trim());
  return normalize(left) === normalize(right);
}

type PlaywrightAriaRole = Parameters<Page['getByRole']>[0];

interface RawExtractedOffer {
  readonly availability: string | null;
  readonly price: string | null;
  readonly currency: string | null;
  readonly url: string | null;
  readonly parentUrl: string | null;
  readonly id: string | null;
  readonly name: string | null;
  readonly starts: string | null;
  readonly ends: string | null;
  readonly category: string | null;
}

type RawStructuredExtraction =
  | { readonly kind: 'ld'; readonly offers: readonly RawExtractedOffer[] }
  | { readonly kind: 'og'; readonly offer: StructuredOfferSnapshot };

function canonicalOfferRecord(offer: RawExtractedOffer): string {
  const record: Record<string, string> = {};
  if (offer.id !== null) record.id = offer.id;
  if (offer.name !== null) record.name = offer.name;
  if (offer.starts !== null) record.starts = offer.starts;
  if (offer.ends !== null) record.ends = offer.ends;
  if (offer.category !== null) record.category = offer.category;
  const offerUrl = offer.url ?? offer.parentUrl;
  if (offerUrl !== null) record.url = offerUrl;
  if (offer.price !== null) record.price = offer.price;
  if (offer.currency !== null) record.currency = offer.currency;
  if (offer.availability !== null) record.availability = offer.availability;
  return JSON.stringify(record);
}

export async function extractStructuredAvailability(page: Page): Promise<StructuredOfferSnapshot | null> {
  const raw = await page
    .evaluate<RawStructuredExtraction | null>(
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
        const parsedDocs = [];
        const scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (const script of scripts) {
          const text = script.textContent;
          if (!text || !text.trim()) continue;
          try {
            parsedDocs.push(JSON.parse(text));
          } catch {}
        }
        const OFFER_TEXT_KEYS = [
          'price',
          'lowPrice',
          'highPrice',
          'priceCurrency',
          'url',
          'sku',
          'identifier',
          'gtin',
          'mpn',
          'name',
          'availabilityStarts',
          'validFrom',
          'startDate',
          'availabilityEnds',
          'validThrough',
          'endDate',
          'category',
        ];
        const mergeNodeById = (existing, incoming) => {
          const merged = { ...existing };
          if (incoming['@type'] !== undefined) {
            if (merged['@type'] === undefined) {
              merged['@type'] = incoming['@type'];
            } else {
              const existingTypes = Array.isArray(merged['@type']) ? merged['@type'] : [merged['@type']];
              const incomingTypes = Array.isArray(incoming['@type']) ? incoming['@type'] : [incoming['@type']];
              const combined = [...existingTypes];
              for (const t of incomingTypes) {
                if (!combined.includes(t)) combined.push(t);
              }
              merged['@type'] = combined.length === 1 ? combined[0] : combined;
            }
          }
          if (normalizeAvailability(merged.availability) === null && normalizeAvailability(incoming.availability) !== null) {
            merged.availability = incoming.availability;
          }
          for (const key of OFFER_TEXT_KEYS) {
            if (asText(merged[key]) === null && asText(incoming[key]) !== null) {
              merged[key] = incoming[key];
            }
          }
          if (incoming.itemOffered && typeof incoming.itemOffered === 'object' && !Array.isArray(incoming.itemOffered)) {
            if (!merged.itemOffered || typeof merged.itemOffered !== 'object' || Array.isArray(merged.itemOffered)) {
              merged.itemOffered = { ...incoming.itemOffered };
            } else {
              const nextItem = { ...merged.itemOffered };
              for (const [k, v] of Object.entries(incoming.itemOffered)) {
                if (asText(nextItem[k]) === null && asText(v) !== null) nextItem[k] = v;
              }
              merged.itemOffered = nextItem;
            }
          }
          if (incoming.offers) {
            if (!merged.offers) {
              merged.offers = incoming.offers;
            } else {
              const existingList = Array.isArray(merged.offers) ? merged.offers : [merged.offers];
              const incomingList = Array.isArray(incoming.offers) ? incoming.offers : [incoming.offers];
              const existingOfferIds = new Set(
                existingList
                  .map((item) =>
                    item && typeof item === 'object' && !Array.isArray(item) ? asText(item['@id']) : null,
                  )
                  .filter(Boolean),
              );
              const combined = [...existingList];
              for (const item of incomingList) {
                const itemId =
                  item && typeof item === 'object' && !Array.isArray(item) ? asText(item['@id']) : null;
                if (itemId && existingOfferIds.has(itemId)) continue;
                if (itemId) existingOfferIds.add(itemId);
                combined.push(item);
              }
              merged.offers = combined;
            }
          }
          return merged;
        };
        const nodesById = new Map();
        const indexIds = (node, depth) => {
          if (!node || depth > 8) return;
          if (Array.isArray(node)) {
            for (const item of node) indexIds(item, depth + 1);
            return;
          }
          if (typeof node !== 'object') return;
          const id = asText(node['@id']);
          if (id && Object.keys(node).some((key) => key !== '@id')) {
            const existing = nodesById.get(id);
            nodesById.set(id, existing ? mergeNodeById(existing, node) : { ...node });
          }
          if (Array.isArray(node['@graph'])) indexIds(node['@graph'], depth + 1);
          if (node.offers) indexIds(node.offers, depth + 1);
        };
        for (const doc of parsedDocs) indexIds(doc, 0);

        const referencedOfferNodes = new Set();
        const referencedOfferIds = new Set();
        const markReferencedOffers = (node, depth) => {
          if (!node || depth > 8) return;
          if (Array.isArray(node)) {
            for (const item of node) markReferencedOffers(item, depth + 1);
            return;
          }
          if (typeof node !== 'object') return;
          if (Array.isArray(node['@graph'])) markReferencedOffers(node['@graph'], depth + 1);
          if (node.offers && depth < 8) {
            const parentId = asText(node['@id']);
            const list = Array.isArray(node.offers) ? node.offers : [node.offers];
            for (const entry of list) {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
              const refId = asText(entry['@id']);
              if (refId && refId !== parentId) {
                const resolved = nodesById.get(refId);
                if (resolved) {
                  referencedOfferIds.add(refId);
                  referencedOfferNodes.add(resolved);
                }
              }
              markReferencedOffers(entry, depth + 1);
            }
          }
        };
        for (const doc of parsedDocs) markReferencedOffers(doc, 0);

        const offers = [];
        const collectOffer = (offer, parent, depth, seen) => {
          if (!offer || typeof offer !== 'object' || Array.isArray(offer) || depth > 8) return;
          const refId = asText(offer['@id']);
          const resolved = refId ? nodesById.get(refId) : undefined;
          const effective = resolved ?? offer;
          if (seen.has(offer) || seen.has(effective)) return;
          const nextSeen = new Set(seen);
          nextSeen.add(offer);
          nextSeen.add(effective);
          const ownAvailability = normalizeAvailability(effective.availability);
          const ownPrice = asText(effective.price ?? effective.lowPrice ?? effective.highPrice);
          if (!effective.offers && !ownAvailability && !ownPrice) return;
          if (effective.offers && depth < 8) {
            const nested = Array.isArray(effective.offers) ? effective.offers : [effective.offers];
            const before = offers.length;
            const mergedParent = parent ? { ...parent, ...effective } : effective;
            for (const entry of nested) collectOffer(entry, mergedParent, depth + 1, nextSeen);
            if (offers.length > before) return;
          }
          if (!ownAvailability && !ownPrice) return;
          const availability = ownAvailability ?? normalizeAvailability(parent?.availability);
          const price = ownPrice;
          const currency = asText(effective.priceCurrency ?? parent?.priceCurrency);
          const url = asText(effective.url);
          const itemOffered =
            effective.itemOffered && typeof effective.itemOffered === 'object' && !Array.isArray(effective.itemOffered)
              ? effective.itemOffered
              : null;
          const id = asText(
            effective['@id'] ??
              effective.sku ??
              effective.identifier ??
              effective.gtin ??
              effective.mpn ??
              itemOffered?.['@id'] ??
              itemOffered?.sku ??
              parent?.['@id'] ??
              parent?.sku ??
              parent?.identifier,
          );
          const name = asText(effective.name ?? itemOffered?.name ?? parent?.name);
          const starts = asText(
            effective.availabilityStarts ?? effective.validFrom ?? itemOffered?.startDate ?? parent?.startDate,
          );
          const ends = asText(
            effective.availabilityEnds ?? effective.validThrough ?? itemOffered?.endDate ?? parent?.endDate,
          );
          const category = asText(effective.category);
          const parentUrl = asText(itemOffered?.url ?? parent?.url);
          offers.push({ availability, price, currency, url, parentUrl, id, name, starts, ends, category });
        };
        const visitedNodeIds = new Set();
        const visit = (node, depth, ignoreReferenced) => {
          if (!node || depth > 8) return;
          if (Array.isArray(node)) {
            for (const item of node) visit(item, depth + 1, ignoreReferenced);
            return;
          }
          if (typeof node !== 'object') return;
          if (Array.isArray(node['@graph'])) visit(node['@graph'], depth + 1, ignoreReferenced);
          const nodeId = asText(node['@id']);
          if (!ignoreReferenced && (referencedOfferNodes.has(node) || (nodeId && referencedOfferIds.has(nodeId)))) {
            return;
          }
          const target = nodeId && nodesById.has(nodeId) ? nodesById.get(nodeId) : node;
          if (nodeId && nodesById.has(nodeId)) {
            if (visitedNodeIds.has(nodeId)) return;
            visitedNodeIds.add(nodeId);
          }
          if (target.offers) {
            const list = Array.isArray(target.offers) ? target.offers : [target.offers];
            for (const entry of list) collectOffer(entry, target, depth + 1, new Set());
          } else if (hasInterestingType(target) && (target.availability !== undefined || target.price !== undefined)) {
            collectOffer(target, null, depth + 1, new Set());
          }
        };
        for (const doc of parsedDocs) visit(doc, 0, false);
        if (offers.length === 0) {
          for (const doc of parsedDocs) visit(doc, 0, true);
        }
        if (offers.length > 0) return { kind: 'ld', offers };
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
          return { kind: 'og', offer: { availability: ogAvail, price: ogPrice, currency: ogCurrency, url: ogUrl } };
        }
        return null;
      })()`,
    )
    .catch(() => null);

  if (!raw) return null;
  const redact = (value: string | null): string | null => (value === null ? null : redactPageText(page, value));
  if (raw.kind === 'og') {
    return {
      availability: redact(raw.offer.availability),
      price: redact(raw.offer.price),
      currency: redact(raw.offer.currency),
      url: redact(raw.offer.url),
    };
  }
  const redactedOffers: RawExtractedOffer[] = raw.offers.map((offer) => ({
    availability: redact(offer.availability),
    price: redact(offer.price),
    currency: redact(offer.currency),
    url: redact(offer.url),
    parentUrl: redact(offer.parentUrl),
    id: redact(offer.id),
    name: redact(offer.name),
    starts: redact(offer.starts),
    ends: redact(offer.ends),
    category: redact(offer.category),
  }));
  if (redactedOffers.length === 1) {
    const only = redactedOffers[0];
    return {
      availability: only.availability,
      price: only.price,
      currency: only.currency,
      url: only.url,
    };
  }
  const sorted = redactedOffers
    .map((offer) => ({ offer, record: canonicalOfferRecord(offer) }))
    .sort((left, right) => (left.record < right.record ? -1 : left.record > right.record ? 1 : 0));
  const representative = sorted.find((entry) => entry.offer.price !== null)?.offer ?? sorted[0].offer;
  return {
    availability: `[${sorted.map((entry) => entry.record).join(',')}]`,
    price: representative.price,
    currency: representative.currency,
    url: representative.url,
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
  const targetName = accessibleName(el);
  const targetRole = implicitRole(el, targetName);
  if (!targetRole) return null;

  const landmarks = [];
  let parent = el.parentElement;
  let depth = 1;
  while (parent) {
    const pName = accessibleName(parent);
    const pRole = implicitRole(parent, pName);
    if (pRole && LANDMARK_ROLES.has(pRole)) {
      landmarks.unshift({ role: pRole, ...(pName ? { name: pName } : {}), depth });
    }
    parent = parent.parentElement;
    depth += 1;
  }

  return { role: targetRole, ...(targetName ? { name: targetName } : {}), landmarks };
}`;

interface CapturedWatchRegionCandidate {
  readonly role: string;
  readonly name?: string;
  readonly landmarks: readonly { readonly role: string; readonly name?: string; readonly depth: number }[];
}

const CAPTURE_WATCH_REGION_FN = new Function('el', `return (${CAPTURE_WATCH_REGION_EXPR})(el);`) as (
  el: unknown,
) => CapturedWatchRegionCandidate | null;

const INDEX_OF_ELEMENT_FN = new Function('elements', 'pinnedEl', 'return elements.indexOf(pinnedEl);') as (
  elements: unknown[],
  pinnedEl: unknown,
) => number;

const INDEX_OF_ANCESTOR_FN = new Function(
  'elements',
  'arg',
  `
  let anc = arg.pinnedEl;
  for (let i = 0; i < arg.depth && anc; i += 1) anc = anc.parentElement;
  return anc ? elements.indexOf(anc) : -1;
`,
) as (elements: unknown[], arg: { pinnedEl: unknown; depth: number }) => number;

const SAME_ELEMENT_FN = new Function('a', 'b', 'return a === b;') as (a: unknown, b: unknown) => boolean;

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

export type WatchRegionLocatorWithFrame = WatchRegionLocator & {
  readonly mainFrame?: boolean;
};

function watchLocatorMainFrame(locator: WatchRegionLocatorWithFrame): boolean | undefined {
  return typeof locator.mainFrame === 'boolean' ? locator.mainFrame : undefined;
}

export async function captureWatchRegionLocator(
  page: Page,
  target: PinnedBrowserRef,
): Promise<WatchRegionLocatorWithFrame | undefined> {
  const frameUrl = canonicalWatchFrameUrl(target.frame.url());
  const mainFrame = target.frame === page.mainFrame();
  const extracted = await target.element.evaluate(CAPTURE_WATCH_REGION_FN).catch(() => null);
  if (!extracted) return undefined;

  let scope: Frame | Locator = target.frame;
  const landmarks: WatchRegionStep[] = [];
  for (const anc of extracted.landmarks) {
    const matches: Locator = scope.getByRole(
      anc.role as PlaywrightAriaRole,
      anc.name ? { name: anc.name, exact: true } : undefined,
    );
    const ancNth = await matches
      .evaluateAll(INDEX_OF_ANCESTOR_FN, { pinnedEl: target.element, depth: anc.depth })
      .catch(() => -1);
    if (ancNth >= 0) {
      landmarks.push({ role: anc.role, ...(anc.name ? { name: anc.name } : {}), nth: ancNth });
      scope = matches.nth(ancNth);
    }
  }

  const targetMatches = scope.getByRole(
    extracted.role as PlaywrightAriaRole,
    extracted.name ? { name: extracted.name, exact: true } : undefined,
  );
  const nth = await targetMatches.evaluateAll(INDEX_OF_ELEMENT_FN, target.element).catch(() => -1);
  if (nth < 0) return undefined;

  const candidate: WatchRegionLocatorWithFrame = {
    frameUrl,
    mainFrame,
    role: extracted.role,
    ...(extracted.name ? { name: extracted.name } : {}),
    nth,
    landmarks,
  };
  const verified = await locateWatchRegion(page, candidate);
  if (!verified) return undefined;
  const resolvedHandle = await verified.elementHandle({ timeout: 1_500 }).catch(() => null);
  if (!resolvedHandle) return undefined;
  try {
    const same = await target.element.evaluate(SAME_ELEMENT_FN, resolvedHandle).catch(() => false);
    return same ? candidate : undefined;
  } finally {
    await resolvedHandle.dispose().catch(() => undefined);
  }
}

function findWatchFrame(
  page: Page,
  frameUrl: string,
  mainFrame?: boolean,
  options: { readonly allowMainFrameFallback?: boolean } = {},
): Frame | undefined {
  if (mainFrame === true) {
    const main = page.mainFrame();
    if (main.isDetached()) return undefined;
    if (options.allowMainFrameFallback) return main;
    return canonicalWatchFrameUrl(main.url()) === frameUrl ? main : undefined;
  }
  const frames = page.frames();
  return frames.find(
    (frame) =>
      !frame.isDetached() &&
      (mainFrame !== false || frame !== page.mainFrame()) &&
      canonicalWatchFrameUrl(frame.url()) === frameUrl,
  );
}

async function locateWatchRegionInFrame(
  page: Page,
  locator: WatchRegionLocatorWithFrame,
  options: { readonly allowMainFrameFallback?: boolean } = {},
): Promise<{ readonly target: Locator; readonly frame: Frame } | undefined> {
  const frame = findWatchFrame(page, locator.frameUrl, watchLocatorMainFrame(locator), options);
  if (!frame || frame.isDetached()) return undefined;
  let scope: Frame | Locator = frame;
  for (const step of locator.landmarks) {
    const next = scope
      .getByRole(step.role as PlaywrightAriaRole, step.name ? { name: step.name, exact: true } : undefined)
      .nth(step.nth);
    const count = await next.count().catch(() => 0);
    if (count === 0) return undefined;
    scope = next;
  }
  const target = scope
    .getByRole(locator.role as PlaywrightAriaRole, locator.name ? { name: locator.name, exact: true } : undefined)
    .nth(locator.nth);
  const count = await target.count().catch(() => 0);
  return count > 0 ? { target, frame } : undefined;
}

export async function locateWatchRegion(
  page: Page,
  locator: WatchRegionLocatorWithFrame,
  options: { readonly allowMainFrameFallback?: boolean } = {},
): Promise<Locator | undefined> {
  return (await locateWatchRegionInFrame(page, locator, options))?.target;
}

async function readWatchRegionWithFrame(
  page: Page,
  locator: WatchRegionLocatorWithFrame,
  options: {
    readonly ignoreText?: readonly string[];
    readonly subtractiveSelectors?: readonly string[];
    readonly allowMainFrameFallback?: boolean;
  } = {},
): Promise<{ readonly text: string; readonly frameUrl: string } | undefined> {
  await collectSecretFields(page);
  const located = await locateWatchRegionInFrame(page, locator, {
    allowMainFrameFallback: options.allowMainFrameFallback,
  });
  if (!located) return undefined;
  const { target, frame } = located;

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
    const resolvedFrameUrl = canonicalWatchFrameUrl(frame.url());
    if (
      !options.allowMainFrameFallback &&
      watchLocatorMainFrame(locator) === true &&
      resolvedFrameUrl !== locator.frameUrl
    ) {
      return undefined;
    }
    return {
      text: normalizeWatchRegion(redactAriaText(page, rawSnapshot), options.ignoreText),
      frameUrl: resolvedFrameUrl,
    };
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

export async function readWatchRegionText(
  page: Page,
  locator: WatchRegionLocatorWithFrame,
  options: {
    readonly ignoreText?: readonly string[];
    readonly subtractiveSelectors?: readonly string[];
    readonly allowMainFrameFallback?: boolean;
  } = {},
): Promise<string | undefined> {
  return (await readWatchRegionWithFrame(page, locator, options))?.text;
}

const CONSENT_COOKIE_NAME =
  /(?:consent|cookie|gdpr|ccpa|optanon|onetrust|cookiebot|cookieyes|cmplz|complianz|didomi|quantcast|euconsent|usprivacy|iubenda|borlabs|termly|civic|banner|notice|accept|dismiss|cmp)/iu;
const AUTH_OR_SENSITIVE_COOKIE_NAME =
  /(?:sess|session|auth|token|jwt|sid|csrf|xsrf|login|logged|user|account|uid|pass|secret|key|oauth|sso|id_token|access|refresh|cart|basket|checkout)/iu;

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
  return address && address.startsWith('https://') && registrableSite(address) === site ? address : undefined;
}

async function watchAddressPolicyStop(
  db: DbDriver,
  jobId: string,
  address: string,
): Promise<Extract<GenericWatchSetupResult, { readonly status: 'refused' }> | undefined> {
  if (await blocksManagedLogins(address)) {
    return { status: 'refused', reason: 'blocked_address', message: watchMessage('siteBlocked') };
  }
  const urlAddressStop = await givenAddressStop(addressFields(address));
  if (urlAddressStop) {
    return { status: 'refused', reason: urlAddressStop, message: watchMessage('sitePersonalData') };
  }
  const urlPrivacyStop = await personalDataStop(db, jobId, [{ kind: 'navigate', url: address }], new Map());
  if (urlPrivacyStop) {
    return { status: 'refused', reason: 'personal_data', message: watchMessage('sitePersonalData') };
  }
  return undefined;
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
      readonly region?: { readonly locator: WatchRegionLocatorWithFrame; readonly text: string };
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
        | 'off_site_redirect'
        | 'blocked_address'
        | 'alias_unavailable'
        | 'personal_data'
        | 'address_changed';
      readonly message?: string;
    };

async function readSignedOutWatchBaseline(
  context: BrowserExecutionContext,
  input: {
    readonly site: string;
    readonly address: string;
    readonly pinnedAddress?: string;
    readonly region?: WatchRegionLocatorWithFrame;
    readonly expectedRegionText?: string;
    readonly consentCookies: readonly WatchConsentCookie[];
    readonly ignoreText: readonly string[];
    readonly subtractiveSelectors: readonly string[];
    readonly enforceRegionLimit?: boolean;
    readonly requireRegionOrSchema?: boolean;
  },
): Promise<GenericWatchSetupResult> {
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
    if (input.pinnedAddress && !sameWatchAddress(input.pinnedAddress, signedOut.url())) {
      return { status: 'refused' as const, reason: 'address_changed', message: watchMessage('addressChanged') };
    }
    const schemaOffer = await extractStructuredAvailability(signedOut);
    if (input.pinnedAddress && !sameWatchAddress(input.pinnedAddress, signedOut.url())) {
      return { status: 'refused' as const, reason: 'address_changed', message: watchMessage('addressChanged') };
    }
    if (input.region) {
      const signedOutRead = await readWatchRegionWithFrame(signedOut, input.region, {
        ignoreText: input.ignoreText,
        subtractiveSelectors: input.subtractiveSelectors,
        allowMainFrameFallback: !input.pinnedAddress,
      });
      await context.assertActive();
      if (input.pinnedAddress && !sameWatchAddress(input.pinnedAddress, signedOut.url())) {
        return { status: 'refused' as const, reason: 'address_changed', message: watchMessage('addressChanged') };
      }
      if (signedOutRead === undefined) return { status: 'refused' as const, reason: 'not_at_address' };
      if (
        input.pinnedAddress &&
        watchLocatorMainFrame(input.region) === true &&
        signedOutRead.frameUrl !== canonicalWatchFrameUrl(input.pinnedAddress)
      ) {
        return { status: 'refused' as const, reason: 'address_changed', message: watchMessage('addressChanged') };
      }
      if (input.expectedRegionText !== undefined && signedOutRead.text !== input.expectedRegionText) {
        return { status: 'refused' as const, reason: 'not_at_address' };
      }
      if (input.enforceRegionLimit && signedOutRead.text.length > WATCH_REGION_TEXT_LIMIT) {
        return { status: 'refused' as const, reason: 'region_too_large' };
      }
      return {
        status: 'ready' as const,
        address: input.address,
        playwrightVersion,
        schemaOffer,
        region: {
          locator: { ...input.region, frameUrl: signedOutRead.frameUrl },
          text: signedOutRead.text,
        },
        consentCookies: input.consentCookies,
      };
    }
    if (input.requireRegionOrSchema && !schemaOffer) {
      return { status: 'refused' as const, reason: 'region_required' };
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

export async function prepareGenericWatchSetup(
  context: BrowserExecutionContext,
  input: {
    readonly site: string;
    readonly requestedUrl: string;
    readonly pinnedAddress?: string;
    readonly region?: BrowserRef;
    readonly ignoreText: readonly string[];
    readonly subtractiveSelectors: readonly string[];
  },
): Promise<GenericWatchSetupResult> {
  await context.assertActive();
  const db = context.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'refused', reason: 'site_busy' };
  if (await credentialSiteHeldByOther(context.job.id, input.site)) return { status: 'refused', reason: 'site_busy' };

  const errandRow = (await db.hasTable('gws_ea_browser_errands'))
    ? await db.get<{ identity_context: BrowserIdentityContext }>(
        'SELECT identity_context FROM gws_ea_browser_errands WHERE id = ?',
        context.job.id,
      )
    : undefined;
  const identityContext: BrowserIdentityContext = errandRow?.identity_context ?? 'assistant';

  const livePage = await context.page().catch(() => undefined);
  let capturedLocator: WatchRegionLocatorWithFrame | undefined;
  let liveSeenText: string | undefined;
  let consentCookies: WatchConsentCookie[] = [];
  let address = input.requestedUrl;

  if (livePage && !livePage.isClosed()) {
    const liveAddress = watchAddress(livePage, input.site);
    if (liveAddress) {
      // Never copy cookies from a persistent profile into a signed-out watch; only guest contexts are cookie-clean.
      if (identityContext === 'guest') {
        consentCookies = await extractNonAuthConsentCookies(livePage, input.site);
      }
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

  if (input.pinnedAddress && !sameWatchAddress(input.pinnedAddress, address)) {
    return { status: 'refused', reason: 'address_changed', message: watchMessage('addressChanged') };
  }

  const addressStop = await watchAddressPolicyStop(db, context.job.id, address);
  if (addressStop) return addressStop;

  if (identityContext !== 'guest') {
    const lease = await new SiteLeaseStore(db).acquire(context.job.id, address, identityContext);
    await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:watch-setup`);
    if (!lease.acquired) return { status: 'refused', reason: 'site_busy' };
  }

  return readSignedOutWatchBaseline(context, {
    site: input.site,
    address,
    ...(input.pinnedAddress ? { pinnedAddress: input.pinnedAddress } : {}),
    ...(capturedLocator ? { region: capturedLocator } : {}),
    ...(liveSeenText !== undefined ? { expectedRegionText: liveSeenText } : {}),
    consentCookies,
    ignoreText: input.ignoreText,
    subtractiveSelectors: input.subtractiveSelectors,
    enforceRegionLimit: true,
    requireRegionOrSchema: true,
  });
}

export async function refreshWatchBaseline(
  context: BrowserExecutionContext,
  input: {
    readonly site: string;
    readonly address: string;
    readonly pinnedAddress?: string;
    readonly region?: WatchRegionLocatorWithFrame;
    readonly consentCookies: readonly WatchConsentCookie[];
    readonly ignoreText: readonly string[];
    readonly subtractiveSelectors: readonly string[];
  },
): Promise<GenericWatchSetupResult> {
  await context.assertActive();
  const db = context.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'refused', reason: 'site_busy' };
  if (await credentialSiteHeldByOther(context.job.id, input.site)) return { status: 'refused', reason: 'site_busy' };
  if (input.pinnedAddress && !sameWatchAddress(input.pinnedAddress, input.address)) {
    return { status: 'refused', reason: 'address_changed', message: watchMessage('addressChanged') };
  }
  const addressStop = await watchAddressPolicyStop(db, context.job.id, input.address);
  if (addressStop) return addressStop;

  return readSignedOutWatchBaseline(context, {
    ...input,
    ...(input.pinnedAddress ? { pinnedAddress: input.pinnedAddress } : {}),
  });
}

export async function runBrowserWatchCheck(
  queue: BrowserQueue,
  input: BrowserWatchCheckInput,
  signal: AbortSignal,
): Promise<GenericWatchCheckRead> {
  const db = queue.store.db;
  if (await hasActiveTakeoverOnSite(input.site, db)) return { status: 'site_busy' };
  if (await credentialSiteHeldByOther(input.jobId, input.site)) return { status: 'site_busy' };
  const existingSiteLeases = await db.all<SiteLease>(
    'SELECT * FROM gws_ea_browser_site_leases WHERE site = ?',
    input.site,
  );
  if (existingSiteLeases.some((row) => row.job_id !== input.jobId)) return { status: 'site_busy' };
  const errandIdentity = (await db.hasTable('gws_ea_browser_errands'))
    ? ((
        await db.get<{ identity_context: BrowserIdentityContext }>(
          'SELECT identity_context FROM gws_ea_browser_errands WHERE id = ?',
          input.jobId,
        )
      )?.identity_context ?? 'assistant')
    : 'principal';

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
        const allLeases = await db.all<SiteLease>(
          'SELECT * FROM gws_ea_browser_site_leases WHERE site = ?',
          input.site,
        );
        if (allLeases.some((row) => row.job_id !== input.jobId)) {
          return { status: 'site_busy' };
        }
        if (errandIdentity !== 'guest') {
          const ownProfileLease = allLeases.find(
            (row) => row.job_id === input.jobId && row.identity_context === errandIdentity,
          );
          if (!ownProfileLease) {
            const acquired = await queue.leases.acquire(input.jobId, input.address, errandIdentity);
            if (!acquired.acquired) return { status: 'site_busy' };
            temporaryLease = true;
          }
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
                const hasTargetFrame =
                  findWatchFrame(signedOut, input.region.frameUrl, watchLocatorMainFrame(input.region)) !== undefined;
                regionMissingReason = hasTargetFrame ? 'region_not_found' : 'route_changed';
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
        if (temporaryLease && errandIdentity !== 'guest') {
          await queue.wakeWaiters(
            await queue.leases.release(input.jobId, input.site, undefined, errandIdentity),
            `watch-check-${input.id}`,
          );
        }
      }
    }),
  );
  return locked.acquired ? locked.value : { status: 'site_busy' };
}
