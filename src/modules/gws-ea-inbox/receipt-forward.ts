import { randomBytes } from 'node:crypto';

import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import { formatLocalTime } from '../../timezone.js';
import { browserRoot } from '../gws-ea-browser/availability.js';
import { browserReceiptsDir, readConfinedPrivateFile } from '../gws-ea-browser/paths.js';
import { detectSafeRasterImageMime } from '../gws-ea-browser/receipts.js';
import { loadPrincipalClock } from '../gws-ea-browser/watch-policy.js';
import { getGwsEaProfile, principalRecognizer } from '../gws-ea-profile/db.js';
import { escapeHtml } from '../gws-ea-web/kit/html.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import { GoogleApiError, type GmailApi } from './gmail-api.js';
import {
  decodeEncodedWords,
  domainOf,
  headerText,
  headerValue,
  mailboxText,
  mailDate,
  newMessageId,
  normalizeAddress,
  oneLine,
  type MailHeader,
} from './mime.js';
import { activeInbox } from './runtime.js';
import { carriesMessageId } from './send.js';

/** Raw MIME body ceiling so base64/upload framing stays safely below Gmail's 25 MB limit. */
export const MAX_FORWARD_RAW_BODY_BYTES = 18 * 1024 * 1024;
const FORWARD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const RECENT_SENT_CHECKED = 10;
const DASH_BYTE = 0x2d;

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

function extractMimeParam(rawValue: string, param: string): string | undefined {
  const escaped = param.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const starRegex = new RegExp(`(?:^|;)\\s*${escaped}\\*\\s*=\\s*([^;]+)`, 'iu');
  const starMatch = starRegex.exec(rawValue);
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
  const plainMatch = plainRegex.exec(rawValue);
  const value = plainMatch?.[1] ?? plainMatch?.[2];
  return value === undefined ? undefined : decodeEncodedWords(value.trim());
}

