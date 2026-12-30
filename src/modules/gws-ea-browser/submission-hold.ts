import { randomUUID } from 'node:crypto';
import type { HeldRequest } from './document-gate.js';

export interface SubmissionHoldGuard {
  /**
   * Refuses submissions at once. With `onSite` it also limits the page's WebSockets, so no value may reach the page
   * before this resolves; if it rejects, nothing is held. Bind the fields to fill first: the limit is kept for the
   * document this was called on, so a value put into a later one could outlive it.
   */
  holdSubmissions(authority: string, onSite?: SubmissionSite): Promise<void>;
  allowSubmissions(authority: string): void;
}

/** Where a credential or payment hold lets host-filled values go. */
export interface SubmissionSite {
  /** Single registrable domain the filled values stay on (credential holds). */
  readonly site?: string;
  /** Set of allowed registrable domains for payment processor tokenization / LPT exchange. */
  readonly sites?: ReadonlySet<string>;
  /** Where WebSockets may go when that is wider than the values may. */
  readonly socketSites?: ReadonlySet<string>;
  /** The values the host filled: a request carrying one outside allowed sites (or in URL/headers) is refused. */
  readonly values: readonly string[];
  /** Optional 3-4 digit CVC guarded via structured key-value context rather than bare substring matching. */
  readonly cvcValue?: string;
  /**
   * When true, non-GET document submissions to sites outside `sites` (e.g. a merchant checkout form carrying only
   * a tokenized payment method id) are permitted once URL, headers, and readable body are verified secret-free.
   */
  readonly allowSecretFreeDocuments?: boolean;
  /**
   * Hears each document the hold refused for leaving the site. A refused script request only records a diagnostic:
   * a sign-in page's own telemetry beacons do not make its sign-in fail.
   */
  readonly departed?: () => void;
}

function decoded(text: string): string {
  // Each run of escapes decodes on its own, invalid bytes as replacement characters, so one bad escape hides nothing.
  return text
    .replace(/\+/gu, ' ')
    .replace(/(?:%[0-9a-f]{2})+/giu, (run) => Buffer.from(run.replace(/%/gu, ''), 'hex').toString('utf8'));
}

/** The forms a page script commonly sends a value in: as typed, URL- or form-encoded, JSON-escaped, or base64. */
export function sentForms(values: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const value of values) {
    const buf = Buffer.from(value, 'utf8');
    const base64 = buf.toString('base64');
    for (const form of [
      value,
      encodeURIComponent(value),
      new URLSearchParams({ v: value }).toString().slice(2),
      JSON.stringify(value).slice(1, -1),
      base64,
      base64.replace(/=+$/u, ''),
      buf.toString('base64url'),
    ]) {
      forms.add(form.toLowerCase());
    }
  }
  return [...forms];
}

/** Case-insensitive, since a host name in an address is lowercased on the way out. */
export function readTexts(texts: readonly string[]): string[] {
  return texts.flatMap((text) => [text.toLowerCase(), decoded(text).toLowerCase()]);
}

function carriesForms(read: readonly string[], forms: readonly string[]): boolean {
  return forms.some((form) => read.some((text) => text.includes(form)));
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function compileStructuredCvcPattern(cvcValue: string | undefined): RegExp | undefined {
  if (!cvcValue || !/^\d{3,4}$/u.test(cvcValue)) return undefined;
  const escaped = escapeRegExp(cvcValue);
  const cvcKey =
    '[\\w.\\[\\]-]*(?:cvc|cvv2?|cid|csc|security[_-]?code|card[_-]?code|verification[_-]?code)(?:\\]|\\[\\d*\\])*';
  return new RegExp(
    `(?:(?:^|[&?;,\\s{"'])(?:${cvcKey})["']?\\s*[:=]\\s*["']?${escaped}(?=$|[&;,\\s}"'])|content-disposition:[^\\r\\n]*\\bname=["']?${cvcKey}["']?[^\\r\\n]*\\r?\\n(?:[A-Za-z][A-Za-z0-9-]*:[^\\r\\n]*\\r?\\n)*\\r?\\n[ \\t]*${escaped}[ \\t]*(?=$|\\r?\\n--))`,
    'iu',
  );
}

function carriesHoldSecret(read: readonly string[], hold: PlacedHold): boolean {
  if (carriesForms(read, hold.forms)) return true;
  const cvcPattern = hold.cvcPattern ?? compileStructuredCvcPattern(hold.onSite.cvcValue);
  return cvcPattern ? read.some((text) => cvcPattern.test(text)) : false;
}

export function allowedSitesOf(onSite: SubmissionSite): ReadonlySet<string> {
  return onSite.sites ?? new Set(onSite.site === undefined ? [] : [onSite.site]);
}

export function isAllowedSite(onSite: SubmissionSite, site: string | undefined): boolean {
  return site !== undefined && site !== '' && allowedSitesOf(onSite).has(site);
}

/** Extracts header names, values, and `name: value` pairs so header-name leaks and structured CVC headers are inspected. */
export function headerTexts(headers?: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => [name, value, `${name}: ${value}`]);
}

