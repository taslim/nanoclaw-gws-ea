import { createRequire } from 'node:module';

import type { Page, Request } from 'playwright-core';
import { getDomain } from 'tldts';

import { BROWSER_ACTION_NAMES } from './actions.js';
import { BROWSER_STOP_CAUSE_SET, type BrowserStopCause } from './operational-codes.js';
import { pageHostnameIsPrivate } from './page-privacy.js';

const manifest: unknown = createRequire(import.meta.url)('playwright-core/package.json');
const playwrightVersion =
  typeof manifest === 'object' && manifest !== null && 'version' in manifest ? version(manifest.version) : undefined;
export const BROWSER_DIAGNOSTIC_EVENT_LIMIT = 64;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
export const BROWSER_DIAGNOSTIC_RESOURCES: ReadonlySet<string> = new Set([
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'xhr',
  'fetch',
  'eventsource',
  'websocket',
  'manifest',
  'other',
]);
const ACTIONS = new Set<string>(BROWSER_ACTION_NAMES);
export const BROWSER_DIAGNOSTIC_RULES: ReadonlySet<string> = new Set([
  'blocked_address',
  'purchase_control',
  'account_security',
  'speaks_as_principal',
  'consent_control',
  'consent_required',
  'read_only',
  'site_busy',
  'secret_field',
  'card_field',
  'stale_ref',
  'not_actionable',
  'personal_data',
]);

export interface BrowserDiagnosticCorrelation {
  readonly jobId: string;
  readonly requestId: string;
  readonly action: string;
  readonly actionIndex?: number;
}
export type BrowserHostRefusal = 'address' | 'document' | 'action' | 'target' | 'download';
type TransportCategory = 'dns' | 'tls' | 'aborted' | 'connection' | 'timeout' | 'unknown';
interface RequestFacts {
  site?: string;
  method: string;
  resource: string;
}
type BrowserDiagnosticFact =
  | (RequestFacts & { source: 'http_response'; status: number })
  | (RequestFacts & { source: 'transport_failure'; category: TransportCategory })
  | (Partial<RequestFacts> & {
      source: 'host_refusal';
      category: BrowserHostRefusal;
      rule?: string;
      cause?: BrowserStopCause;
    })
  | { source: 'runtime_error'; category: 'unavailable' | 'disconnected' | 'execution' };
export type BrowserDiagnosticEvent = BrowserDiagnosticFact & {
  elapsed_ms: number;
  action_index?: number;
  request_index?: number;
  redirected_from?: number;
};
interface DiagnosticEpoch {
  readonly attempt: BrowserDiagnosticAttempt;
  readonly actionIndex?: number;
}
export interface BrowserDiagnostics {
  schema_version: 1;
  job_id: string;
  request_id: string;
  action: string;
  action_index?: number;
  runtime: { playwright?: string; chrome?: string; node: string };
  events: readonly BrowserDiagnosticEvent[];
  omitted_events: number;
}

function version(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d+(?:\.\d+){1,3}(?:-[a-z0-9.]+)?$/i.test(value) && value.length <= 64
    ? value
    : undefined;
}
export const NON_PUBLIC_SITE_SUFFIX = /\.(?:localhost|local|internal|home\.arpa)$/iu;

function siteFromUrl(raw: string): string | undefined {
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
  const site = getDomain(url.hostname, { allowPrivateDomains: true });
  return site && !NON_PUBLIC_SITE_SUFFIX.test(site) ? site : undefined;
}

function safePageUrl(page: Page): string | undefined {
  if (typeof page.url !== 'function') return undefined;
  if (typeof page.isClosed === 'function' && page.isClosed()) return undefined;
  return page.url();
}

function facts(input: { url: string; method: string; resource: string }): RequestFacts {
  const site = siteFromUrl(input.url);
  return {
    ...(site ? { site } : {}),
    method: METHODS.has(input.method) ? input.method : 'OTHER',
    resource: BROWSER_DIAGNOSTIC_RESOURCES.has(input.resource) ? input.resource : 'other',
  };
}
function transportCategory(raw: string | undefined): TransportCategory {
  switch (raw) {
    case 'net::ERR_NAME_NOT_RESOLVED':
    case 'net::ERR_DNS_TIMED_OUT':
      return 'dns';
    case 'net::ERR_CERT_AUTHORITY_INVALID':
    case 'net::ERR_CERT_COMMON_NAME_INVALID':
    case 'net::ERR_CERT_DATE_INVALID':
    case 'net::ERR_SSL_PROTOCOL_ERROR':
    case 'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH':
      return 'tls';
    case 'net::ERR_ABORTED':
      return 'aborted';
    case 'net::ERR_CONNECTION_REFUSED':
    case 'net::ERR_CONNECTION_RESET':
    case 'net::ERR_CONNECTION_CLOSED':
    case 'net::ERR_INTERNET_DISCONNECTED':
      return 'connection';
    case 'net::ERR_TIMED_OUT':
    case 'net::ERR_CONNECTION_TIMED_OUT':
      return 'timeout';
    default:
      return 'unknown';
  }
}

