import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm, rmdir, unlink } from 'node:fs/promises';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';

import { isSafeAttachmentName } from '../../attachment-safety.js';
import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isRecord } from '../../gws-ea/validation.js';
import { formatLocalTime } from '../../timezone.js';
import { finishApprovalWithdrawal } from '../approvals/index.js';
import { listPrincipalAddresses } from '../gws-ea-profile/db.js';
import type { GmailApi } from '../gws-ea-inbox/gmail-api.js';
import { forwardPrivateReceiptToPrincipal } from '../gws-ea-inbox/receipt-forward.js';
import type { WebIdentity } from '../gws-ea-web/access.js';
import {
  handle,
  InvalidSubmission,
  isPrincipalRequest,
  pageHeaders,
  pageNonce,
  readShell,
  readSubmission,
  refuse,
  sameOriginJson,
  sendJson,
  sendPage,
  type Shell,
} from '../gws-ea-web/kit/index.js';
import { browserRoot } from './availability.js';
import { ErrandControlCoordinator, type BrowserDecisionRow, type BrowserErrandRow } from './errands.js';
import { retainBrowserUpload } from './files.js';
import { registrableSite } from './navigation-guard.js';
import { ensurePrivateDirectory, profileBrowserPaths } from './paths.js';
import {
  hasReceiptInScope,
  listUnmatchedReceipts,
  readReceiptAttachmentFile,
  readReceiptPreviewHtml,
  RECEIPT_FILE_CSP,
  RECEIPT_PREVIEW_CSP,
} from './receipts.js';
import {
  abortErrandTakeoverClaim,
  answerErrandDecision,
  beginErrandTakeoverClaim,
  claimErrandControlOnDevice,
  confirmErrandClaimWithPaymentCancel,
  getPendingPrePressPayment,
  handbackErrand,
  resumeErrandControl,
  settleActiveTakeover,
  spawnPrincipalErrandFromCurrent,
  takeoverCardResolution,
  type ErrandHandbackMode,
} from './takeover-approval.js';
import {
  renderTakeoverPage,
  type ActiveTakeoverRow,
  type ErrandIndexRow,
  type ErrandIndexSections,
  type OpenDecisionViewData,
  type ReceiptSummaryViewData,
  type TakeoverPageState,
  type UnmatchedReceiptIndexRow,
  type WatchIndexRow,
} from './takeover-page-view.js';
import {
  errandCockpit,
  stripUnsafeChars,
  TAKEOVER_ID_PATTERN,
  TAKEOVER_ID_SOURCE,
  takeoverSessions,
} from './takeover-session.js';
import {
  getChallengeStopByTakeoverId,
  listActiveTakeovers,
  type ActiveTakeoverTerminalStatus,
  type ChallengeStop,
  type SettleTakeoverResult,
} from './takeover-store.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';
import { detachBrowserWatchCards, type WatchStatus } from './watch-state.js';

const DASH_BYTE = 0x2d;
const CR_BYTE = 0x0d;
const LF_BYTE = 0x0a;

const ERRAND_ID_SOURCE = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const DETAIL_ROUTE = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})$`, 'u');
const STATUS_ROUTE = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})\\/status$`, 'u');
const LEGACY_ACTION_ROUTE = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})\\/(hand-back|cancel)$`, 'u');
const ERRAND_ACTION_ROUTE = new RegExp(
  `^\\/browser\\/(${ERRAND_ID_SOURCE})\\/(claim|claim-confirm|claim-abort|claim-device|resume|handback|decide|open-principal|watch-action)$`,
  'u',
);
const FILECHOOSER_ROUTE = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})\\/filechooser$`, 'u');
const RECEIPT_PREVIEW_ROUTE = new RegExp(
  `^\\/browser\\/(unmatched|${ERRAND_ID_SOURCE})\\/receipts\\/(${ERRAND_ID_SOURCE})\\/preview$`,
  'u',
);
const RECEIPT_FILE_ROUTE = new RegExp(
  `^\\/browser\\/(unmatched|${ERRAND_ID_SOURCE})\\/receipts\\/(${ERRAND_ID_SOURCE})\\/files\\/(${ERRAND_ID_SOURCE})$`,
  'u',
);
const RECEIPT_FORWARD_ROUTE = new RegExp(
  `^\\/browser\\/(unmatched|${ERRAND_ID_SOURCE})\\/receipts\\/(${ERRAND_ID_SOURCE})\\/forward$`,
  'u',
);

