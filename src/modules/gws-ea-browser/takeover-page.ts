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
  spawnPrincipalErrandFromCurrent,
  type ErrandHandbackMode,
} from './takeover-approval.js';
import {
  renderTakeoverPage,
  type ErrandIndexRow,
  type ErrandIndexSections,
  type OpenDecisionViewData,
  type ReceiptSummaryViewData,
  type TakeoverPageState,
} from './takeover-page-view.js';
import { ERRAND_ID_SOURCE, errandCockpit, stripUnsafeChars } from './errand-cockpit-session.js';
import { applyPrincipalWatchAction } from './watches.js';
import { loadPrincipalClock, watchSitePolicy, watchStartAt, type PrincipalClock } from './watch-policy.js';
import { watchReleases, type WatchRow, type WatchStatus } from './watch-state.js';

const DETAIL_ROUTE = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})$`, 'u');
const STATUS_ROUTE = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})\\/status$`, 'u');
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

const CONTROLLER_LABELS: Record<BrowserErrandRow['controller'], string> = {
  agent: 'Running',
  awaiting_decision: 'Decision needed',
  principal_claiming: 'Preparing takeover',
  principal: 'In your control',
  principal_frozen: 'Control paused',
  principal_paused: 'Paused',
  principal_interrupted: 'Interrupted',
  reconciling: 'Checking changes',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
const STATIC_CONTROLLERS = new Set<BrowserErrandRow['controller']>([
  'completed',
  'cancelled',
  'principal_paused',
  'principal_frozen',
  'principal_interrupted',
]);
const FORBIDDEN_UPLOAD_KEYS = ['path', 'paths', 'filePath', 'filePaths', 'hostPath'] as const;

export const MAX_FILECHOOSER_UPLOAD_BYTES = 25 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface TakeoverPageHandlerOptions {
  readonly hostname: string;
  readonly identity: WebIdentity;
  readonly hasLiveErrand?: (errandId: string) => boolean;
  readonly readShell?: () => Promise<Shell>;
  readonly stagingDir?: string;
  readonly receiptsRootDir?: string;
  readonly forwardGmail?: GmailApi;
}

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

async function safePrincipalClock(): Promise<PrincipalClock> {
  /* eslint-disable no-catch-all/no-catch-all -- fall back to install timezone when whereabouts tables are absent */
  try {
    return await loadPrincipalClock();
  } catch {
    return () => TIMEZONE;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

const fmtTime = (clock: PrincipalClock, iso: string | null): string => (iso ? formatLocalTime(iso, clock(iso)) : '');

export function formatRemainingTime(isoInstant: string | null, nowMs: number): string {
  if (!isoInstant) return '';
  const targetMs = Date.parse(isoInstant);
  if (!Number.isFinite(targetMs)) return '';
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return 'Expiring now';
  return remainingMs < 60_000 ? '< 1m left' : `${Math.ceil(remainingMs / 60_000)}m left`;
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

function parseJsonArray(raw: string): unknown[] {
  /* eslint-disable no-catch-all/no-catch-all -- tolerate partial stored receipt JSON */
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
  /* eslint-enable no-catch-all/no-catch-all */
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
    const safeReceiptId = encodeURIComponent(row.id);
    const links = parseJsonArray(row.links_json)
      .map(parseReceiptLink)
      .filter(
        (item): item is { readonly label: string; readonly href: string; readonly domain: string } =>
          item !== undefined,
      );
    const attachments = parseJsonArray(row.attachments_json)
      .filter(
        (item): item is { id: string; name: string; savedLocally?: boolean } =>
          isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string' && item.savedLocally !== false,
      )
      .map(({ id, name }) => ({
        id,
        name: stripUnsafeChars(name) || 'Attachment',
        href: `/browser/${safeErrandId}/receipts/${safeReceiptId}/files/${encodeURIComponent(id)}`,
      }));
    return {
      id: row.id,
      subject: stripUnsafeChars(row.subject) || 'Receipt',
      senderDomain: stripUnsafeChars(row.merchant_domain),
      receivedLabel: fmtTime(resolvedClock, row.received_at),
      ...(row.sanitized_html_path ? { previewHref: `/browser/${safeErrandId}/receipts/${safeReceiptId}/preview` } : {}),
      forwardHref: `/browser/${safeErrandId}/receipts/${safeReceiptId}/forward`,
      links,
      attachments,
    };
  });
}

function toIndexRow(
  errand: BrowserErrandRow,
  receiptCounts: ReadonlyMap<string, number>,
  detail: string,
  urgent: boolean,
): ErrandIndexRow {
  const parts = parseUrlParts(errand.current_url);
  return {
    id: errand.id,
    title: stripUnsafeChars(errand.title) || parts.site || 'Browser errand',
    site: parts.site,
    statusLabel: CONTROLLER_LABELS[errand.controller],
    detail,
    identityContext: errand.identity_context,
    href: `/browser/${encodeURIComponent(errand.id)}`,
    receiptCount: receiptCounts.get(errand.id) ?? 0,
    urgent,
  };
}

async function loadErrandSections(): Promise<ErrandIndexSections | undefined> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_errands'))) return undefined;
  const coordinator = new ErrandControlCoordinator(db);
  const [recentActiveErrands, completedErrands, hasReceipts, hasDecisions, hasWatches, hasEmails, unmatchedRows] =
    await Promise.all([
      coordinator.listActiveErrands(50),
      coordinator.listRecentCompletedErrands(20),
      db.hasTable('gws_ea_browser_receipts'),
      db.hasTable('gws_ea_browser_decisions'),
      db.hasTable('gws_ea_browser_watches'),
      db.hasTable('gws_ea_principal_addresses'),
      listUnmatchedReceipts(),
    ]);
  const attentionErrands = await db.all<BrowserErrandRow>(
    hasDecisions
      ? "SELECT * FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') AND (controller IN ('awaiting_decision', 'principal_frozen', 'principal_interrupted') OR id IN (SELECT errand_id FROM gws_ea_browser_decisions WHERE status = 'open')) ORDER BY updated_at DESC, id DESC"
      : "SELECT * FROM gws_ea_browser_errands WHERE controller IN ('awaiting_decision', 'principal_frozen', 'principal_interrupted') ORDER BY updated_at DESC, id DESC",
  );
  const activeErrandsById = new Map<string, BrowserErrandRow>();
  for (const errand of attentionErrands) activeErrandsById.set(errand.id, errand);
  for (const errand of recentActiveErrands) {
    if (!activeErrandsById.has(errand.id)) activeErrandsById.set(errand.id, errand);
  }
  const activeErrands = [...activeErrandsById.values()];
  const ids = [...activeErrands, ...completedErrands].map((e) => e.id);
  const [counts, openDecisionRows, watchRows, principalEmailRows] = await Promise.all([
    hasReceipts && ids.length > 0
      ? db.all<{ errand_id: string; count: number }>(
          `SELECT errand_id, COUNT(*) AS count FROM gws_ea_browser_receipts WHERE errand_id IN (${ids.map(() => '?').join(', ')}) GROUP BY errand_id`,
          ...ids,
        )
      : Promise.resolve([]),
    hasDecisions
      ? db.all<{ errand_id: string }>("SELECT DISTINCT errand_id FROM gws_ea_browser_decisions WHERE status = 'open'")
      : Promise.resolve([]),
    hasWatches
      ? db.all<{
          id: string;
          job_id: string;
          site: string;
          status: WatchStatus;
          next_check_at: string | null;
          updated_at: string;
        }>(
          "SELECT id, job_id, site, status, next_check_at, updated_at FROM gws_ea_browser_watches WHERE status IN ('armed','awaiting_principal','checking','triggered','preparing','blocked') ORDER BY next_check_at ASC LIMIT 25",
        )
      : Promise.resolve([]),
    hasEmails ? listPrincipalAddresses(db) : Promise.resolve([]),
  ]);

  const receiptCounts = new Map(counts.map((r) => [r.errand_id, r.count]));
  const openDecisionErrands = new Set(openDecisionRows.map((r) => r.errand_id));
  const nowMs = Date.now();
  const needsYou: ErrandIndexRow[] = [];
  const active: ErrandIndexRow[] = [];
  for (const errand of activeErrands) {
    const urgent =
      openDecisionErrands.has(errand.id) ||
      errand.controller === 'awaiting_decision' ||
      errand.controller === 'principal_frozen' ||
      errand.controller === 'principal_interrupted';
    const row = toIndexRow(errand, receiptCounts, formatRemainingTime(errand.hold_expires_at, nowMs), urgent);
    (urgent ? needsYou : active).push(row);
  }
  const recentCompleted = completedErrands.map((e) => toIndexRow(e, receiptCounts, '', false));
  const clock =
    watchRows.some((w) => w.next_check_at !== null) || unmatchedRows.length > 0
      ? await safePrincipalClock()
      : undefined;
  const watches = await Promise.all(
    watchRows.map(async (w) => {
      const pausedByPrincipal =
        w.status === 'blocked' ? await isPrincipalPausedWatch(db, w.job_id, w.id, w.updated_at) : false;
      return {
        id: w.id,
        title: stripUnsafeChars(w.site) || 'Watch',
        site: stripUnsafeChars(w.site),
        status: w.status,
        statusLabel: w.status === 'blocked' && pausedByPrincipal ? 'paused' : w.status,
        nextCheckLabel: w.next_check_at && clock ? `Next ${fmtTime(clock, w.next_check_at)}` : '',
        boundsLabel: '',
        href: `/browser/${encodeURIComponent(w.job_id)}`,
      };
    }),
  );
  return {
    needsYou,
    active,
    watches,
    recentCompleted,
    unmatchedReceipts: unmatchedRows.map((row) => ({
      id: row.id,
      subject: stripUnsafeChars(row.subject) || 'Automated message',
      senderAddress: stripUnsafeChars(row.senderAddress),
      senderDomain: stripUnsafeChars(row.merchantDomain),
      receivedLabel: clock ? fmtTime(clock, row.receivedAt) : '',
      forwardHref: `/browser/unmatched/receipts/${encodeURIComponent(row.id)}/forward`,
      forwarded: row.forwardedAt !== null,
    })),
    principalEmails: principalEmailRows.map((r) => r.email),
  };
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
          if (typeof opt === 'string' && opt.trim()) options.push({ label: stripUnsafeChars(opt), value: opt });
          else if (isRecord(opt) && typeof opt.label === 'string' && opt.label.trim()) {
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
    expiresLabel: clock && decision.expires_at ? fmtTime(clock, decision.expires_at) : '',
  };
}

function extractMultipartBoundary(contentType: string): string | undefined {
  const match = /^multipart\/form-data\s*;\s*.*boundary=(?:"([^"]+)"|([^\s;]+))/iu.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  return boundary && boundary.length <= 128 ? boundary : undefined;
}