function urlAndHeaderTexts(request: HeldRequest): readonly string[] {
  return readTexts([request.url, ...headerTexts(request.headers)]);
}

/** Whether an address carries any of `values`, in any form a page script commonly sends one. */
export function carriesSecret(url: URL, values: readonly string[]): boolean {
  return carriesForms(readTexts([url.href, ...url.searchParams.values(), url.hash]), sentForms(values));
}

/**
 * Holds `guard`'s page to `site` from before `values` reach it until the returned release: no document but a GET
 * leaves the site, no request carries a value to another site and no WebSocket reaches one, whatever any other hold
 * allows meanwhile.
 */
export async function holdOnSite(
  guard: SubmissionHoldGuard,
  site: string,
  values: readonly string[],
  departed?: () => void,
): Promise<() => void> {
  const authority = `on-site:${randomUUID()}`;
  await guard.holdSubmissions(authority, { site, values, ...(departed ? { departed } : {}) });
  return () => guard.allowSubmissions(authority);
}

/**
 * Holds `guard`'s page during host-sealed payment entry: PAN/LPT and structured CVC values may only be sent in
 * non-GET bodies to `allowedSites`, are refused unconditionally in any URL or header (even to allowed sites), and
 * secret-free merchant form submissions outside `allowedSites` remain allowed when their full body is verified clean.
 */
export async function holdOnPaymentDestinations(
  guard: SubmissionHoldGuard,
  allowedSites: ReadonlySet<string>,
  values: readonly string[],
  options: { readonly checkoutSite: string; readonly cvcValue?: string; readonly departed?: () => void },
): Promise<() => void> {
  const authority = `payment-dest:${randomUUID()}`;
  await guard.holdSubmissions(authority, {
    sites: allowedSites,
    // A checkout can place its order over its own socket, and Chrome cannot tell which message carries a value.
    socketSites: new Set([...allowedSites, options.checkoutSite]),
    values,
    allowSecretFreeDocuments: true,
    ...(options.cvcValue ? { cvcValue: options.cvcValue } : {}),
    ...(options.departed ? { departed: options.departed } : {}),
  });
  return () => guard.allowSubmissions(authority);
}

/** A sited hold with its values' sent forms read once, as it was placed. */
export interface PlacedHold {
  readonly onSite: SubmissionSite;
  readonly forms: readonly string[];
  readonly cvcPattern?: RegExp;
}

export function createPlacedHold(onSite: SubmissionSite): PlacedHold {
  const cvcPattern = compileStructuredCvcPattern(onSite.cvcValue);
  return {
    onSite,
    forms: sentForms(onSite.values),
    ...(cvcPattern ? { cvcPattern } : {}),
  };
}

/** A document leaves by carrying secrets in URL/headers, or (for credential holds) being sent off-site as non-GET. */
export function holdRefusesDocument(
  hold: PlacedHold | undefined,
  document: HeldRequest,
  site: string | undefined,
  read?: () => readonly string[],
): boolean {
  if (!hold) return true;
  if (hold.onSite.sites) {
    if (carriesHoldSecret(urlAndHeaderTexts(document), hold)) return true;
    if (document.method.toUpperCase() === 'GET') return false;
    if (isAllowedSite(hold.onSite, site)) return false;
    if (!hold.onSite.allowSecretFreeDocuments) return true;
    if (document.body === undefined) return true;
    const allTexts = read ? read() : readTexts([document.url, document.body, ...headerTexts(document.headers)]);
    return carriesHoldSecret(allTexts, hold);
  }
  return document.method.toUpperCase() !== 'GET' && !isAllowedSite(hold.onSite, site);
}

/** Any other request leaves only by carrying a filled value outside allowed sites, in URL/headers, or unreadable body. */
export function holdRefusesRequest(
  hold: PlacedHold | undefined,
  request: HeldRequest,
  site: string | undefined,
  read: () => readonly string[],
): boolean {
  if (!hold) return true;
  if (hold.onSite.sites) {
    if (carriesHoldSecret(urlAndHeaderTexts(request), hold)) return true;
    if (isAllowedSite(hold.onSite, site)) return false;
    if (request.body === undefined) return true;
    return carriesHoldSecret(read(), hold);
  }
  if (isAllowedSite(hold.onSite, site)) return false;
  return request.body === undefined || carriesForms(read(), hold.forms);
}
