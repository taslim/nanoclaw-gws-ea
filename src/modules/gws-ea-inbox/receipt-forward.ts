/**
 * Handle-based verbatim raw-MIME receipt forwarding to verified principal email
 * addresses, plus raw RFC 5322 / MIME byte splitting shared with receipt capture.
 *
 * The host reads the captured receipt solely by opaque `receipt_id` from SQLite
 * and private disk storage (or fetches `format=raw` from Gmail on demand for
 * header-only unmatched recovery records). Container agents never touch raw
 * bearer URLs or attachment bytes, and recipients are strictly verified against
 * `principal_emails`.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import { browserRoot } from '../gws-ea-browser/availability.js';
import { browserReceiptsDir } from '../gws-ea-browser/paths.js';
import { getGwsEaProfile, principalRecognizer } from '../gws-ea-profile/db.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import { GoogleApiError, type GmailApi } from './gmail-api.js';
import { decodeEncodedWords, domainOf, newMessageId, normalizeAddress, oneLine, type MailHeader } from './mime.js';
import { activeInbox } from './runtime.js';
import { carriesMessageId } from './send.js';

/** Raw MIME body ceiling so base64/upload framing stays safely below Gmail's 25 MB limit. */
export const MAX_FORWARD_RAW_BODY_BYTES = 18 * 1024 * 1024;
const FORWARD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const RECENT_SENT_CHECKED = 10;

const ALLOWED_FORWARD_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['pdf', 'application/pdf'],
  ['pkpass', 'application/vnd.apple.pkpass'],
  ['ics', 'text/calendar'],
]);

const ALLOWED_FORWARD_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/vnd.apple.pkpass',
  'text/calendar',
]);

export interface RawMimePart {
  readonly rawBytes: Buffer;
  readonly headers: readonly MailHeader[];
  readonly headerText: string;
  readonly bodyBytes: Buffer;
  readonly contentType: string;
  readonly mimeType: string;
  readonly boundary?: string;
  readonly contentTransferEncoding: string;
  readonly contentDisposition: string;
  readonly filename: string;
  readonly contentId?: string;
}