const DASH_BYTE = 0x2d;
const CR_BYTE = 0x0d;
const LF_BYTE = 0x0a;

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

function parseMultipartFormData(
  body: Buffer,
  boundary: string,
): {
  readonly fields: Map<string, string>;
  readonly files: Array<{ readonly filename: string; readonly data: Buffer }>;
} {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');
  const fields = new Map<string, string>();
  const files: Array<{ readonly filename: string; readonly data: Buffer }> = [];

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
    const dispLine = body
      .subarray(partStart, headerEnd)
      .toString('utf8')
      .split('\r\n')
      .find((line) => line.toLowerCase().startsWith('content-disposition:'));
    const nameMatch = dispLine ? /\bname="([^"]+)"/u.exec(dispLine) : null;
    if (!dispLine || !nameMatch) throw new InvalidSubmission();
    const content = body.subarray(headerEnd + 4, partEnd);
    const filenameMatch = /\bfilename="([^"]*)"/u.exec(dispLine);
    if (filenameMatch) {
      if (!isSafeAttachmentName(filenameMatch[1])) throw new InvalidSubmission();
      files.push({ filename: filenameMatch[1], data: content });
    } else {
      fields.set(nameMatch[1], content.toString('utf8'));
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
    if (!(chunk instanceof Uint8Array)) throw new InvalidSubmission();
    total += chunk.byteLength;
    if (total > limit) throw new InvalidSubmission();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

function parseEpoch(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^\d+$/u.test(raw)) return Number(raw);
  throw new InvalidSubmission();
}