const current = new WeakMap<Page, DiagnosticEpoch>();
const attached = new WeakSet<Page>();
const suppressedRefusals = new WeakMap<Page, number>();

/** Installed before a job page can act. Request object identity, never a URL match, binds its later events. */
export function attachBrowserDiagnostics(page: Page): void {
  if (attached.has(page)) return;
  attached.add(page);
  const requests = new WeakMap<
    Request,
    { epoch: DiagnosticEpoch; facts: RequestFacts; index: number; redirectedFrom?: number }
  >();
  let sequence = 0;
  page.on('request', (request) => {
    const epoch = current.get(page);
    if (!epoch) return;
    const redirected = request.redirectedFrom();
    const previous = redirected ? requests.get(redirected) : undefined;
    if (redirected && previous?.epoch !== epoch) return;
    requests.set(request, {
      epoch,
      index: ++sequence,
      redirectedFrom: previous?.index,
      facts: facts({ url: request.url(), method: request.method(), resource: request.resourceType() }),
    });
  });
  page.on('response', (response) => {
    const request = requests.get(response.request());
    const status = response.status();
    if (!request || current.get(page) !== request.epoch || !Number.isInteger(status) || status < 100 || status > 599)
      return;
    request.epoch.attempt.record(
      { ...request.facts, source: 'http_response', status },
      request.epoch.actionIndex,
      request.index,
      request.redirectedFrom,
    );
  });
  page.on('requestfailed', (request) => {
    const captured = requests.get(request);
    if (!captured || current.get(page) !== captured.epoch) return;
    captured.epoch.attempt.record(
      {
        ...captured.facts,
        source: 'transport_failure',
        category: transportCategory(request.failure()?.errorText),
      },
      captured.epoch.actionIndex,
      captured.index,
      captured.redirectedFrom,
    );
    requests.delete(request);
  });
  page.once('close', () => current.delete(page));
}

function safeFact(event: BrowserDiagnosticFact): BrowserDiagnosticFact {
  const request = {
    ...(event.source !== 'runtime_error' && event.site ? { site: event.site } : {}),
    ...(event.source !== 'runtime_error' && event.method ? { method: event.method } : {}),
    ...(event.source !== 'runtime_error' && event.resource ? { resource: event.resource } : {}),
  };
  switch (event.source) {
    case 'http_response':
      return {
        source: event.source,
        status: event.status,
        site: event.site,
        method: event.method,
        resource: event.resource,
      };
    case 'transport_failure':
      return {
        source: event.source,
        category: event.category,
        site: event.site,
        method: event.method,
        resource: event.resource,
      };
    case 'host_refusal':
      return {
        source: event.source,
        category: event.category,
        ...request,
        ...(event.rule && BROWSER_DIAGNOSTIC_RULES.has(event.rule) ? { rule: event.rule } : {}),
        ...(event.cause && BROWSER_STOP_CAUSE_SET.has(event.cause) ? { cause: event.cause } : {}),
      };
    case 'runtime_error':
      return { source: event.source, category: event.category };
  }
}

function routineDiagnosticEvent(event: BrowserDiagnosticEvent): boolean {
  return event.source === 'http_response' && event.status < 400;
}

/** One immutable correlation/epoch; an event from an older attempt cannot enter a newer one. */
export class BrowserDiagnosticAttempt {
  private readonly started = performance.now();
  private readonly pages = new Set<Page>();
  private readonly events: BrowserDiagnosticEvent[] = [];
  private omitted = 0;
  private closed = false;
  private chrome: string | undefined;
  private readonly correlation: BrowserDiagnosticCorrelation;

  constructor(correlation: BrowserDiagnosticCorrelation) {
    this.correlation = {
      jobId: correlation.jobId,
      requestId: correlation.requestId,
      action: correlation.action,
      ...(Number.isInteger(correlation.actionIndex) && (correlation.actionIndex ?? -1) >= 0
        ? { actionIndex: correlation.actionIndex }
        : {}),
    };
  }