export function splitRawMimeMessage(raw: Buffer): RawMimePart | undefined {
  const split = findHeaderBodySplit(raw);
  if (!split) return undefined;
  const headerText = raw.subarray(0, split.headerEnd).toString('latin1');
  const bodyBytes = raw.subarray(split.bodyStart);
  const headers = parseRawHeaders(headerText);
  const contentType = headerValue(headers, 'Content-Type') ?? 'text/plain; charset=utf-8';
  const mimeType = contentType.split(';')[0]?.trim().toLowerCase() ?? 'text/plain';
  const boundary = mimeType.startsWith('multipart/') ? extractMimeParam(contentType, 'boundary') : undefined;
  const contentTransferEncoding = (headerValue(headers, 'Content-Transfer-Encoding') ?? '7bit').trim().toLowerCase();
  const contentDisposition = headerValue(headers, 'Content-Disposition') ?? '';
  const filename = extractMimeParam(contentDisposition, 'filename') ?? extractMimeParam(contentType, 'name') ?? '';
  const rawCid = headerValue(headers, 'Content-ID')?.trim();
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
    if (body[afterDelimiter] === DASH_BYTE && body[afterDelimiter + 1] === DASH_BYTE) {
      break;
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

function isSafeTextBodyPart(part: RawMimePart): boolean {
  const disp = part.contentDisposition.trim().toLowerCase();
  if (disp.startsWith('attachment')) return false;
  return (part.mimeType === 'text/plain' || part.mimeType === 'text/html') && part.filename === '';
}

function buildMinimalLeafPart(contentType: string, part: RawMimePart, extraHeaders: readonly string[] = []): Buffer {
  const headers = [`Content-Type: ${oneLine(contentType)}`];
  if (part.contentTransferEncoding && part.contentTransferEncoding !== '7bit') {
    headers.push(`Content-Transfer-Encoding: ${oneLine(part.contentTransferEncoding)}`);
  }
  for (const h of extraHeaders) headers.push(h);
  return Buffer.concat([Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'latin1'), part.bodyBytes]);
}

function sanitizeInlineImagePart(part: RawMimePart): Buffer | undefined {
  const disp = part.contentDisposition.trim().toLowerCase();
  if (disp.startsWith('attachment')) return undefined;
  if (!part.contentId && !part.mimeType.startsWith('image/')) return undefined;
  const decoded = decodeRawMimePartBody(part);
  const safeMime = detectSafeRasterImageMime(decoded);
  if (!safeMime) return undefined;
  const extra: string[] = ['Content-Disposition: inline'];
  if (part.contentId) extra.push(`Content-ID: <${oneLine(part.contentId)}>`);
  return buildMinimalLeafPart(safeMime, part, extra);
}

const MAX_FORWARD_MIME_DEPTH = 6;
const MAX_FORWARD_MIME_PARTS = 64;

function wrapMultipart(subtype: 'related' | 'alternative' | 'mixed', parts: readonly Buffer[]): Buffer {
  const boundary = `=_fwd_sub_${randomBytes(10).toString('hex')}`;
  const chunks: Buffer[] = [
    Buffer.from(`Content-Type: multipart/${subtype}; boundary="${boundary}"\r\n\r\n`, 'latin1'),
  ];
  for (const child of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'latin1'));
    chunks.push(child);
    chunks.push(Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${boundary}--`, 'latin1'));
  return Buffer.concat(chunks);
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
  readonly timezone: string;
  readonly fallbackText?: string;
}): Buffer {
  const boundary = `=_banner_${randomBytes(10).toString('hex')}`;
  const receivedLabel = formatLocalTime(input.row.received_at, input.timezone);
  const lines = [
    `Forwarded receipt from ${oneLine(input.row.sender_address)} (verified domain: ${oneLine(input.row.merchant_domain)})`,
    `Original subject: ${oneLine(input.row.subject)}`,
    `Received: ${oneLine(receivedLabel)}`,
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
    `<div><strong>Forwarded receipt</strong> from <code>${escapeHtml(oneLine(input.row.sender_address))}</code> (verified domain: <strong>${escapeHtml(oneLine(input.row.merchant_domain))}</strong>)</div>`,
    `<div>Original subject: ${escapeHtml(oneLine(input.row.subject))}</div>`,
  ];
  if (input.omittedAttachments.length > 0) {
    const label = escapeHtml(input.omittedAttachments.join(', '));
    htmlParts.push(
      `<div style="margin-top:6px">Attachments too large for email (${label}) remain downloadable ${
        input.browserLink
          ? `<a href="${escapeHtml(input.browserLink)}" rel="noopener noreferrer">on your browser page</a>.`
          : 'on your browser page.'
      }</div>`,
    );
  } else if (input.browserLink) {
    htmlParts.push(
      `<div style="margin-top:6px"><a href="${escapeHtml(input.browserLink)}" rel="noopener noreferrer">Open private browser copy</a></div>`,
    );
  }
  if (input.fallbackText) {
    htmlParts.push(`<pre style="white-space:pre-wrap;margin-top:10px">${escapeHtml(input.fallbackText)}</pre>`);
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
  readonly timezone?: string;
}): { readonly mime: Buffer; readonly omittedAttachments: readonly string[] } {
  const maxBodyBytes = input.maxBodyBytes ?? MAX_FORWARD_RAW_BODY_BYTES;
  const omittedAttachments: string[] = [];
  const forwardedParts: Buffer[] = [];
  let usedBytes = 0;
  let inspectedParts = 0;

  const tryReserveBytes = (partBytes: Buffer, label?: string): Buffer | undefined => {
    if (usedBytes + partBytes.byteLength > maxBodyBytes) {
      if (label) omittedAttachments.push(label);
      return undefined;
    }
    usedBytes += partBytes.byteLength;
    return partBytes;
  };

  const sanitizePart = (part: RawMimePart, depth: number): Buffer[] => {
    if (depth > MAX_FORWARD_MIME_DEPTH || inspectedParts >= MAX_FORWARD_MIME_PARTS) return [];
    inspectedParts += 1;
    if (
      (part.mimeType === 'multipart/mixed' ||
        part.mimeType === 'multipart/related' ||
        part.mimeType === 'multipart/alternative' ||
        part.mimeType === 'multipart/signed') &&
      part.boundary
    ) {
      const children = splitMultipartParts(part.bodyBytes, part.boundary);
      if (part.mimeType === 'multipart/signed') {
        const out: Buffer[] = [];
        for (const child of children) {
          if (child.mimeType === 'application/pgp-signature' || child.mimeType === 'application/pkcs7-signature') {
            continue;
          }
          out.push(...sanitizePart(child, depth + 1));
        }
        return out;
      }
      if (part.mimeType === 'multipart/related' || part.mimeType === 'multipart/alternative') {
        const sanitizedChildren: Buffer[] = [];
        for (const child of children) {
          sanitizedChildren.push(...sanitizePart(child, depth + 1));
        }
        if (sanitizedChildren.length === 0) return [];
        if (sanitizedChildren.length === 1) return sanitizedChildren;
        const subtype = part.mimeType === 'multipart/related' ? 'related' : 'alternative';
        return [wrapMultipart(subtype, sanitizedChildren)];
      }
      const out: Buffer[] = [];
      for (const child of children) {
        out.push(...sanitizePart(child, depth + 1));
      }
      return out;
    }

    if (isSafeTextBodyPart(part)) {
      const safe = buildMinimalLeafPart(part.contentType, part);
      const reserved = tryReserveBytes(safe);
      return reserved ? [reserved] : [];
    }
    const inlineImg = sanitizeInlineImagePart(part);
    if (inlineImg) {
      const reserved = tryReserveBytes(inlineImg);
      return reserved ? [reserved] : [];
    }
    const allowedMime = canonicalAllowedAttachmentMime(part);
    if (allowedMime) {
      const rewritten = rewritePartContentType(part, allowedMime);
      const label = part.filename || allowedMime;
      const reserved = tryReserveBytes(rewritten, label);
      return reserved ? [reserved] : [];
    }
    return [];
  };

  const parsed = splitRawMimeMessage(input.rawMime);
  if (parsed) {
    forwardedParts.push(...sanitizePart(parsed, 0));
  } else if (input.rawMime.byteLength > maxBodyBytes) {
    omittedAttachments.push('original message (>18 MB)');
  }

  const bannerPart = buildBannerPart({
    row: input.row,
    browserLink: input.browserLink,
    omittedAttachments,
    timezone: input.timezone ?? TIMEZONE,
    ...(forwardedParts.length === 0 && input.row.scrubbed_text ? { fallbackText: input.row.scrubbed_text } : {}),
  });

  const outerBoundary = `=_fwd_${randomBytes(12).toString('hex')}`;
  const subjectText = oneLine(input.row.subject);
  const subject = /^fwd?:/iu.test(subjectText) ? subjectText : `Fwd: ${subjectText || 'Receipt'}`;

  const outerHeaders = [
    `From: ${mailboxText({ address: input.fromAddress, ...(input.fromDisplayName ? { displayName: input.fromDisplayName } : {}) })}`,
    `To: ${input.toAddress}`,
    `Subject: ${headerText(subject)}`,
    `Date: ${mailDate(input.date)}`,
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

async function findForwardedInGmail(
  gmail: GmailApi,
  rfc822MessageId: string,
): Promise<{ readonly id: string; readonly threadId: string } | undefined> {
  const bare = rfc822MessageId.slice(1, -1);
  const direct = await gmail.listMessages({ q: `rfc822msgid:${bare}`, maxResults: 5 });
  const directMetas = await Promise.all(direct.map((candidate) => gmail.getMessage(candidate.id, 'metadata')));
  for (const meta of directMetas) {
    if (meta && carriesMessageId(meta.payload?.headers ?? [], rfc822MessageId)) {
      return { id: meta.id, threadId: meta.threadId };
    }
  }
  const seen = new Set(direct.map((candidate) => candidate.id));
  const recent = (await gmail.listMessages({ labelIds: ['SENT'], maxResults: RECENT_SENT_CHECKED })).filter(
    (candidate) => !seen.has(candidate.id),
  );
  const recentMetas = await Promise.all(recent.map((candidate) => gmail.getMessage(candidate.id, 'metadata')));
  for (const meta of recentMetas) {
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

  const rootDir = input.browserRootDir ?? browserRoot();
  let rawMime: Buffer | undefined;
  if (row.raw_mime_path && rootDir) {
    rawMime = await readConfinedPrivateFile(row.raw_mime_path, browserReceiptsDir(rootDir));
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
  const clock = await loadPrincipalClock().catch(() => undefined);
  const { mime, omittedAttachments } = composeForwardedReceiptMime({
    row,
    rawMime,
    fromAddress,
    fromDisplayName: profile.assistant_display_name,
    toAddress: targetEmail,
    rfc822MessageId,
    date: at,
    timezone: clock?.(row.received_at) ?? TIMEZONE,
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