async function handleFileChooserUpload(
  request: IncomingMessage,
  response: ServerResponse,
  errandId: string,
  options: TakeoverPageHandlerOptions,
): Promise<void> {
  const origin = request.headers.origin;
  const secFetchSite = request.headers['sec-fetch-site'];
  const contentType = request.headers['content-type'];
  if (origin !== `https://${options.hostname}` || (secFetchSite !== undefined && secFetchSite !== 'same-origin')) {
    return refuse(response);
  }
  const boundary = typeof contentType === 'string' ? extractMultipartBoundary(contentType) : undefined;
  if (!boundary) return refuse(response);
  const upload = parseMultipartFormData(await readBoundedMultipartBody(request), boundary);
  if (FORBIDDEN_UPLOAD_KEYS.some((key) => upload.fields.has(key))) return refuse(response);
  const modalId = upload.fields.get('modalId') ?? '';
  const epochRaw = upload.fields.get('epoch') ?? '';
  const epoch = /^\d+$/u.test(epochRaw) ? Number(epochRaw) : NaN;
  const totalBytes = upload.files.reduce((sum, f) => sum + f.data.byteLength, 0);
  if (!modalId || !Number.isInteger(epoch) || upload.files.length === 0 || totalBytes > MAX_FILECHOOSER_UPLOAD_BYTES) {
    return refuse(response);
  }
  const errand = await new ErrandControlCoordinator(getDb()).getErrand(errandId);
  const pendingModal = errandCockpit.getPendingFileChooser(errandId, modalId);
  const activePage = errandCockpit.getActivePage(errandId);
  if (
    !errand ||
    errand.controller !== 'principal' ||
    errand.control_epoch !== epoch ||
    !pendingModal ||
    !activePage ||
    activePage.isClosed() ||
    (!pendingModal.isMultiple && upload.files.length > 1)
  ) {
    return refuse(response);
  }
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

  const staged: Array<{ readonly path: string; readonly remove: () => Promise<void> }> = [];
  try {
    for (let i = 0; i < upload.files.length; i += 1) {
      const file = upload.files[i];
      const fileDir = path.join(batchDir, String(i));
      await ensurePrivateDirectory(fileDir);
      const targetPath = path.join(fileDir, file.filename);
      const fd = await open(
        targetPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      staged.push({
        path: targetPath,
        remove: async () => {
          await unlink(targetPath).catch(() => undefined);
          await rmdir(fileDir).catch(() => undefined);
          await rmdir(batchDir).catch(() => undefined);
        },
      });
      try {
        await fd.writeFile(file.data);
        await fd.sync();
      } finally {
        await fd.close();
      }
    }
    const resolved = await errandCockpit.resolveFileChooser({
      errandId,
      modalId,
      expectedEpoch: epoch,
      filePaths: staged.map((e) => e.path),
    });
    if (!resolved.ok) {
      await Promise.all(staged.map((e) => e.remove()));
      await rm(batchDir, { recursive: true, force: true }).catch(() => undefined);
      return refuse(response);
    }
    for (const entry of staged) retainBrowserUpload(activePage, entry);
    sendJson(response, 200, { ok: true, count: staged.length });
  } catch (error) {
    await Promise.all(staged.map((e) => e.remove()));
    await rm(batchDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function handleErrandAction(
  response: ServerResponse,
  errandId: string,
  action: string,
  data: Record<string, unknown>,
): Promise<void> {
  const replyOk = (
    res: { ok: true; errand: BrowserErrandRow } | { ok: false; reason: string },
    extra?: (e: BrowserErrandRow) => Record<string, unknown>,
  ): void => {
    if (res.ok)
      sendJson(response, 200, {
        ok: true,
        controlEpoch: res.errand.control_epoch,
        ...(extra ? extra(res.errand) : {}),
      });
    else sendJson(response, 409, { ok: false, error: res.reason });
  };
  switch (action) {
    case 'claim': {
      const r = await beginErrandTakeoverClaim({ errandId, expectedEpoch: parseEpoch(data.epoch) });
      if (r.status === 'claimed') {
        sendJson(response, 200, { status: 'claimed', controlEpoch: r.errand.control_epoch, scoped3ds: r.scoped3ds });
      } else if (r.status === 'confirm_cancel_payment') {
        sendJson(response, 200, {
          status: 'confirm_cancel_payment',
          controlEpoch: r.errand.control_epoch,
          intentId: r.payment.intentId,
          amountLabel: r.payment.amountLabel,
          site: r.payment.site,
        });
      } else {
        sendJson(response, 409, {
          status: 'rejected',
          error: r.reason,
          ...(r.errand ? { controlEpoch: r.errand.control_epoch, controller: r.errand.controller } : {}),
          ...(r.leaseHolderErrandId ? { leaseHolderErrandId: r.leaseHolderErrandId } : {}),
        });
      }
      return;
    }
    case 'claim-confirm': {
      const r = await confirmErrandClaimWithPaymentCancel({ errandId, expectedEpoch: parseEpoch(data.epoch) });
      sendJson(
        response,
        r.status === 'claimed' ? 200 : 409,
        r.status === 'claimed'
          ? { status: 'claimed', controlEpoch: r.errand.control_epoch, scoped3ds: r.scoped3ds }
          : {
              status: 'failed',
              error: r.reason,
              ...(r.errand ? { controlEpoch: r.errand.control_epoch, controller: r.errand.controller } : {}),
              ...(r.leaseHolderErrandId ? { leaseHolderErrandId: r.leaseHolderErrandId } : {}),
            },
      );
      return;
    }
    case 'claim-abort':
      return replyOk(await abortErrandTakeoverClaim({ errandId, expectedEpoch: parseEpoch(data.epoch) }), (e) => ({
        controller: e.controller,
      }));
    case 'claim-device':
      return replyOk(await claimErrandControlOnDevice({ errandId, expectedEpoch: parseEpoch(data.epoch) }));
    case 'resume':
      return replyOk(await resumeErrandControl({ errandId, expectedEpoch: parseEpoch(data.epoch) }));
    case 'handback': {
      const mode = data.mode;
      if (mode !== 'continue' && mode !== 'finished' && mode !== 'keep_paused' && mode !== 'cancel') {
        throw new InvalidSubmission();
      }
      return replyOk(
        await handbackErrand({
          errandId,
          expectedEpoch: parseEpoch(data.epoch),
          mode: mode as ErrandHandbackMode,
          possibleSubmission: data.possibleSubmission === true,
        }),
        (e) => ({ controller: e.controller, effectState: e.effect_state }),
      );
    }
    case 'decide': {
      const decisionId = typeof data.decisionId === 'string' ? data.decisionId : '';
      const choice = typeof data.choice === 'string' ? data.choice : '';
      const customText = typeof data.customText === 'string' ? data.customText : undefined;
      if (!decisionId || (!choice && !customText)) throw new InvalidSubmission();
      return replyOk(
        await answerErrandDecision({
          errandId,
          decisionId,
          expectedEpoch: parseEpoch(data.epoch),
          answer: { choice, ...(customText ? { customText } : {}) },
          source: 'web',
        }),
        (e) => ({ controller: e.controller }),
      );
    }
    case 'open-principal': {
      const spawned = await spawnPrincipalErrandFromCurrent({
        sourceErrandId: errandId,
        currentUrl: typeof data.url === 'string' ? data.url : '',
      });
      sendJson(
        response,
        spawned.ok ? 200 : 400,
        spawned.ok
          ? { ok: true, errandId: spawned.errand.id, href: `/browser/${encodeURIComponent(spawned.errand.id)}` }
          : { ok: false, error: spawned.reason },
      );
      return;
    }
    case 'watch-action': {
      const watchId = typeof data.watchId === 'string' ? data.watchId : '';
      const op = data.op;
      if (!watchId || (op !== 'pause' && op !== 'cancel' && op !== 'rearm')) throw new InvalidSubmission();
      const db = getDb();
      if (!(await db.hasTable('gws_ea_browser_watches'))) return refuse(response);
      if (op === 'cancel') {
        const existing = await db.get<{ id: string; status: WatchStatus }>(
          'SELECT id, status FROM gws_ea_browser_watches WHERE id = ? AND job_id = ?',
          watchId,
          errandId,
        );
        if (!existing) {
          sendJson(response, 404, { ok: false, error: 'Watch not found.' });
          return;
        }
        if (
          existing.status !== 'awaiting_principal' &&
          existing.status !== 'armed' &&
          existing.status !== 'checking' &&
          existing.status !== 'triggered' &&
          existing.status !== 'preparing' &&
          existing.status !== 'blocked'
        ) {
          sendJson(response, 409, {
            ok: false,
            error: `Watch cannot be cancelled from ${existing.status}.`,
            status: existing.status,
          });
          return;
        }
        const updated = await applyPrincipalWatchAction({ errandId, watchId, op: 'cancel', db });
        if (!updated.ok) {
          sendJson(response, updated.reason === 'not_found' ? 404 : 409, { ok: false, error: updated.reason });
          return;
        }
        sendJson(response, 200, { ok: true, watchId: updated.watchId, status: updated.status });
        return;
      }

      const nextStatus: WatchStatus = op === 'pause' ? 'blocked' : 'armed';
      const nowMs = Date.now();
      const clock = op === 'rearm' ? await safePrincipalClock() : undefined;
      const outcome = await db.transaction(async () => {
        const existing = await db.get<WatchRow>(
          'SELECT * FROM gws_ea_browser_watches WHERE id = ? AND job_id = ?',
          watchId,
          errandId,
        );
        if (!existing) return { kind: 'not_found' as const };
        if (op === 'pause') {
          if (existing.status !== 'armed' && existing.status !== 'checking' && existing.status !== 'triggered') {
            return { kind: 'conflict' as const, status: existing.status };
          }
        } else {
          if (existing.status !== 'blocked') {
            return { kind: 'conflict' as const, status: existing.status };
          }
          const pausedByPrincipal = await isPrincipalPausedWatch(db, errandId, watchId, existing.updated_at);
          if (!pausedByPrincipal) {
            return { kind: 'host_blocked' as const, status: existing.status };
          }
          if (existing.on_match === 'wake_to_book' && (!existing.approval_id || !existing.approval_finished_at)) {
            return { kind: 'approval_required' as const, status: existing.status };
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
        const res =
          op === 'pause'
            ? await db.run(
                "UPDATE gws_ea_browser_watches SET status = 'blocked', pending_request_id = NULL, updated_at = ? WHERE id = ? AND job_id = ? AND status IN ('armed','checking','triggered')",
                transitionIso,
                watchId,
                errandId,
              )
            : await db.run(
                "UPDATE gws_ea_browser_watches SET status = 'armed', pending_request_id = NULL, next_check_at = ?, updated_at = ? WHERE id = ? AND job_id = ? AND status = 'blocked'",
                new Date(
                  watchStartAt(watchSitePolicy(existing.site), nowMs, watchReleases(existing), clock!),
                ).toISOString(),
                transitionIso,
                watchId,
                errandId,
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
      if (outcome.kind === 'approval_required') {
        sendJson(response, 409, { ok: false, error: 'approval_required', status: outcome.status });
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
    }
  }
}

/** Serves the principal-only `/browser` mount; re-checks verified principal identity on every request. */
export function createTakeoverPageHandler(options: TakeoverPageHandlerOptions): RequestListener {
  const hasLiveErrand = options.hasLiveErrand ?? ((id: string) => errandCockpit.hasLiveErrand(id));
  const loadShell = options.readShell ?? readShell;

  return (request, response) => {
    const serve = async (): Promise<void> => {
      const route = (request.url ?? '').split('?', 1)[0];
      const method = request.method ?? '';
      const isAuthed = (): Promise<boolean> => isPrincipalRequest(request, options.hostname, options.identity);

      const previewMatch = RECEIPT_PREVIEW_ROUTE.exec(route);
      if (previewMatch) {
        if ((method !== 'GET' && method !== 'HEAD') || !(await isAuthed())) return refuseSandboxed(response);
        const html = await readReceiptPreviewHtml(previewMatch[1], previewMatch[2], options.receiptsRootDir);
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

      const fileMatch = RECEIPT_FILE_ROUTE.exec(route);
      if (fileMatch) {
        if ((method !== 'GET' && method !== 'HEAD') || !(await isAuthed())) return refuseSandboxed(response);
        const file = await readReceiptAttachmentFile(fileMatch[1], fileMatch[2], fileMatch[3], options.receiptsRootDir);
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

      const forwardMatch = RECEIPT_FORWARD_ROUTE.exec(route);
      if (forwardMatch) {
        if (method !== 'POST' || !(await isAuthed()) || !sameOriginJson(request, options.hostname)) {
          return refuse(response);
        }
        if (!(await hasReceiptInScope(forwardMatch[1], forwardMatch[2]))) return refuse(response);
        const data = await readSubmission(request);
        const to = typeof data.to === 'string' && data.to.trim() !== '' ? data.to.trim() : undefined;
        const forwarded = await forwardPrivateReceiptToPrincipal({
          receiptId: forwardMatch[2],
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
        if (method !== 'POST' || !(await isAuthed())) return refuse(response);
        return handleFileChooserUpload(request, response, fileChooserMatch[1], options);
      }

      const statusMatch = STATUS_ROUTE.exec(route);
      if (statusMatch) {
        const secFetchSite = request.headers['sec-fetch-site'];
        if (method !== 'GET' || (secFetchSite !== undefined && secFetchSite !== 'same-origin') || !(await isAuthed())) {
          return refuse(response);
        }
        const db = getDb();
        if (await db.hasTable('gws_ea_browser_errands')) {
          const coordinator = new ErrandControlCoordinator(db);
          const errand = await coordinator.getErrand(statusMatch[1]);
          if (errand) {
            const [openDecision, pendingPayment] = await Promise.all([
              coordinator.getOpenDecision(errand.id),
              errand.controller === 'principal_claiming'
                ? getPendingPrePressPayment(errand.id)
                : Promise.resolve(undefined),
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
              live: hasLiveErrand(errand.id),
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
        return refuse(response);
      }

      const actionMatch = ERRAND_ACTION_ROUTE.exec(route);
      if (actionMatch) {
        if (method !== 'POST' || !(await isAuthed()) || !sameOriginJson(request, options.hostname)) {
          return refuse(response);
        }
        return handleErrandAction(response, actionMatch[1], actionMatch[2], await readSubmission(request));
      }

      if (
        (method !== 'GET' && method !== 'HEAD') ||
        (route !== '/browser' && !DETAIL_ROUTE.test(route)) ||
        !(await isAuthed())
      ) {
        return refuse(response);
      }
      const isHead = method === 'HEAD';
      const nonce = pageNonce();

      if (route === '/browser') {
        if (isHead) return sendPage(response, { status: 200, nonce, location: '/browser', body: undefined });
        const [shell, sections] = await Promise.all([loadShell(), loadErrandSections()]);
        const state: TakeoverPageState = { view: { kind: 'list', sections }, outcome: '', error: false };
        return sendPage(response, {
          status: 200,
          nonce,
          location: '/browser',
          body: renderTakeoverPage(state, shell, nonce),
        });
      }

      const id = DETAIL_ROUTE.exec(route)![1];
      const db = getDb();
      if (await db.hasTable('gws_ea_browser_errands')) {
        const coordinator = new ErrandControlCoordinator(db);
        const errand = await coordinator.getErrand(id);
        if (errand) {
          const liveTab = hasLiveErrand(id);
          const isStatic = STATIC_CONTROLLERS.has(errand.controller);
          const clock = isHead ? undefined : await safePrincipalClock();
          const [shell, receipts, principalEmails, sleepingWatchRow] = isHead
            ? [undefined, [], [], undefined]
            : await Promise.all([
                loadShell(),
                loadErrandReceipts(id, clock),
                db
                  .hasTable('gws_ea_principal_addresses')
                  .then((has) => (has ? listPrincipalAddresses(db).then((rows) => rows.map((r) => r.email)) : [])),
                !liveTab && !isStatic
                  ? db.hasTable('gws_ea_browser_watches').then((has) =>
                      has
                        ? db.get<{
                            id: string;
                            status: WatchStatus;
                            next_check_at: string | null;
                            site: string;
                            updated_at: string;
                          }>(
                            "SELECT id, status, next_check_at, site, updated_at FROM gws_ea_browser_watches WHERE job_id = ? AND status IN ('armed','awaiting_principal','checking','triggered','preparing','blocked') ORDER BY updated_at DESC LIMIT 1",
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
                nextCheckLabel: clock ? fmtTime(clock, sleepingWatchRow.next_check_at) : '',
              }
            : undefined;
          const common = {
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
            receipts,
            principalEmails,
          };
          if (isStatic || sleepingWatch) {
            const state: TakeoverPageState = {
              view: {
                kind: 'errand-static',
                item: {
                  ...common,
                  holdExpiresLabel: clock ? fmtTime(clock, errand.hold_expires_at) : '',
                  updatedLabel: clock ? fmtTime(clock, errand.updated_at) : '',
                  outcomeSummary: common.goal,
                  ...(sleepingWatch ? { watch: sleepingWatch } : {}),
                },
              },
              outcome: '',
              error: false,
            };
            return sendPage(response, {
              status: 200,
              nonce,
              location: `/browser/${id}`,
              frameSrcSelf: receipts.length > 0,
              body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
            });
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
                ...common,
                host: urlParts.host,
                path: urlParts.path,
                privateMode: errand.private_mode === 1,
                holdExpiresAt: errand.hold_expires_at ?? '',
                ...(pendingPayment ? { pendingPaymentAmount: pendingPayment.amountSummary } : {}),
                openDecision: parseDecisionView(openDecision, clock),
              },
            },
            outcome: '',
            error: false,
          };
          return sendPage(response, {
            status: 200,
            nonce,
            location: `/browser/${id}`,
            connectWebsocketHost: options.hostname,
            frameSrcSelf: receipts.length > 0,
            body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
          });
        }
      }

      const shell = isHead ? undefined : await loadShell();
      sendPage(response, {
        status: 404,
        nonce,
        location: `/browser/${id}`,
        body: shell
          ? renderTakeoverPage({ view: { kind: 'not-found' }, outcome: '', error: false }, shell, nonce)
          : undefined,
      });
    };

    handle(response, serve);
  };
}