  observe(page: Page): void {
    if (this.closed) return;
    attachBrowserDiagnostics(page);
    this.chrome ??= version(page.context().browser()?.version());
    this.pages.add(page);
    current.set(page, { attempt: this });
  }

  record(event: BrowserDiagnosticFact, actionIndex?: number, requestIndex?: number, redirectedFrom?: number): void {
    if (this.closed) return;
    const entry: BrowserDiagnosticEvent = {
      ...safeFact(event),
      ...(actionIndex === undefined ? {} : { action_index: actionIndex }),
      ...(requestIndex === undefined ? {} : { request_index: requestIndex }),
      ...(redirectedFrom === undefined ? {} : { redirected_from: redirectedFrom }),
      elapsed_ms: Math.max(0, Math.round(performance.now() - this.started)),
    };
    if (this.events.length >= BROWSER_DIAGNOSTIC_EVENT_LIMIT) {
      if (routineDiagnosticEvent(entry)) {
        this.omitted++;
        return;
      }
      const evict = this.events.findIndex(routineDiagnosticEvent);
      if (evict === -1) {
        this.omitted++;
        return;
      }
      this.events.splice(evict, 1);
      this.omitted++;
    }
    this.events.push(entry);
  }

  finish(): BrowserDiagnostics {
    this.closed = true;
    for (const event of this.events) {
      const site = 'site' in event ? event.site : undefined;
      if (site && [...this.pages].some((page) => pageHostnameIsPrivate(page, site)) && 'site' in event)
        delete event.site;
    }
    for (const page of this.pages) if (current.get(page)?.attempt === this) current.delete(page);
    this.pages.clear();
    return {
      schema_version: 1,
      job_id: this.correlation.jobId,
      request_id: this.correlation.requestId,
      action: ACTIONS.has(this.correlation.action) ? this.correlation.action : 'unknown',
      ...(this.correlation.actionIndex === undefined ? {} : { action_index: this.correlation.actionIndex }),
      runtime: {
        ...(playwrightVersion ? { playwright: playwrightVersion } : {}),
        ...(this.chrome ? { chrome: this.chrome } : {}),
        node: process.versions.node,
      },
      events: this.events.map((event) => ({ ...event })),
      omitted_events: this.omitted,
    };
  }
}

/** Runs auxiliary host work (such as cookie-banner presses) without recording user-action refusal diagnostics. */
export async function withoutBrowserDiagnosticRefusals<T>(page: Page, operation: () => Promise<T>): Promise<T> {
  suppressedRefusals.set(page, (suppressedRefusals.get(page) ?? 0) + 1);
  try {
    return await operation();
  } finally {
    const next = (suppressedRefusals.get(page) ?? 1) - 1;
    if (next > 0) suppressedRefusals.set(page, next);
    else suppressedRefusals.delete(page);
  }
}

/** Capture at the decision's start, before awaiting policy/lease work. A late refusal is discarded. */
export function captureBrowserDiagnosticRefusal(
  page: Page,
): (
  category: BrowserHostRefusal,
  request?: { url: string; method: string; resource: string },
  rule?: string,
  cause?: BrowserStopCause,
) => void {
  const epoch = current.get(page);
  const suppressedAtStart = (suppressedRefusals.get(page) ?? 0) > 0;
  const capturedUrl = safePageUrl(page);
  return (category, request, rule, cause) => {
    // Structural frame-coverage failures stop the active operation even when auxiliary refusal capture is suppressed.
    if (cause !== 'frames_unready' && (suppressedAtStart || (suppressedRefusals.get(page) ?? 0) > 0)) return;
    if (!epoch || current.get(page) !== epoch) return;
    const site = request ? undefined : siteFromUrl(capturedUrl ?? safePageUrl(page) ?? '');
    epoch.attempt.record(
      {
        source: 'host_refusal',
        category,
        ...(rule ? { rule } : {}),
        ...(cause ? { cause } : {}),
        ...(request ? facts(request) : site ? { site } : {}),
      },
      epoch.actionIndex,
    );
  };
}

/** Each action owns a distinct immutable event epoch, even within one request. */
export function beginBrowserDiagnosticAction(page: Page, actionIndex: number): void {
  const previous = current.get(page);
  if (previous) current.set(page, { attempt: previous.attempt, actionIndex });
}