function refuseSandboxed(response: ServerResponse): void {
  response.shouldKeepAlive = false;
  response.writeHead(404, {
    'cache-control': 'no-store, no-transform',
    'content-type': 'text/plain; charset=utf-8',
    'content-security-policy': RECEIPT_FILE_CSP,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  response.end();
}

export const MAX_FILECHOOSER_UPLOAD_BYTES = 25 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface TakeoverPageHandlerOptions {
  readonly hostname: string;
  readonly identity: WebIdentity;
  readonly hasLiveSession?: (takeoverId: string) => boolean;
  readonly hasLiveErrand?: (errandId: string) => boolean;
  readonly settle?: (stopId: string, targetStatus: ActiveTakeoverTerminalStatus) => Promise<SettleTakeoverResult>;
  readonly readShell?: () => Promise<Shell>;
  readonly stagingDir?: string;
  readonly receiptsRootDir?: string;
  readonly forwardGmail?: GmailApi;
}

async function safePrincipalClock(): Promise<PrincipalClock> {
  /* eslint-disable no-catch-all/no-catch-all -- fall back to install timezone when whereabouts tables are absent */
  try {
    return await loadPrincipalClock();
  } catch {
    return () => TIMEZONE;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function formatPrincipalInstantWith(clock: PrincipalClock, isoInstant: string | null): string {
  if (!isoInstant) return '';
  return formatLocalTime(isoInstant, clock(isoInstant));
}

export function formatRemainingTime(isoInstant: string | null, nowMs: number): string {
  if (!isoInstant) return '';
  const targetMs = Date.parse(isoInstant);
  if (!Number.isFinite(targetMs)) return '';
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return 'Expiring now';
  if (remainingMs < 60_000) return '< 1m left';
  return `${Math.ceil(remainingMs / 60_000)}m left`;
}

async function formatPrincipalInstant(isoInstant: string | null): Promise<string> {
  if (!isoInstant) return '';
  return formatPrincipalInstantWith(await safePrincipalClock(), isoInstant);
}

function parseSafeDisplayAddress(stop: ChallengeStop): {
  readonly host: string;
  readonly path: string;
  readonly siteChanged: boolean;
} {
  const raw = stop.fallback_url || stop.url;
  if (!URL.canParse(raw)) {
    return { host: stripUnsafeChars(stop.site), path: '', siteChanged: false };
  }
  const parsed = new URL(raw);
  const host = stripUnsafeChars(parsed.hostname);
  const pathText = stripUnsafeChars(`${parsed.pathname}${parsed.search}`);
  const currentSite = registrableSite(raw);
  return {
    host: host || stripUnsafeChars(stop.site),
    path: pathText,
    siteChanged: currentSite !== undefined && currentSite !== stop.site,
  };
}

function parseUrlParts(rawUrl: string | null): { readonly site: string; readonly host: string; readonly path: string } {
  if (!rawUrl || !URL.canParse(rawUrl)) return { site: '', host: '', path: '' };
  const parsed = new URL(rawUrl);
  return {
    site: registrableSite(rawUrl) ?? stripUnsafeChars(parsed.hostname),
    host: stripUnsafeChars(parsed.hostname),
    path: stripUnsafeChars(`${parsed.pathname}${parsed.search}`),
  };
}

async function loadActiveRows(hasLiveSession: (id: string) => boolean): Promise<ActiveTakeoverRow[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) return [];
  const stops = await listActiveTakeovers(db);
  const validStops = stops.filter(
    (stop): stop is ChallengeStop & { readonly takeover_id: string } =>
      stop.takeover_id !== null && TAKEOVER_ID_PATTERN.test(stop.takeover_id),
  );
  if (validStops.length === 0) return [];
  const clock = validStops.some((stop) => stop.expires_at !== null) ? await safePrincipalClock() : undefined;
  const nowMs = Date.now();
  return validStops.map((stop) => ({
    takeoverId: stop.takeover_id,
    site: stripUnsafeChars(stop.site),
    expiresLabel: clock ? formatPrincipalInstantWith(clock, stop.expires_at) : '',
    remainingLabel: formatRemainingTime(stop.expires_at, nowMs),
    live: hasLiveSession(stop.takeover_id),
  }));
}

function errandControllerLabel(controller: BrowserErrandRow['controller']): string {
  switch (controller) {
    case 'agent':
      return 'Running';
    case 'awaiting_decision':
      return 'Decision needed';
    case 'principal_claiming':
      return 'Preparing takeover';
    case 'principal':
      return 'In your control';
    case 'principal_frozen':
      return 'Control paused';
    case 'principal_paused':
      return 'Paused';
    case 'principal_interrupted':
      return 'Interrupted';
    case 'reconciling':
      return 'Checking changes';
    case 'completed':
      return 'Completed';
    case 'cancelled':
      return 'Cancelled';
  }
}

function watchDeadlineExpired(boundsJson: string, nowMs: number): boolean {
  /* eslint-disable no-catch-all/no-catch-all -- tolerate legacy/partial watch bounds JSON */
  try {
    const parsed = JSON.parse(boundsJson);
    if (!isRecord(parsed) || typeof parsed.until !== 'string') return false;
    const untilMs = Date.parse(parsed.until);
    return Number.isFinite(untilMs) && untilMs <= nowMs;
  } catch {
    return false;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function nextMonotonicIso(previousIso: string, nowMs: number): string {
  const prevMs = Date.parse(previousIso);
  const targetMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs;
  return new Date(targetMs).toISOString();
}

async function isPrincipalPausedWatch(
  db: DbDriver,
  errandId: string,
  watchId: string,
  watchUpdatedAt: string,
): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_errand_events'))) return false;
  const events = await db.all<{ kind: string; payload_json: string }>(
    "SELECT kind, payload_json FROM gws_ea_browser_errand_events WHERE errand_id = ? AND kind IN ('watch_paused', 'watch_rearmed') ORDER BY created_at DESC, id DESC",
    errandId,
  );
  for (const event of events) {
    /* eslint-disable no-catch-all/no-catch-all -- tolerate partial event payloads */
    try {
      const payload = JSON.parse(event.payload_json);
      if (!isRecord(payload) || payload.watchId !== watchId) continue;
      return event.kind === 'watch_paused' && payload.watchUpdatedAt === watchUpdatedAt;
    } catch {
      continue;
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  return false;
}

function parseReceiptLink(
  item: unknown,
): { readonly label: string; readonly href: string; readonly domain: string } | undefined {
  if (!isRecord(item) || typeof item.href !== 'string' || typeof item.label !== 'string') return undefined;
  const trimmedHref = item.href.trim();
  if (!trimmedHref || stripUnsafeChars(trimmedHref) !== trimmedHref || !URL.canParse(trimmedHref)) return undefined;
  const parsed = new URL(trimmedHref);
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return undefined;
  const domain = stripUnsafeChars(parsed.hostname.toLowerCase());
  if (!domain) return undefined;
  return {
    label: stripUnsafeChars(item.label) || 'Open link',
    href: parsed.href,
    domain,
  };
}

async function loadErrandReceipts(
  errandId: string,
  clock?: PrincipalClock,
): Promise<readonly ReceiptSummaryViewData[]> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_receipts'))) return [];
  const rows = await db.all<{
    id: string;
    subject: string;
    merchant_domain: string;
    links_json: string;
    attachments_json: string;
    sanitized_html_path: string | null;
    received_at: string;
  }>(
    'SELECT id, subject, merchant_domain, links_json, attachments_json, sanitized_html_path, received_at FROM gws_ea_browser_receipts WHERE errand_id = ? ORDER BY received_at DESC',
    errandId,
  );
  if (rows.length === 0) return [];
  const resolvedClock = clock ?? (await safePrincipalClock());
  const safeErrandId = encodeURIComponent(errandId);
  return rows.map((row) => {
    let links: Array<{ readonly label: string; readonly href: string; readonly domain: string }> = [];
    let attachments: Array<{ readonly id: string; readonly name: string; readonly href: string }> = [];
    /* eslint-disable no-catch-all/no-catch-all -- tolerate legacy/partial receipt JSON safely */
    try {
      const parsedLinks = JSON.parse(row.links_json);
      if (Array.isArray(parsedLinks)) {
        links = parsedLinks
          .map(parseReceiptLink)
          .filter(
            (item): item is { readonly label: string; readonly href: string; readonly domain: string } =>
              item !== undefined,
          );
      }
    } catch {
      links = [];
    }
    try {
      const parsedAtts = JSON.parse(row.attachments_json);
      if (Array.isArray(parsedAtts)) {
        attachments = parsedAtts
          .filter(
            (item): item is { id: string; name: string; savedLocally?: boolean } =>
              isRecord(item) &&
              typeof item.id === 'string' &&
              typeof item.name === 'string' &&
              item.savedLocally !== false,
          )
          .map((item) => ({
            id: item.id,
            name: stripUnsafeChars(item.name) || 'Attachment',
            href: `/browser/${safeErrandId}/receipts/${encodeURIComponent(row.id)}/files/${encodeURIComponent(item.id)}`,
          }));
      }
    } catch {
      attachments = [];
    }
    /* eslint-enable no-catch-all/no-catch-all */
    return {
      id: row.id,
      subject: stripUnsafeChars(row.subject) || 'Receipt',
      senderDomain: stripUnsafeChars(row.merchant_domain),
      receivedLabel: formatPrincipalInstantWith(resolvedClock, row.received_at),
      ...(row.sanitized_html_path
        ? { previewHref: `/browser/${safeErrandId}/receipts/${encodeURIComponent(row.id)}/preview` }
        : {}),
      forwardHref: `/browser/${safeErrandId}/receipts/${encodeURIComponent(row.id)}/forward`,
      links,
      attachments,
    };
  });
}

async function loadErrandSections(): Promise<ErrandIndexSections | undefined> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_errands'))) return undefined;
  const coordinator = new ErrandControlCoordinator(db);
  const [
    recentActiveErrands,
    completedErrands,
    hasReceiptsTable,
    hasDecisionsTable,
    hasWatchesTable,
    hasPrincipalAddressesTable,
    unmatchedRows,
  ] = await Promise.all([
    coordinator.listActiveErrands(50),
    coordinator.listRecentCompletedErrands(20),
    db.hasTable('gws_ea_browser_receipts'),
    db.hasTable('gws_ea_browser_decisions'),
    db.hasTable('gws_ea_browser_watches'),
    db.hasTable('gws_ea_principal_addresses'),
    listUnmatchedReceipts(),
  ]);

  const attentionErrands = await db.all<BrowserErrandRow>(
    hasDecisionsTable
      ? "SELECT * FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') AND (controller IN ('awaiting_decision', 'principal_frozen', 'principal_interrupted') OR id IN (SELECT errand_id FROM gws_ea_browser_decisions WHERE status = 'open')) ORDER BY updated_at DESC, id DESC"
      : "SELECT * FROM gws_ea_browser_errands WHERE controller IN ('awaiting_decision', 'principal_frozen', 'principal_interrupted') ORDER BY updated_at DESC, id DESC",
  );
  const activeErrandsById = new Map<string, BrowserErrandRow>();
  for (const errand of attentionErrands) activeErrandsById.set(errand.id, errand);
  for (const errand of recentActiveErrands) {
    if (!activeErrandsById.has(errand.id)) activeErrandsById.set(errand.id, errand);
  }
  const activeErrands = [...activeErrandsById.values()];

  const displayedErrandIds = [...activeErrands.map((e) => e.id), ...completedErrands.map((e) => e.id)];
  const [counts, openDecisionRows, watchRows, principalEmailRows] = await Promise.all([
    hasReceiptsTable && displayedErrandIds.length > 0
      ? db.all<{ errand_id: string; count: number }>(
          `SELECT errand_id, COUNT(*) AS count FROM gws_ea_browser_receipts WHERE errand_id IN (${displayedErrandIds.map(() => '?').join(', ')}) GROUP BY errand_id`,
          ...displayedErrandIds,
        )
      : Promise.resolve([]),
    hasDecisionsTable
      ? db.all<{ errand_id: string }>("SELECT DISTINCT errand_id FROM gws_ea_browser_decisions WHERE status = 'open'")
      : Promise.resolve([]),
    hasWatchesTable
      ? db.all<{
          id: string;
          job_id: string;
          site: string;
          status: WatchStatus;
          next_check_at: string | null;
          updated_at: string;
        }>(
          "SELECT id, job_id, site, status, next_check_at, updated_at FROM gws_ea_browser_watches WHERE status IN ('armed','awaiting_principal','checking','preparing','blocked') ORDER BY next_check_at ASC LIMIT 25",
        )
      : Promise.resolve([]),
    hasPrincipalAddressesTable ? listPrincipalAddresses(db) : Promise.resolve([]),
  ]);

  const receiptCounts = new Map<string, number>();
  for (const row of counts) receiptCounts.set(row.errand_id, row.count);
  const openDecisionErrands = new Set<string>(openDecisionRows.map((row) => row.errand_id));

  const nowMs = Date.now();
  const needsYou: ErrandIndexRow[] = [];
  const active: ErrandIndexRow[] = [];

  for (const errand of activeErrands) {
    const parts = parseUrlParts(errand.current_url);
    const urgent =
      openDecisionErrands.has(errand.id) ||
      errand.controller === 'awaiting_decision' ||
      errand.controller === 'principal_frozen' ||
      errand.controller === 'principal_interrupted';
    const row: ErrandIndexRow = {
      id: errand.id,
      title: stripUnsafeChars(errand.title) || parts.site || 'Browser errand',
      site: parts.site,
      statusLabel: errandControllerLabel(errand.controller),
      detail: formatRemainingTime(errand.hold_expires_at, nowMs),
      identityContext: errand.identity_context,
      href: `/browser/${encodeURIComponent(errand.id)}`,
      receiptCount: receiptCounts.get(errand.id) ?? 0,
      urgent,
    };
    if (urgent) needsYou.push(row);
    else active.push(row);
  }

  const recentCompleted: ErrandIndexRow[] = completedErrands.map((errand) => {
    const parts = parseUrlParts(errand.current_url);
    return {
      id: errand.id,
      title: stripUnsafeChars(errand.title) || parts.site || 'Browser errand',
      site: parts.site,
      statusLabel: errandControllerLabel(errand.controller),
      detail: '',
      identityContext: errand.identity_context,
      href: `/browser/${encodeURIComponent(errand.id)}`,
      receiptCount: receiptCounts.get(errand.id) ?? 0,
      urgent: false,
    };
  });

  const needsClock = watchRows.some((w) => w.next_check_at !== null) || unmatchedRows.length > 0;
  const clock = needsClock ? await safePrincipalClock() : undefined;

  const watches: WatchIndexRow[] = await Promise.all(
    watchRows.map(async (w) => {
      const pausedByPrincipal =
        w.status === 'blocked' ? await isPrincipalPausedWatch(db, w.job_id, w.id, w.updated_at) : false;
      return {
        id: w.id,
        title: stripUnsafeChars(w.site) || 'Watch',
        site: stripUnsafeChars(w.site),
        status: w.status,
        statusLabel: w.status === 'blocked' && pausedByPrincipal ? 'paused' : w.status,
        nextCheckLabel: w.next_check_at && clock ? `Next ${formatPrincipalInstantWith(clock, w.next_check_at)}` : '',
        boundsLabel: '',
        href: `/browser/${encodeURIComponent(w.job_id)}`,
      };
    }),
  );

  const unmatchedReceipts: UnmatchedReceiptIndexRow[] = unmatchedRows.map((row) => ({
    id: row.id,
    subject: stripUnsafeChars(row.subject) || 'Automated message',
    senderAddress: stripUnsafeChars(row.senderAddress),
    senderDomain: stripUnsafeChars(row.merchantDomain),
    receivedLabel: clock ? formatPrincipalInstantWith(clock, row.receivedAt) : '',
    forwardHref: `/browser/unmatched/receipts/${encodeURIComponent(row.id)}/forward`,
    forwarded: row.forwardedAt !== null,
  }));
  const principalEmails = principalEmailRows.map((row) => row.email);

  return { needsYou, active, watches, recentCompleted, unmatchedReceipts, principalEmails };
}

function parseDecisionView(
  decision: BrowserDecisionRow | undefined,
  clock?: PrincipalClock,
): OpenDecisionViewData | undefined {
  if (!decision) return undefined;
  let title = 'Decision needed';
  let question = '';
  const options: Array<{ readonly label: string; readonly value: string }> = [];
  /* eslint-disable no-catch-all/no-catch-all -- tolerate partial prompt JSON */
  try {
    const parsed = JSON.parse(decision.prompt_json);
    if (isRecord(parsed)) {
      if (typeof parsed.title === 'string' && parsed.title.trim()) title = stripUnsafeChars(parsed.title);
      if (typeof parsed.question === 'string') question = stripUnsafeChars(parsed.question);
      else if (typeof parsed.summary === 'string') question = stripUnsafeChars(parsed.summary);
      if (Array.isArray(parsed.options)) {
        for (const opt of parsed.options) {
          if (typeof opt === 'string' && opt.trim()) {
            options.push({ label: stripUnsafeChars(opt), value: opt });
          } else if (isRecord(opt) && typeof opt.label === 'string' && opt.label.trim()) {
            options.push({
              label: stripUnsafeChars(opt.label),
              value: typeof opt.value === 'string' ? opt.value : opt.label,
            });
          }
        }
      }
    }
  } catch {
    // defaults remain
  }
  /* eslint-enable no-catch-all/no-catch-all */
  return {
    id: decision.id,
    kind: decision.kind,
    title,
    question,
    options,
    expiresLabel: clock && decision.expires_at ? formatPrincipalInstantWith(clock, decision.expires_at) : '',
  };
}

interface ParsedMultipartFile {
  readonly filename: string;
  readonly data: Buffer;
}

interface ParsedMultipartUpload {
  readonly fields: ReadonlyMap<string, string>;
  readonly files: readonly ParsedMultipartFile[];
}

function extractMultipartBoundary(contentType: string): string | undefined {
  const match = /^multipart\/form-data\s*;\s*.*boundary=(?:"([^"]+)"|([^\s;]+))/iu.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  return boundary && boundary.length <= 128 ? boundary : undefined;
}

function formatAttachmentDisposition(filename: string): string {
  const cleaned = filename.replace(/[\r\n]/gu, '_');
  const isSafePureAscii = /^[\x20-\x7e]+$/u.test(cleaned) && !cleaned.includes('"') && !cleaned.includes('\\');
  if (isSafePureAscii) {
    return `attachment; filename="${cleaned}"`;
  }
  const asciiFallback =
    cleaned
      .replace(/[^\x20-\x7e]/gu, '_')
      .replace(/["\\]/gu, '_')
      .replace(/^_+(?=\.)/u, 'attachment') || 'attachment';
  const rfc5987 = encodeURIComponent(cleaned).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

function forwardErrorStatus(code: string): number {
  switch (code) {
    case 'unverified_recipient':
      return 403;
    case 'not_found':
      return 404;
    case 'inbox_unavailable':
    case 'raw_unavailable':
      return 503;
    case 'forward_in_progress':
      return 409;
    default:
      return 400;
  }
}

function parseMultipartFormData(body: Buffer, boundary: string): ParsedMultipartUpload {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');
  const fields = new Map<string, string>();
  const files: ParsedMultipartFile[] = [];

  if (!body.subarray(0, delimiter.length).equals(delimiter)) {
    throw new InvalidSubmission();
  }
  let offset = 0;
  let sawCloseDelimiter = false;

  while (offset < body.length) {
    const afterDelimiter = offset + delimiter.length;
    if (
      afterDelimiter + 1 < body.length &&
      body[afterDelimiter] === DASH_BYTE &&
      body[afterDelimiter + 1] === DASH_BYTE
    ) {
      const afterClose = afterDelimiter + 2;
      if (
        afterClose !== body.length &&
        !(afterClose + 1 < body.length && body[afterClose] === CR_BYTE && body[afterClose + 1] === LF_BYTE)
      ) {
        throw new InvalidSubmission();
      }
      sawCloseDelimiter = true;
      break;
    }
    if (afterDelimiter + 1 >= body.length || body[afterDelimiter] !== CR_BYTE || body[afterDelimiter + 1] !== LF_BYTE) {
      throw new InvalidSubmission();
    }

    const partStart = afterDelimiter + 2;
    let searchFrom = partStart;
    let nextOffset = -1;
    while (searchFrom < body.length) {
      const candidate = body.indexOf(crlfDelimiter, searchFrom);
      if (candidate === -1) break;
      const delimStart = candidate + 2;
      const afterNext = delimStart + delimiter.length;
      const isCrlf = afterNext + 1 < body.length && body[afterNext] === CR_BYTE && body[afterNext + 1] === LF_BYTE;
      const isClose = afterNext + 1 < body.length && body[afterNext] === DASH_BYTE && body[afterNext + 1] === DASH_BYTE;
      if (isCrlf || isClose) {
        nextOffset = delimStart;
        break;
      }
      searchFrom = candidate + 2;
    }
    if (nextOffset === -1) throw new InvalidSubmission();
    const partEnd = nextOffset - 2;

    const headerEnd = body.indexOf(headerSep, partStart);
    if (headerEnd === -1 || headerEnd >= partEnd) throw new InvalidSubmission();
    const headerText = body.subarray(partStart, headerEnd).toString('utf8');
    const content = body.subarray(headerEnd + 4, partEnd);

    const dispLine = headerText.split('\r\n').find((line) => line.toLowerCase().startsWith('content-disposition:'));
    if (!dispLine) throw new InvalidSubmission();
    const nameMatch = /\bname="([^"]+)"/u.exec(dispLine);
    if (!nameMatch) throw new InvalidSubmission();
    const fieldName = nameMatch[1];
    const filenameMatch = /\bfilename="([^"]*)"/u.exec(dispLine);

    if (filenameMatch) {
      const filename = filenameMatch[1];
      if (!isSafeAttachmentName(filename)) throw new InvalidSubmission();
      files.push({ filename, data: content });
    } else {
      fields.set(fieldName, content.toString('utf8'));
    }

    offset = nextOffset;
  }

  if (!sawCloseDelimiter) throw new InvalidSubmission();
  return { fields, files };
}

async function readBoundedMultipartBody(request: IncomingMessage): Promise<Buffer> {
  const limit = MAX_FILECHOOSER_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && (!/^\d+$/u.test(contentLength) || Number(contentLength) > limit)) {
    throw new InvalidSubmission();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const value: unknown = chunk;
    if (!(value instanceof Uint8Array)) throw new InvalidSubmission();
    total += value.byteLength;
    if (total > limit) throw new InvalidSubmission();
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function outcomeMessageForSettlement(
  settled: SettleTakeoverResult,
  current: ChallengeStop,
  assistantFirstName: string,
): string {
  const status = settled.transitioned ? settled.outcome : current.status;
  const site = stripUnsafeChars(current.site).replace(/^www\./u, '');
  const subject = assistantFirstName === 'Your assistant' ? 'Your assistant' : assistantFirstName;
  switch (status) {
    case 'handed_back':
      return `${subject} picked up where you left off on ${site}.`;
    case 'cancelled':
      return `${subject} stopped waiting on ${site}.`;
    default:
      return takeoverCardResolution(status);
  }
}

/** Serves the principal-only `/browser` mount; re-checks verified principal identity on every request. */
export function createTakeoverPageHandler(options: TakeoverPageHandlerOptions): RequestListener {
  const hasLiveSession = options.hasLiveSession ?? ((id: string) => takeoverSessions.hasLiveSession(id));
  const hasLiveErrand = options.hasLiveErrand ?? ((id: string) => errandCockpit.hasLiveErrand(id));
  const settle =
    options.settle ?? ((stopId: string, target: ActiveTakeoverTerminalStatus) => settleActiveTakeover(stopId, target));
  const loadShell = options.readShell ?? readShell;

  return (request, response) => {
    const serve = async (): Promise<void> => {
      const route = (request.url ?? '').split('?', 1)[0];
      const method = request.method ?? '';

      const receiptPreviewMatch = RECEIPT_PREVIEW_ROUTE.exec(route);
      if (receiptPreviewMatch) {
        if (method !== 'GET' && method !== 'HEAD') return refuseSandboxed(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) {
          return refuseSandboxed(response);
        }
        const [, scope, receiptId] = receiptPreviewMatch;
        const html = await readReceiptPreviewHtml(scope, receiptId, options.receiptsRootDir);
        if (html === undefined) return refuseSandboxed(response);
        const body = Buffer.from(html, 'utf8');
        response.writeHead(200, {
          'cache-control': 'no-store, no-transform',
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': RECEIPT_PREVIEW_CSP,
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-dns-prefetch-control': 'off',
        });
        response.end(method === 'HEAD' ? undefined : body);
        return;
      }

      const receiptFileMatch = RECEIPT_FILE_ROUTE.exec(route);
      if (receiptFileMatch) {
        if (method !== 'GET' && method !== 'HEAD') return refuseSandboxed(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) {
          return refuseSandboxed(response);
        }
        const [, scope, receiptId, attachmentId] = receiptFileMatch;
        const file = await readReceiptAttachmentFile(scope, receiptId, attachmentId, options.receiptsRootDir);
        if (!file) return refuseSandboxed(response);
        response.writeHead(200, {
          'cache-control': 'no-store, no-transform',
          'content-type': file.mimeType,
          'content-disposition': formatAttachmentDisposition(file.filename),
          'content-length': String(file.bytes.byteLength),
          'content-security-policy': RECEIPT_FILE_CSP,
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        });
        response.end(method === 'HEAD' ? undefined : file.bytes);
        return;
      }

      const receiptForwardMatch = RECEIPT_FORWARD_ROUTE.exec(route);
      if (receiptForwardMatch) {
        if (method !== 'POST') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        if (!sameOriginJson(request, options.hostname)) return refuse(response);
        const [, scope, receiptId] = receiptForwardMatch;
        if (!(await hasReceiptInScope(scope, receiptId))) return refuse(response);

        const data = await readSubmission(request);
        const to = typeof data.to === 'string' && data.to.trim() !== '' ? data.to.trim() : undefined;
        const forwarded = await forwardPrivateReceiptToPrincipal({
          receiptId,
          ...(to ? { to } : {}),
          ...(options.forwardGmail ? { gmail: options.forwardGmail } : {}),
          ...(options.receiptsRootDir ? { browserRootDir: options.receiptsRootDir } : {}),
        });
        if (!forwarded.ok) {
          sendJson(response, forwardErrorStatus(forwarded.code), {
            ok: false,
            code: forwarded.code,
            error: forwarded.message,
            ...(forwarded.principalEmails ? { principalEmails: forwarded.principalEmails } : {}),
          });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          receiptId: forwarded.receiptId,
          to: forwarded.to,
          alreadyForwarded: forwarded.alreadyForwarded,
          forwardedAt: forwarded.forwardedAt,
          omittedAttachments: forwarded.omittedAttachments,
        });
        return;
      }

      const fileChooserMatch = FILECHOOSER_ROUTE.exec(route);
      if (fileChooserMatch) {
        if (method !== 'POST') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        const origin = request.headers.origin;
        const secFetchSite = request.headers['sec-fetch-site'];
        if (origin !== `https://${options.hostname}`) return refuse(response);
        if (secFetchSite !== undefined && secFetchSite !== 'same-origin') return refuse(response);
        const contentType = request.headers['content-type'];
        if (typeof contentType !== 'string') return refuse(response);
        const boundary = extractMultipartBoundary(contentType);
        if (!boundary) return refuse(response);

        const errandId = fileChooserMatch[1];
        const rawBody = await readBoundedMultipartBody(request);
        const upload = parseMultipartFormData(rawBody, boundary);

        // Explicitly reject host-path parameters; raw uploaded bytes only.
        for (const forbiddenKey of ['path', 'paths', 'filePath', 'filePaths', 'hostPath']) {
          if (upload.fields.has(forbiddenKey)) return refuse(response);
        }

        const modalId = upload.fields.get('modalId') ?? '';
        const epochRaw = upload.fields.get('epoch') ?? '';
        const epoch = /^\d+$/u.test(epochRaw) ? Number(epochRaw) : NaN;
        if (!modalId || !Number.isInteger(epoch) || upload.files.length === 0) return refuse(response);

        let totalFileBytes = 0;
        for (const file of upload.files) totalFileBytes += file.data.byteLength;
        if (totalFileBytes > MAX_FILECHOOSER_UPLOAD_BYTES) return refuse(response);

        const coordinator = new ErrandControlCoordinator(getDb());
        const errand = await coordinator.getErrand(errandId);
        if (!errand || errand.controller !== 'principal' || errand.control_epoch !== epoch) return refuse(response);

        const pendingModal = errandCockpit.getPendingFileChooser(errandId, modalId);
        const activePage = errandCockpit.getActivePage(errandId);
        if (!pendingModal || !activePage || activePage.isClosed()) return refuse(response);
        if (!pendingModal.isMultiple && upload.files.length > 1) return refuse(response);

        const configuredRoot = browserRoot();
        const stagingRoot =
          options.stagingDir ??
          (configuredRoot
            ? profileBrowserPaths(configuredRoot, errand.identity_context === 'principal' ? 'principal' : 'assistant')
                .stagingDir
            : undefined);
        if (!stagingRoot) return refuse(response);
        await ensurePrivateDirectory(stagingRoot);
        const batchDir = path.join(stagingRoot, `takeover-upload-${randomUUID()}`);
        await ensurePrivateDirectory(batchDir);

        const stagedEntries: Array<{ readonly path: string; readonly remove: () => Promise<void> }> = [];
        try {
          for (let i = 0; i < upload.files.length; i += 1) {
            const file = upload.files[i];
            const fileDir = path.join(batchDir, String(i));
            await ensurePrivateDirectory(fileDir);
            const targetPath = path.join(fileDir, file.filename);
            const handleFd = await open(
              targetPath,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600,
            );
            stagedEntries.push({
              path: targetPath,
              remove: async () => {
                await unlink(targetPath).catch(() => undefined);
                await rmdir(fileDir).catch(() => undefined);
                await rmdir(batchDir).catch(() => undefined);
              },
            });
            try {
              await handleFd.writeFile(file.data);
              await handleFd.sync();
            } finally {
              await handleFd.close();
            }
          }
          const resolved = await errandCockpit.resolveFileChooser({
            errandId,
            modalId,
            expectedEpoch: epoch,
            filePaths: stagedEntries.map((entry) => entry.path),
          });
          if (!resolved.ok) {
            await Promise.all(stagedEntries.map((entry) => entry.remove()));
            await rm(batchDir, { recursive: true, force: true }).catch(() => undefined);
            return refuse(response);
          }
          for (const entry of stagedEntries) retainBrowserUpload(activePage, entry);
          sendJson(response, 200, { ok: true, count: stagedEntries.length });
          return;
        } catch (error) {
          await Promise.all(stagedEntries.map((entry) => entry.remove()));
          await rm(batchDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      }

      const statusMatch = STATUS_ROUTE.exec(route);
      if (statusMatch) {
        if (method !== 'GET') return refuse(response);
        const secFetchSite = request.headers['sec-fetch-site'];
        if (secFetchSite !== undefined && secFetchSite !== 'same-origin') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        const id = statusMatch[1];
        const db = getDb();
        if (await db.hasTable('gws_ea_browser_errands')) {
          const coordinator = new ErrandControlCoordinator(db);
          const errand = await coordinator.getErrand(id);
          if (errand) {
            const [openDecision, pendingPayment] = await Promise.all([
              coordinator.getOpenDecision(id),
              errand.controller === 'principal_claiming' ? getPendingPrePressPayment(id) : Promise.resolve(undefined),
            ]);
            let decisionPrompt: Record<string, unknown> = {};
            if (openDecision) {
              /* eslint-disable no-catch-all/no-catch-all -- tolerate partial stored prompt JSON */
              try {
                const parsed = JSON.parse(openDecision.prompt_json);
                if (isRecord(parsed)) decisionPrompt = parsed;
              } catch {
                decisionPrompt = {};
              }
              /* eslint-enable no-catch-all/no-catch-all */
            }
            const payload = {
              kind: 'errand',
              errandId: errand.id,
              controller: errand.controller,
              controlEpoch: errand.control_epoch,
              privateMode: errand.private_mode === 1,
              effectState: errand.effect_state,
              live: hasLiveErrand(id),
              holdExpiresAt: errand.hold_expires_at,
              ...(pendingPayment ? { pendingPaymentAmount: pendingPayment.amountSummary } : {}),
              openDecision: openDecision
                ? {
                    id: openDecision.id,
                    kind: openDecision.kind,
                    prompt: decisionPrompt,
                    expiresAt: openDecision.expires_at,
                  }
                : null,
            };
            response.writeHead(200, {
              ...pageHeaders(),
              'content-type': 'application/json; charset=utf-8',
              'cross-origin-resource-policy': 'same-origin',
            });
            response.end(JSON.stringify(payload));
            return;
          }
        }
        if (TAKEOVER_ID_PATTERN.test(id)) {
          const stop = await getChallengeStopByTakeoverId(db, id);
          if (!stop) return refuse(response);
          const live = stop.status === 'active' && hasLiveSession(id);
          const payload = live
            ? { state: 'active', status: 'active', expiresAt: stop.expires_at }
            : { state: 'ended', status: stop.status === 'active' ? 'disconnected' : stop.status };
          response.writeHead(200, {
            ...pageHeaders(),
            'content-type': 'application/json; charset=utf-8',
            'cross-origin-resource-policy': 'same-origin',
          });
          response.end(JSON.stringify(payload));
          return;
        }
        return refuse(response);
      }

      const errandActionMatch = ERRAND_ACTION_ROUTE.exec(route);
      if (errandActionMatch) {
        if (method !== 'POST') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        if (!sameOriginJson(request, options.hostname)) return refuse(response);
        const data = await readSubmission(request);
        const errandId = errandActionMatch[1];
        const action = errandActionMatch[2];
        const parseEpoch = (): number => {
          const raw = data.epoch;
          if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
          if (typeof raw === 'string' && /^\d+$/u.test(raw)) return Number(raw);
          throw new InvalidSubmission();
        };

        switch (action) {
          case 'claim': {
            const result = await beginErrandTakeoverClaim({ errandId, expectedEpoch: parseEpoch() });
            if (result.status === 'claimed') {
              sendJson(response, 200, {
                status: 'claimed',
                controlEpoch: result.errand.control_epoch,
                scoped3ds: result.scoped3ds,
              });
              return;
            }
            if (result.status === 'confirm_cancel_payment') {
              sendJson(response, 200, {
                status: 'confirm_cancel_payment',
                controlEpoch: result.errand.control_epoch,
                intentId: result.payment.intentId,
                amountLabel: result.payment.amountLabel,
                site: result.payment.site,
              });
              return;
            }
            sendJson(response, 409, {
              status: 'rejected',
              error: result.reason,
              ...(result.errand
                ? { controlEpoch: result.errand.control_epoch, controller: result.errand.controller }
                : {}),
              ...(result.leaseHolderErrandId ? { leaseHolderErrandId: result.leaseHolderErrandId } : {}),
            });
            return;
          }
          case 'claim-confirm': {
            const result = await confirmErrandClaimWithPaymentCancel({ errandId, expectedEpoch: parseEpoch() });
            if (result.status === 'claimed') {
              sendJson(response, 200, {
                status: 'claimed',
                controlEpoch: result.errand.control_epoch,
                scoped3ds: result.scoped3ds,
              });
              return;
            }
            sendJson(response, 409, {
              status: 'failed',
              error: result.reason,
              ...(result.errand
                ? { controlEpoch: result.errand.control_epoch, controller: result.errand.controller }
                : {}),
              ...(result.leaseHolderErrandId ? { leaseHolderErrandId: result.leaseHolderErrandId } : {}),
            });
            return;
          }
          case 'claim-abort': {
            const result = await abortErrandTakeoverClaim({ errandId, expectedEpoch: parseEpoch() });
            if (result.ok) {
              sendJson(response, 200, {
                ok: true,
                controller: result.errand.controller,
                controlEpoch: result.errand.control_epoch,
              });
              return;
            }
            sendJson(response, 409, { ok: false, error: result.reason });
            return;
          }
          case 'claim-device': {
            const result = await claimErrandControlOnDevice({ errandId, expectedEpoch: parseEpoch() });
            if (result.ok) {
              sendJson(response, 200, { ok: true, controlEpoch: result.errand.control_epoch });
              return;
            }
            sendJson(response, 409, { ok: false, error: result.reason });
            return;
          }
          case 'resume': {
            const result = await resumeErrandControl({ errandId, expectedEpoch: parseEpoch() });
            if (result.ok) {
              sendJson(response, 200, { ok: true, controlEpoch: result.errand.control_epoch });
              return;
            }
            sendJson(response, 409, { ok: false, error: result.reason });
            return;
          }
          case 'handback': {
            const mode = data.mode;
            if (mode !== 'continue' && mode !== 'finished' && mode !== 'keep_paused' && mode !== 'cancel') {
              throw new InvalidSubmission();
            }
            const result = await handbackErrand({
              errandId,
              expectedEpoch: parseEpoch(),
              mode: mode as ErrandHandbackMode,
              possibleSubmission: data.possibleSubmission === true,
            });
            if (result.ok) {
              sendJson(response, 200, {
                ok: true,
                controller: result.errand.controller,
                controlEpoch: result.errand.control_epoch,
                effectState: result.errand.effect_state,
              });
              return;
            }
            sendJson(response, 409, { ok: false, error: result.reason });
            return;
          }
          case 'decide': {
            const decisionId = typeof data.decisionId === 'string' ? data.decisionId : '';
            const choice = typeof data.choice === 'string' ? data.choice : '';
            const customText = typeof data.customText === 'string' ? data.customText : undefined;
            if (!decisionId || (!choice && !customText)) throw new InvalidSubmission();
            const result = await answerErrandDecision({
              errandId,
              decisionId,
              expectedEpoch: parseEpoch(),
              answer: { choice, ...(customText ? { customText } : {}) },
              source: 'web',
            });
            if (result.ok) {
              sendJson(response, 200, {
                ok: true,
                controller: result.errand.controller,
                controlEpoch: result.errand.control_epoch,
              });
              return;
            }
            sendJson(response, 409, { ok: false, error: result.reason });
            return;
          }
          case 'open-principal': {
            const targetUrl = typeof data.url === 'string' ? data.url : '';
            const spawned = await spawnPrincipalErrandFromCurrent({ sourceErrandId: errandId, currentUrl: targetUrl });
            if (spawned.ok) {
              sendJson(response, 200, {
                ok: true,
                errandId: spawned.errand.id,
                href: `/browser/${encodeURIComponent(spawned.errand.id)}`,
              });
              return;
            }
            sendJson(response, 400, { ok: false, error: spawned.reason });
            return;
          }
          case 'watch-action': {
            const watchId = typeof data.watchId === 'string' ? data.watchId : '';
            const op = data.op;
            if (!watchId || (op !== 'pause' && op !== 'cancel' && op !== 'rearm')) throw new InvalidSubmission();
            const db = getDb();
            if (!(await db.hasTable('gws_ea_browser_watches'))) return refuse(response);

            if (op === 'cancel') {
              const outcome = await db.transaction(async () => {
                const existing = await db.get<{ id: string; status: WatchStatus }>(
                  'SELECT id, status FROM gws_ea_browser_watches WHERE id = ? AND job_id = ?',
                  watchId,
                  errandId,
                );
                if (!existing) return { kind: 'not_found' as const };
                if (
                  existing.status !== 'awaiting_principal' &&
                  existing.status !== 'armed' &&
                  existing.status !== 'checking' &&
                  existing.status !== 'preparing' &&
                  existing.status !== 'blocked'
                ) {
                  return { kind: 'conflict' as const, status: existing.status };
                }
                const withdrawn = await detachBrowserWatchCards(errandId, 'cancelled', watchId, db);
                return { kind: 'cancelled' as const, withdrawn };
              });
              if (outcome.kind === 'not_found') {
                sendJson(response, 404, { ok: false, error: 'Watch not found.' });
                return;
              }
              if (outcome.kind === 'conflict') {
                sendJson(response, 409, {
                  ok: false,
                  error: `Watch cannot be cancelled from ${outcome.status}.`,
                  status: outcome.status,
                });
                return;
              }
              for (const approval of outcome.withdrawn) {
                await finishApprovalWithdrawal(approval, 'Reservation watch cancelled.', 'withdrawn');
                await db.run(
                  'UPDATE gws_ea_browser_watches SET approval_finished_at = ? WHERE approval_id = ?',
                  new Date().toISOString(),
                  approval.approval_id,
                );
              }
              sendJson(response, 200, { ok: true, watchId, status: 'cancelled' });
              return;
            }

            const expectedStatus: WatchStatus = op === 'pause' ? 'armed' : 'blocked';
            const nextStatus: WatchStatus = op === 'pause' ? 'blocked' : 'armed';
            const nowMs = Date.now();
            const outcome = await db.transaction(async () => {
              const existing = await db.get<{
                id: string;
                status: WatchStatus;
                bounds_json: string;
                updated_at: string;
              }>(
                'SELECT id, status, bounds_json, updated_at FROM gws_ea_browser_watches WHERE id = ? AND job_id = ?',
                watchId,
                errandId,
              );
              if (!existing) return { kind: 'not_found' as const };
              if (existing.status !== expectedStatus) {
                return { kind: 'conflict' as const, status: existing.status };
              }
              if (op === 'rearm') {
                const pausedByPrincipal = await isPrincipalPausedWatch(db, errandId, watchId, existing.updated_at);
                if (!pausedByPrincipal) {
                  return { kind: 'host_blocked' as const, status: existing.status };
                }
              }
              if (watchDeadlineExpired(existing.bounds_json, nowMs)) {
                return { kind: 'expired' as const, status: existing.status };
              }
              const errandRow = (await db.hasTable('gws_ea_browser_errands'))
                ? await db.get<{ control_epoch: number }>(
                    'SELECT control_epoch FROM gws_ea_browser_errands WHERE id = ?',
                    errandId,
                  )
                : undefined;
              const transitionIso = nextMonotonicIso(existing.updated_at, nowMs);
              const res = await db.run(
                'UPDATE gws_ea_browser_watches SET status = ?, updated_at = ? WHERE id = ? AND job_id = ? AND status = ?',
                nextStatus,
                transitionIso,
                watchId,
                errandId,
                expectedStatus,
              );
              if (res.changes === 0) {
                const current = await db.get<{ status: WatchStatus }>(
                  'SELECT status FROM gws_ea_browser_watches WHERE id = ? AND job_id = ?',
                  watchId,
                  errandId,
                );
                return { kind: 'conflict' as const, status: current?.status ?? existing.status };
              }
              if (errandRow && (await db.hasTable('gws_ea_browser_errand_events'))) {
                await db.run(
                  'INSERT INTO gws_ea_browser_errand_events (id, errand_id, control_epoch, kind, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                  `evt-${randomUUID()}`,
                  errandId,
                  errandRow.control_epoch,
                  op === 'pause' ? 'watch_paused' : 'watch_rearmed',
                  'principal',
                  JSON.stringify({ watchId, watchUpdatedAt: transitionIso }),
                  transitionIso,
                );
              }
              return { kind: 'updated' as const };
            });
            if (outcome.kind === 'not_found') {
              sendJson(response, 404, { ok: false, error: 'Watch not found.' });
              return;
            }
            if (outcome.kind === 'host_blocked') {
              sendJson(response, 409, {
                ok: false,
                error: 'Watch was blocked by the site and cannot be rearmed.',
                status: outcome.status,
              });
              return;
            }
            if (outcome.kind === 'expired') {
              sendJson(response, 409, {
                ok: false,
                error: 'Watch has passed its deadline and cannot be updated.',
                status: outcome.status,
              });
              return;
            }
            if (outcome.kind === 'conflict') {
              sendJson(response, 409, {
                ok: false,
                error: `Watch cannot be ${op === 'pause' ? 'paused' : 'rearmed'} from ${outcome.status}.`,
                status: outcome.status,
              });
              return;
            }
            sendJson(response, 200, { ok: true, watchId, status: nextStatus });
            return;
          }
        }
      }

      const legacyActionMatch = LEGACY_ACTION_ROUTE.exec(route);
      if (legacyActionMatch) {
        if (method !== 'POST') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        if (!sameOriginJson(request, options.hostname)) return refuse(response);
        const data = await readSubmission(request);
        const keys = Object.keys(data);
        if (keys.some((key) => key !== 'from')) throw new InvalidSubmission();
        if (data.from !== undefined && data.from !== 'list' && data.from !== 'detail') throw new InvalidSubmission();

        const takeoverId = legacyActionMatch[1];
        const action = legacyActionMatch[2];
        const stop = await getChallengeStopByTakeoverId(getDb(), takeoverId);
        if (!stop) return refuse(response);

        const shell = await loadShell();
        const targetStatus: ActiveTakeoverTerminalStatus = action === 'hand-back' ? 'handed_back' : 'cancelled';
        const settled = await settle(stop.id, targetStatus);
        const fresh = (await getChallengeStopByTakeoverId(getDb(), takeoverId)) ?? stop;
        const outcome = outcomeMessageForSettlement(settled, fresh, shell.assistantFirstName);
        const nonce = pageNonce();

        if (action === 'cancel' && data.from === 'list') {
          const [active, sections] = await Promise.all([loadActiveRows(hasLiveSession), loadErrandSections()]);
          const state: TakeoverPageState = { view: { kind: 'list', active, sections }, outcome, error: false };
          sendPage(response, {
            status: 200,
            nonce,
            location: '/browser',
            saved: true,
            body: renderTakeoverPage(state, shell, nonce),
          });
          return;
        }

        const endedLabel = await formatPrincipalInstant(fresh.ended_at ?? new Date().toISOString());
        const state: TakeoverPageState = {
          view: {
            kind: 'ended',
            item: {
              takeoverId,
              site: stripUnsafeChars(fresh.site),
              status: fresh.status === 'active' ? targetStatus : fresh.status,
              endedLabel,
            },
          },
          outcome,
          error: false,
        };
        sendPage(response, {
          status: 200,
          nonce,
          location: `/browser/${takeoverId}`,
          saved: true,
          body: renderTakeoverPage(state, shell, nonce),
        });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') return refuse(response);
      if (route !== '/browser' && !DETAIL_ROUTE.test(route)) return refuse(response);
      if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);

      const isHead = method === 'HEAD';
      const nonce = pageNonce();

      if (route === '/browser') {
        if (isHead) {
          sendPage(response, { status: 200, nonce, location: '/browser', body: undefined });
          return;
        }
        const [shell, active, sections] = await Promise.all([
          loadShell(),
          loadActiveRows(hasLiveSession),
          loadErrandSections(),
        ]);
        const state: TakeoverPageState = { view: { kind: 'list', active, sections }, outcome: '', error: false };
        sendPage(response, {
          status: 200,
          nonce,
          location: '/browser',
          body: renderTakeoverPage(state, shell, nonce),
        });
        return;
      }

      const detailMatch = DETAIL_ROUTE.exec(route);
      if (!detailMatch) return refuse(response);
      const id = detailMatch[1];
      const db = getDb();

      if (await db.hasTable('gws_ea_browser_errands')) {
        const coordinator = new ErrandControlCoordinator(db);
        const errand = await coordinator.getErrand(id);
        if (errand) {
          const liveTab = hasLiveErrand(id);
          const isStaticState =
            errand.controller === 'completed' ||
            errand.controller === 'cancelled' ||
            errand.controller === 'principal_paused' ||
            errand.controller === 'principal_frozen' ||
            errand.controller === 'principal_interrupted';
          const clock = isHead ? undefined : await safePrincipalClock();
          const [shell, receipts, principalEmails, sleepingWatchRow] = isHead
            ? [undefined, [], [], undefined]
            : await Promise.all([
                loadShell(),
                loadErrandReceipts(id, clock),
                db
                  .hasTable('gws_ea_principal_addresses')
                  .then((has) => (has ? listPrincipalAddresses(db).then((rows) => rows.map((row) => row.email)) : [])),
                !liveTab && !isStaticState
                  ? db.hasTable('gws_ea_browser_watches').then((has) =>
                      has
                        ? db.get<{
                            id: string;
                            status: WatchStatus;
                            next_check_at: string | null;
                            site: string;
                            updated_at: string;
                          }>(
                            "SELECT id, status, next_check_at, site, updated_at FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('armed','awaiting_principal','checking','preparing','blocked') ORDER BY updated_at DESC LIMIT 1",
                            id,
                          )
                        : undefined,
                    )
                  : Promise.resolve(undefined),
              ]);
          const urlParts = parseUrlParts(errand.current_url);

          const sleepingWatch = sleepingWatchRow
            ? {
                watchId: sleepingWatchRow.id,
                status: sleepingWatchRow.status,
                pausedByPrincipal:
                  sleepingWatchRow.status === 'blocked'
                    ? await isPrincipalPausedWatch(db, id, sleepingWatchRow.id, sleepingWatchRow.updated_at)
                    : false,
                boundsLabel: stripUnsafeChars(sleepingWatchRow.site),
                nextCheckLabel: clock ? formatPrincipalInstantWith(clock, sleepingWatchRow.next_check_at) : '',
              }
            : undefined;

          if (isStaticState || sleepingWatch) {
            const state: TakeoverPageState = {
              view: {
                kind: 'errand-static',
                item: {
                  errandId: errand.id,
                  title: stripUnsafeChars(errand.title) || urlParts.site || 'Browser errand',
                  goal: stripUnsafeChars(errand.goal),
                  site: urlParts.site,
                  currentUrl: errand.current_url ? stripUnsafeChars(errand.current_url) : '',
                  identityContext: errand.identity_context,
                  controller: errand.controller,
                  controlEpoch: errand.control_epoch,
                  effectState: errand.effect_state,
                  holdRemainingLabel: formatRemainingTime(errand.hold_expires_at, Date.now()),
                  holdExpiresLabel: clock ? formatPrincipalInstantWith(clock, errand.hold_expires_at) : '',
                  updatedLabel: clock ? formatPrincipalInstantWith(clock, errand.updated_at) : '',
                  outcomeSummary: stripUnsafeChars(errand.goal),
                  receipts,
                  principalEmails,
                  ...(sleepingWatch ? { watch: sleepingWatch } : {}),
                },
              },
              outcome: '',
              error: false,
            };
            sendPage(response, {
              status: 200,
              nonce,
              location: `/browser/${id}`,
              frameSrcSelf: receipts.length > 0,
              body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
            });
            return;
          }

          const [openDecision, pendingPayment] = isHead
            ? [undefined, undefined]
            : await Promise.all([
                coordinator.getOpenDecision(id),
                errand.controller === 'principal_claiming' ? getPendingPrePressPayment(id) : Promise.resolve(undefined),
              ]);
          const state: TakeoverPageState = {
            view: {
              kind: 'errand-cockpit',
              item: {
                errandId: errand.id,
                title: stripUnsafeChars(errand.title) || urlParts.site || 'Browser errand',
                goal: stripUnsafeChars(errand.goal),
                site: urlParts.site,
                host: urlParts.host,
                path: urlParts.path,
                currentUrl: errand.current_url ? stripUnsafeChars(errand.current_url) : '',
                identityContext: errand.identity_context,
                controller: errand.controller,
                controlEpoch: errand.control_epoch,
                privateMode: errand.private_mode === 1,
                effectState: errand.effect_state,
                holdExpiresAt: errand.hold_expires_at ?? '',
                holdRemainingLabel: formatRemainingTime(errand.hold_expires_at, Date.now()),
                ...(pendingPayment ? { pendingPaymentAmount: pendingPayment.amountSummary } : {}),
                openDecision: parseDecisionView(openDecision, clock),
                receipts,
                principalEmails,
              },
            },
            outcome: '',
            error: false,
          };
          sendPage(response, {
            status: 200,
            nonce,
            location: `/browser/${id}`,
            connectWebsocketHost: options.hostname,
            frameSrcSelf: receipts.length > 0,
            body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
          });
          return;
        }
      }

      const shell = isHead ? undefined : await loadShell();
      const stop =
        TAKEOVER_ID_PATTERN.test(id) && (await db.hasTable('gws_ea_browser_challenge_stops'))
          ? await getChallengeStopByTakeoverId(db, id)
          : undefined;

      if (!stop) {
        const state: TakeoverPageState = { view: { kind: 'not-found' }, outcome: '', error: false };
        sendPage(response, {
          status: 404,
          nonce,
          location: `/browser/${id}`,
          body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
        });
        return;
      }

      if (stop.status === 'active' && hasLiveSession(id)) {
        const addr = parseSafeDisplayAddress(stop);
        const expiresLabel = shell ? await formatPrincipalInstant(stop.expires_at) : '';
        const remainingLabel = shell ? formatRemainingTime(stop.expires_at, Date.now()) : '';
        const state: TakeoverPageState = {
          view: {
            kind: 'takeover',
            item: {
              takeoverId: id,
              site: stripUnsafeChars(stop.site),
              host: addr.host,
              path: addr.path,
              siteChanged: addr.siteChanged,
              expiresAt: stop.expires_at ?? '',
              expiresLabel,
              remainingLabel,
            },
          },
          outcome: '',
          error: false,
        };
        sendPage(response, {
          status: 200,
          nonce,
          location: `/browser/${id}`,
          connectWebsocketHost: options.hostname,
          body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
        });
        return;
      }

      const effectiveStatus = stop.status === 'active' ? 'disconnected' : stop.status;
      const endedLabel = shell ? await formatPrincipalInstant(stop.ended_at ?? stop.created_at) : '';
      const state: TakeoverPageState = {
        view: {
          kind: 'ended',
          item: {
            takeoverId: id,
            site: stripUnsafeChars(stop.site),
            status: effectiveStatus,
            endedLabel,
          },
        },
        outcome: '',
        error: false,
      };
      sendPage(response, {
        status: 200,
        nonce,
        location: `/browser/${id}`,
        body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
      });
    };

    handle(response, serve);
  };
}