export interface BrowserReceiptDbRow {
  readonly id: string;
  readonly errand_id: string | null;
  readonly matched_status: 'matched' | 'unmatched';
  readonly gmail_message_id: string;
  readonly rfc822_message_id: string | null;
  readonly merchant_domain: string;
  readonly sender_address: string;
  readonly recipient_address: string;
  readonly subject: string;
  readonly received_at: string;
  readonly raw_mime_path: string | null;
  readonly raw_mime_bytes: number;
  readonly sanitized_html_path: string | null;
  readonly scrubbed_text: string;
  readonly links_json: string;
  readonly attachments_json: string;
  readonly forward_target_email: string | null;
  readonly forward_rfc822_message_id: string | null;
  readonly forward_message_id: string | null;
  readonly forwarded_at: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

export type ForwardReceiptResult =
  | {
      readonly ok: true;
      readonly receiptId: string;
      readonly to: string;
      readonly gmailMessageId: string;
      readonly rfc822MessageId: string;
      readonly forwardedAt: string;
      readonly alreadyForwarded: boolean;
      readonly omittedAttachments: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'not_found'
        | 'no_principal_email'
        | 'ambiguous_recipient'
        | 'unverified_recipient'
        | 'inbox_unavailable'
        | 'raw_unavailable';
      readonly message: string;
      readonly principalEmails?: readonly string[];
    };

export interface ForwardReceiptInput {
  readonly receiptId: string;
  readonly to?: string;
  readonly gmail?: GmailApi;
  readonly assistantAddress?: string;
  readonly browserRootDir?: string;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Raw RFC 5322 / MIME parsing (byte-preserving)
// ---------------------------------------------------------------------------

function findHeaderBodySplit(raw: Buffer): { readonly headerEnd: number; readonly bodyStart: number } | undefined {
  const crlf = raw.indexOf(Buffer.from('\r\n\r\n', 'latin1'));
  const lf = raw.indexOf(Buffer.from('\n\n', 'latin1'));
  if (crlf === -1 && lf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { headerEnd: crlf, bodyStart: crlf + 4 };
  }
  return { headerEnd: lf, bodyStart: lf + 2 };
}

function parseRawHeaders(headerText: string): MailHeader[] {
  const unfolded = headerText.replace(/\r?\n[ \t]+/gu, ' ');
  const headers: MailHeader[] = [];
  for (const line of unfolded.split(/\r?\n/u)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({
      name: line.slice(0, colon).trim(),
      value: line.slice(colon + 1).trim(),
    });
  }
  return headers;
}

function rawHeaderValue(headers: readonly MailHeader[], name: string): string | undefined {
  const wanted = name.toLowerCase();
  return headers.find((header) => header.name.toLowerCase() === wanted)?.value;
}

function extractMimeParam(headerValue: string, param: string): string | undefined {
  const escaped = param.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const starRegex = new RegExp(`(?:^|;)\\s*${escaped}\\*\\s*=\\s*([^;]+)`, 'iu');
  const starMatch = starRegex.exec(headerValue);
  if (starMatch?.[1]) {
    const raw = starMatch[1].trim().replace(/^"|"$/gu, '');
    const parts = raw.split("'");
    if (parts.length >= 3) {
      const encoded = parts.slice(2).join("'");
      /* eslint-disable no-catch-all/no-catch-all -- tolerate malformed RFC 2231 percent escapes */
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }
  }
  const plainRegex = new RegExp(`(?:^|;)\\s*${escaped}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'iu');
  const plainMatch = plainRegex.exec(headerValue);
  const value = plainMatch?.[1] ?? plainMatch?.[2];
  return value === undefined ? undefined : decodeEncodedWords(value.trim());
}

export function splitRawMimeMessage(raw: Buffer): RawMimePart | undefined {
  const split = findHeaderBodySplit(raw);
  if (!split) return undefined;
  const headerText = raw.subarray(0, split.headerEnd).toString('latin1');
  const bodyBytes = raw.subarray(split.bodyStart);
  const headers = parseRawHeaders(headerText);
  const contentType = rawHeaderValue(headers, 'Content-Type') ?? 'text/plain; charset=utf-8';
  const mimeType = contentType.split(';')[0]?.trim().toLowerCase() ?? 'text/plain';
  const boundary = mimeType.startsWith('multipart/') ? extractMimeParam(contentType, 'boundary') : undefined;
  const contentTransferEncoding = (rawHeaderValue(headers, 'Content-Transfer-Encoding') ?? '7bit').trim().toLowerCase();
  const contentDisposition = rawHeaderValue(headers, 'Content-Disposition') ?? '';
  const filename = extractMimeParam(contentDisposition, 'filename') ?? extractMimeParam(contentType, 'name') ?? '';
  const rawCid = rawHeaderValue(headers, 'Content-ID')?.trim();
  const contentId = rawCid ? rawCid.replace(/^<|>$/gu, '').trim() : undefined;

  return {
    rawBytes: raw,
    headers,
    headerText,
    bodyBytes,
    contentType,
    mimeType,
    ...(boundary ? { boundary } : {}),
    contentTransferEncoding,
    contentDisposition,
    filename,
    ...(contentId ? { contentId } : {}),
  };
}

export function splitMultipartParts(body: Buffer, boundary: string): RawMimePart[] {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const parts: RawMimePart[] = [];
  let searchFrom = 0;

  while (searchFrom < body.length) {
    const start = body.indexOf(delimiter, searchFrom);
    if (start === -1) break;
    const afterDelimiter = start + delimiter.length;
    if (body[afterDelimiter] === 0x2d && body[afterDelimiter + 1] === 0x2d) {
      break; // closing --boundary--
    }
    let partStart = afterDelimiter;
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) partStart += 2;
    else if (body[partStart] === 0x0a) partStart += 1;
    else {
      searchFrom = afterDelimiter;
      continue;
    }

    const next = body.indexOf(delimiter, partStart);
    if (next === -1) break;
    let partEnd = next;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (partEnd >= 1 && body[partEnd - 1] === 0x0a) partEnd -= 1;

    const slice = body.subarray(partStart, partEnd);
    const parsed = splitRawMimeMessage(slice);
    if (parsed) parts.push(parsed);
    searchFrom = next;
  }

  return parts;
}

export function decodeRawMimePartBody(part: RawMimePart): Buffer {
  const enc = part.contentTransferEncoding;
  if (enc === 'base64') {
    const clean = part.bodyBytes.toString('latin1').replace(/\s+/gu, '');
    return Buffer.from(clean, 'base64');
  }
  if (enc === 'quoted-printable') {
    const text = part.bodyBytes.toString('latin1').replace(/=\r?\n/gu, '');
    const bytes: number[] = [];
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '=' && /^[0-9A-Fa-f]{2}$/u.test(text.slice(i + 1, i + 3))) {
        bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(text.charCodeAt(i) & 0xff);
      }
    }
    return Buffer.from(bytes);
  }
  return part.bodyBytes;
}

/** Recursively walks a raw RFC 5322 message and returns all leaf MIME parts. */
export function extractRawMimeLeafParts(raw: Buffer, maxDepth = 6): RawMimePart[] {
  const root = splitRawMimeMessage(raw);
  if (!root) return [];
  const leaves: RawMimePart[] = [];
  const walk = (part: RawMimePart, depth: number): void => {
    if (depth > maxDepth) return;
    if (part.mimeType.startsWith('multipart/') && part.boundary) {
      for (const child of splitMultipartParts(part.bodyBytes, part.boundary)) {
        walk(child, depth + 1);
      }
      return;
    }
    leaves.push(part);
  };
  walk(root, 0);
  return leaves;
}

// ---------------------------------------------------------------------------
// Verbatim raw-MIME forward composer
// ---------------------------------------------------------------------------

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatRfc5322Date(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
  );
}

function encodeHeaderWord(value: string): string {
  const clean = oneLine(value);
  if (/^[\x20-\x7e]*$/u.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function escapeBannerHtml(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

function formatMailbox(address: string, displayName?: string | null): string {
  const cleanName = displayName ? oneLine(displayName) : '';
  if (!cleanName) return address;
  return `${encodeHeaderWord(cleanName)} <${address}>`;
}

function canonicalAllowedAttachmentMime(part: RawMimePart): string | undefined {
  const ext = /\.([A-Za-z0-9]+)$/u.exec(part.filename)?.[1]?.toLowerCase() ?? '';
  const byExt = ALLOWED_FORWARD_EXTENSIONS.get(ext);
  if (byExt !== undefined) {
    if (
      part.mimeType === byExt ||
      part.mimeType === 'application/octet-stream' ||
      (ext === 'pkpass' && part.mimeType === 'application/zip')
    ) {
      return byExt;
    }
    return undefined;
  }
  return ALLOWED_FORWARD_MIMES.has(part.mimeType) ? part.mimeType : undefined;
}

function isBodySubtreePart(part: RawMimePart): boolean {
  const disp = part.contentDisposition.trim().toLowerCase();
  if (disp.startsWith('attachment')) return false;
  if (part.mimeType === 'text/plain' || part.mimeType === 'text/html') return part.filename === '';
  return (
    part.mimeType === 'multipart/alternative' ||
    part.mimeType === 'multipart/related' ||
    part.mimeType === 'multipart/signed'
  );
}

function rewritePartContentType(part: RawMimePart, nextMimeType: string): Buffer {
  if (part.mimeType === nextMimeType) return part.rawBytes;
  const split = findHeaderBodySplit(part.rawBytes);
  if (!split) return part.rawBytes;
  const lines = part.headerText.split(/\r?\n/u);
  let replaced = false;
  const updated = lines.map((line) => {
    if (!replaced && /^content-type\s*:/iu.test(line)) {
      replaced = true;
      const semi = line.indexOf(';');
      const params = semi >= 0 ? line.slice(semi) : '';
      return `Content-Type: ${nextMimeType}${params}`;
    }
    return line;
  });
  return Buffer.concat([Buffer.from(`${updated.join('\r\n')}\r\n\r\n`, 'latin1'), part.bodyBytes]);
}

function buildBannerPart(input: {
  readonly row: BrowserReceiptDbRow;
  readonly browserLink: string | undefined;
  readonly omittedAttachments: readonly string[];
  readonly fallbackText?: string;
}): Buffer {
  const boundary = `=_banner_${randomBytes(10).toString('hex')}`;
  const lines = [
    `Forwarded receipt from ${oneLine(input.row.sender_address)} (verified domain: ${oneLine(input.row.merchant_domain)})`,
    `Original subject: ${oneLine(input.row.subject)}`,
    `Received: ${oneLine(input.row.received_at)}`,
  ];
  if (input.omittedAttachments.length > 0) {
    lines.push(
      `Attachments too large for email (${input.omittedAttachments.join(', ')}) remain available to download on your browser page${input.browserLink ? `: ${input.browserLink}` : '.'}`,
    );
  } else if (input.browserLink) {
    lines.push(`Private browser copy: ${input.browserLink}`);
  }
  if (input.fallbackText) {
    lines.push('', input.fallbackText);
  }
  const plain = lines.join('\r\n');
  const htmlParts = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;font-size:13px;line-height:1.45;color:#333;background:#f5f6f8;border:1px solid #d9dde4;border-radius:8px;padding:12px 14px;margin-bottom:14px">`,
    `<div><strong>Forwarded receipt</strong> from <code>${escapeBannerHtml(oneLine(input.row.sender_address))}</code> (verified domain: <strong>${escapeBannerHtml(oneLine(input.row.merchant_domain))}</strong>)</div>`,
    `<div>Original subject: ${escapeBannerHtml(oneLine(input.row.subject))}</div>`,
  ];
  if (input.omittedAttachments.length > 0) {
    const label = escapeBannerHtml(input.omittedAttachments.join(', '));
    htmlParts.push(
      `<div style="margin-top:6px">Attachments too large for email (${label}) remain downloadable ${
        input.browserLink
          ? `<a href="${escapeBannerHtml(input.browserLink)}" rel="noopener noreferrer">on your browser page</a>.`
          : 'on your browser page.'
      }</div>`,
    );
  } else if (input.browserLink) {
    htmlParts.push(
      `<div style="margin-top:6px"><a href="${escapeBannerHtml(input.browserLink)}" rel="noopener noreferrer">Open private browser copy</a></div>`,
    );
  }
  if (input.fallbackText) {
    htmlParts.push(`<pre style="white-space:pre-wrap;margin-top:10px">${escapeBannerHtml(input.fallbackText)}</pre>`);
  }
  htmlParts.push('</div>');
  const html = htmlParts.join('');

  return Buffer.from(
    [
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      plain,
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      html,
      `--${boundary}--`,
    ].join('\r\n'),
    'utf8',
  );
}

export function composeForwardedReceiptMime(input: {
  readonly row: BrowserReceiptDbRow;
  readonly rawMime: Buffer;
  readonly fromAddress: string;
  readonly fromDisplayName?: string | null;
  readonly toAddress: string;
  readonly rfc822MessageId: string;
  readonly date: Date;
  readonly browserLink?: string;
  readonly maxBodyBytes?: number;
}): { readonly mime: Buffer; readonly omittedAttachments: readonly string[] } {
  const maxBodyBytes = input.maxBodyBytes ?? MAX_FORWARD_RAW_BODY_BYTES;
  const omittedAttachments: string[] = [];
  const forwardedParts: Buffer[] = [];
  let usedBytes = 0;

  const parsed = splitRawMimeMessage(input.rawMime);
  const attachPartIfWithinBudget = (partBytes: Buffer, label?: string): boolean => {
    if (usedBytes + partBytes.byteLength > maxBodyBytes) {
      if (label) omittedAttachments.push(label);
      return false;
    }
    forwardedParts.push(partBytes);
    usedBytes += partBytes.byteLength;
    return true;
  };

  if (parsed && parsed.mimeType === 'multipart/mixed' && parsed.boundary) {
    const children = splitMultipartParts(parsed.bodyBytes, parsed.boundary);
    for (const child of children) {
      if (isBodySubtreePart(child)) {
        attachPartIfWithinBudget(child.rawBytes);
        continue;
      }
      const allowedMime = canonicalAllowedAttachmentMime(child);
      if (!allowedMime) continue;
      const rewritten = rewritePartContentType(child, allowedMime);
      const label = child.filename || allowedMime;
      attachPartIfWithinBudget(rewritten, label);
    }
  } else if (
    parsed &&
    (parsed.mimeType === 'multipart/related' ||
      parsed.mimeType === 'multipart/alternative' ||
      parsed.mimeType === 'multipart/signed' ||
      parsed.mimeType === 'text/html' ||
      parsed.mimeType === 'text/plain') &&
    parsed.bodyBytes.byteLength <= maxBodyBytes
  ) {
    const subtreeHeaders = [`Content-Type: ${oneLine(parsed.contentType)}`];
    if (parsed.contentTransferEncoding && parsed.contentTransferEncoding !== '7bit') {
      subtreeHeaders.push(`Content-Transfer-Encoding: ${oneLine(parsed.contentTransferEncoding)}`);
    }
    const subtreePart = Buffer.concat([
      Buffer.from(`${subtreeHeaders.join('\r\n')}\r\n\r\n`, 'latin1'),
      parsed.bodyBytes,
    ]);
    attachPartIfWithinBudget(subtreePart);
  } else if (input.rawMime.byteLength <= maxBodyBytes) {
    const rfc822Part = Buffer.concat([
      Buffer.from(
        [
          'Content-Type: message/rfc822; name="receipt.eml"',
          'Content-Disposition: attachment; filename="receipt.eml"',
          'Content-Transfer-Encoding: 8bit',
          '',
          '',
        ].join('\r\n'),
        'latin1',
      ),
      input.rawMime,
    ]);
    attachPartIfWithinBudget(rfc822Part);
  } else {
    omittedAttachments.push('original message (>18 MB)');
  }

  const bannerPart = buildBannerPart({
    row: input.row,
    browserLink: input.browserLink,
    omittedAttachments,
    ...(forwardedParts.length === 0 && input.row.scrubbed_text ? { fallbackText: input.row.scrubbed_text } : {}),
  });

  const outerBoundary = `=_fwd_${randomBytes(12).toString('hex')}`;
  const subjectText = oneLine(input.row.subject);
  const subject = /^fwd?:/iu.test(subjectText) ? subjectText : `Fwd: ${subjectText || 'Receipt'}`;

  const outerHeaders = [
    `From: ${formatMailbox(input.fromAddress, input.fromDisplayName)}`,
    `To: ${input.toAddress}`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${formatRfc5322Date(input.date)}`,
    `Message-ID: ${input.rfc822MessageId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${outerBoundary}"`,
    '',
    '',
  ].join('\r\n');

  const chunks: Buffer[] = [Buffer.from(outerHeaders, 'latin1')];
  for (const part of [bannerPart, ...forwardedParts]) {
    chunks.push(Buffer.from(`--${outerBoundary}\r\n`, 'latin1'));
    chunks.push(part);
    chunks.push(Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${outerBoundary}--\r\n`, 'latin1'));

  return { mime: Buffer.concat(chunks), omittedAttachments };
}

// ---------------------------------------------------------------------------
// Crash-safe Gmail reconciliation & private file loading
// ---------------------------------------------------------------------------

async function findForwardedInGmail(
  gmail: GmailApi,
  rfc822MessageId: string,
): Promise<{ readonly id: string; readonly threadId: string } | undefined> {
  const bare = rfc822MessageId.slice(1, -1);
  const candidates = [
    ...(await gmail.listMessages({ q: `rfc822msgid:${bare}`, maxResults: 5 })),
    ...(await gmail.listMessages({ labelIds: ['SENT'], maxResults: RECENT_SENT_CHECKED })),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const meta = await gmail.getMessage(candidate.id, 'metadata');
    if (meta && carriesMessageId(meta.payload?.headers ?? [], rfc822MessageId)) {
      return { id: meta.id, threadId: meta.threadId };
    }
  }
  return undefined;
}

async function sendMediaWithReconciliation(
  gmail: GmailApi,
  mime: Buffer,
  rfc822MessageId: string,
  sleep: (ms: number) => Promise<void>,
): Promise<{ readonly id: string; readonly threadId: string }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return gmail.sendRawMedia
        ? await gmail.sendRawMedia({ mime })
        : await gmail.send({ raw: mime.toString('base64url') });
    } catch (error) {
      if (error instanceof GoogleApiError && !error.retryable) throw error;
      const delay = FORWARD_RETRY_DELAYS_MS[attempt];
      log.warn('Gmail may not have taken a forwarded receipt; reconciling by Message-ID', {
        ...(error instanceof GoogleApiError ? { status: error.status } : {}),
        attempt,
      });
      if (delay !== undefined) await sleep(delay);
      const found = await findForwardedInGmail(gmail, rfc822MessageId);
      if (found) return found;
      if (!(error instanceof GoogleApiError) || delay === undefined) throw error;
    }
  }
}

async function readStoredRawMime(rawMimePath: string, receiptsRoot: string): Promise<Buffer | undefined> {
  const resolvedRoot = path.resolve(receiptsRoot);
  const resolvedFile = path.resolve(rawMimePath);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  /* eslint-disable no-catch-all/no-catch-all -- missing/evicted blob falls back cleanly to Gmail format=raw */
  try {
    const stat = await lstat(resolvedFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return undefined;
    const handle = await open(resolvedFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function optionalBrowserLink(errandId: string | null): Promise<string | undefined> {
  if (!errandId) return undefined;
  /* eslint-disable no-catch-all/no-catch-all -- forwarding succeeds even when web policy is absent or unreadable */
  try {
    const policy = await readWebPolicy();
    if (policy.status !== 'enabled' || !policy.config.hostname) return undefined;
    return `https://${policy.config.hostname}/browser/${encodeURIComponent(errandId)}`;
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

// ---------------------------------------------------------------------------
// Host entrypoint
// ---------------------------------------------------------------------------

/**
 * Forwards a captured private receipt verbatim to a verified principal email
 * address via Gmail media upload (`message/rfc822`), reconciling crash retries
 * via `rfc822msgid:` and never depending on `gws-ea-web` availability.
 */
export async function forwardPrivateReceiptToPrincipal(input: ForwardReceiptInput): Promise<ForwardReceiptResult> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_receipts'))) {
    return { ok: false, code: 'not_found', message: 'Receipt not found.' };
  }
  const row = await db.get<BrowserReceiptDbRow>('SELECT * FROM gws_ea_browser_receipts WHERE id = ?', input.receiptId);
  if (!row) {
    return { ok: false, code: 'not_found', message: 'Receipt not found.' };
  }

  const profile = await getGwsEaProfile();
  const principalEmails = profile.principal_emails;
  if (principalEmails.length === 0) {
    return {
      ok: false,
      code: 'no_principal_email',
      message: 'No verified principal email address is configured.',
    };
  }

  let targetEmail: string;
  if (input.to === undefined || input.to.trim() === '') {
    if (principalEmails.length === 1) {
      targetEmail = principalEmails[0]!;
    } else {
      return {
        ok: false,
        code: 'ambiguous_recipient',
        message: `Multiple verified principal email addresses exist (${principalEmails.join(', ')}); specify which one in "to".`,
        principalEmails,
      };
    }
  } else {
    const normalized = normalizeAddress(input.to);
    const matched = normalized ? principalRecognizer(principalEmails).resolve(normalized) : undefined;
    if (!matched) {
      return {
        ok: false,
        code: 'unverified_recipient',
        message: 'Receipts can only be forwarded to one of the principal’s verified email addresses.',
        principalEmails,
      };
    }
    targetEmail = matched;
  }

  const inbox = activeInbox();
  const gmail = input.gmail ?? inbox?.gmail;
  if (!gmail) {
    return {
      ok: false,
      code: 'inbox_unavailable',
      message: 'The Gmail inbox is not connected right now.',
    };
  }
  const now = input.now ?? inbox?.now ?? (() => new Date());
  const sleep =
    input.sleep ?? inbox?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  // Idempotent return if already forwarded to the same verified principal email.
  if (row.forward_message_id && row.forward_target_email === targetEmail) {
    return {
      ok: true,
      receiptId: row.id,
      to: targetEmail,
      gmailMessageId: row.forward_message_id,
      rfc822MessageId: row.forward_rfc822_message_id ?? '',
      forwardedAt: row.forwarded_at ?? now().toISOString(),
      alreadyForwarded: true,
      omittedAttachments: [],
    };
  }

  // Crash recovery: if a prior attempt allocated a Message-ID for this target before Gmail confirmed,
  // check Gmail before sending again so we never emit duplicate forwards.
  let rfc822MessageId: string | undefined;
  if (row.forward_rfc822_message_id && row.forward_target_email === targetEmail) {
    const existing = await findForwardedInGmail(gmail, row.forward_rfc822_message_id);
    if (existing) {
      const at = now().toISOString();
      await db.run(
        `UPDATE gws_ea_browser_receipts
         SET forward_message_id = ?, forwarded_at = ?
         WHERE id = ?`,
        existing.id,
        at,
        row.id,
      );
      return {
        ok: true,
        receiptId: row.id,
        to: targetEmail,
        gmailMessageId: existing.id,
        rfc822MessageId: row.forward_rfc822_message_id,
        forwardedAt: at,
        alreadyForwarded: true,
        omittedAttachments: [],
      };
    }
    rfc822MessageId = row.forward_rfc822_message_id;
  }

  // Load intact raw MIME from private disk storage, or fall back to Gmail `format=raw` (e.g. 30-day unmatched mail).
  const rootDir = input.browserRootDir ?? browserRoot();
  let rawMime: Buffer | undefined;
  if (row.raw_mime_path && rootDir) {
    rawMime = await readStoredRawMime(row.raw_mime_path, browserReceiptsDir(rootDir));
  }
  if (!rawMime) {
    const fetched = await gmail.getMessage(row.gmail_message_id, 'raw');
    if (fetched?.raw) {
      rawMime = Buffer.from(fetched.raw, 'base64url');
    }
  }
  if (!rawMime) {
    return {
      ok: false,
      code: 'raw_unavailable',
      message: 'The original confirmation email is no longer available in Gmail or local storage.',
    };
  }

  const fromAddress =
    input.assistantAddress ??
    (inbox
      ? await inbox.gmailAddress()
      : (profile.assistant_workspace_email ?? (await gmail.getProfile()).emailAddress.toLowerCase()));

  if (!rfc822MessageId) {
    rfc822MessageId = newMessageId(domainOf(fromAddress));
    await db.run(
      `UPDATE gws_ea_browser_receipts
       SET forward_target_email = ?, forward_rfc822_message_id = ?, forward_message_id = NULL
       WHERE id = ?`,
      targetEmail,
      rfc822MessageId,
      row.id,
    );
  }

  const at = now();
  const browserLink = await optionalBrowserLink(row.errand_id);
  const { mime, omittedAttachments } = composeForwardedReceiptMime({
    row,
    rawMime,
    fromAddress,
    fromDisplayName: profile.assistant_display_name,
    toAddress: targetEmail,
    rfc822MessageId,
    date: at,
    ...(browserLink ? { browserLink } : {}),
  });

  const sent = await sendMediaWithReconciliation(gmail, mime, rfc822MessageId, sleep);
  const forwardedAt = now().toISOString();
  await db.run(
    `UPDATE gws_ea_browser_receipts
     SET forward_target_email = ?, forward_rfc822_message_id = ?, forward_message_id = ?, forwarded_at = ?
     WHERE id = ?`,
    targetEmail,
    rfc822MessageId,
    sent.id,
    forwardedAt,
    row.id,
  );

  return {
    ok: true,
    receiptId: row.id,
    to: targetEmail,
    gmailMessageId: sent.id,
    rfc822MessageId,
    forwardedAt,
    alreadyForwarded: false,
    omittedAttachments,
  };
}
