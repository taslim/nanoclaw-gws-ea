import { randomBytes, randomUUID } from 'node:crypto';

import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { formatLocalTime } from '../../timezone.js';
import { browserRoot } from '../gws-ea-browser/availability.js';
import { browserReceiptsDir, readConfinedPrivateFile } from '../gws-ea-browser/paths.js';
import { loadPrincipalClock } from '../gws-ea-browser/watch-policy.js';
import { getGwsEaProfile, principalRecognizer, type GwsEaProfile } from '../gws-ea-profile/db.js';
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
import { activeInbox, type InboxRuntime } from './runtime.js';
import { carriesMessageId } from './send.js';

/** Raw MIME body ceiling so base64/upload framing stays safely below Gmail's 25 MB limit. */
export const MAX_FORWARD_RAW_BODY_BYTES = 18 * 1024 * 1024;
const FORWARD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const RECENT_SENT_CHECKED = 10;
const DASH_BYTE = 0x2d;
const MAX_FORWARD_MIME_DEPTH = 6;
const MAX_FORWARD_MIME_PARTS = 64;

const PROCESS_ID = randomUUID();
const inFlightForwards = new Map<string, Promise<ForwardReceiptResult>>();
const liveClaimTokens = new Set<string>();
const SAFE_MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u;

const ALLOWED_RECEIPT_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['pdf', 'application/pdf'],
  ['pkpass', 'application/vnd.apple.pkpass'],
  ['ics', 'text/calendar'],
]);

const ALLOWED_RECEIPT_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/vnd.apple.pkpass',
  'text/calendar',
]);

const DETACHED_SIGNATURE_MIMES: ReadonlySet<string> = new Set([
  'application/pgp-signature',
  'application/pkcs7-signature',
  'application/x-pkcs7-signature',
]);

const SAFE_INLINE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['', 'png', 'jpg', 'jpeg', 'gif', 'webp']);

export type SafeRasterImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export function detectSafeRasterImageMime(bytes: Buffer): SafeRasterImageMime | undefined {
  if (bytes.length < 12) return undefined;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  // RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

/**
 * Classifies an allowlisted receipt attachment (`.pdf`, `.pkpass`, `.ics`) and
 * returns its canonical MIME type, shared between receipt capture and forwarding.
 */
export function canonicalAllowedReceiptAttachmentMime(
  filename: string,
  mimeType: string,
  options: { readonly requireExtension?: boolean } = {},
): string | undefined {
  const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  const ext = /\.([A-Za-z0-9]+)$/u.exec(filename)?.[1]?.toLowerCase() ?? '';
  if (ext !== '') {
    const byExt = ALLOWED_RECEIPT_EXTENSIONS.get(ext);
    if (byExt === undefined) return undefined;
    const acceptable =
      normalizedMime === byExt ||
      normalizedMime === 'application/octet-stream' ||
      (ext === 'pkpass' && normalizedMime === 'application/zip') ||
      (ext === 'ics' && normalizedMime === 'application/ics');
    return acceptable ? byExt : undefined;
  }
  if (options.requireExtension) return undefined;
  if (normalizedMime === 'application/ics') return 'text/calendar';
  return ALLOWED_RECEIPT_MIMES.has(normalizedMime) ? normalizedMime : undefined;
}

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
  readonly disk_bytes: number;
  readonly sanitized_html_path: string | null;
  readonly scrubbed_text: string;
  readonly links_json: string;
  readonly attachments_json: string;
  readonly proof_attempt_id: string | null;
  readonly proof_recorded_at: string | null;
  readonly main_notified_at: string | null;
  readonly forward_target_email: string | null;
  readonly forward_rfc822_message_id: string | null;
  readonly forward_message_id: string | null;
  readonly forwarded_at: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

interface ReceiptForwardRow {
  readonly receipt_id: string;
  readonly target_email: string;
  readonly rfc822_message_id: string;
  readonly gmail_message_id: string | null;
  readonly status: 'sending' | 'sent' | 'failed';
  readonly claim_token: string;
  readonly process_id: string;
  readonly attempt_started_at: string;
  readonly forwarded_at: string | null;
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
        | 'raw_unavailable'
        | 'forward_in_progress';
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

interface BoundaryLineMatch {
  readonly lineStart: number;
  readonly isClosing: boolean;
  readonly nextLineStart: number;
}

function findBoundaryLine(body: Buffer, delimiter: Buffer, from: number): BoundaryLineMatch | undefined {
  let cursor = from;
  while (cursor < body.length) {
    const pos = body.indexOf(delimiter, cursor);
    if (pos === -1) return undefined;
    // RFC 2046 §5.1.1: a boundary delimiter MUST start at the beginning of a line.
    if (pos > 0 && body[pos - 1] !== 0x0a) {
      cursor = pos + 1;
      continue;
    }
    let end = pos + delimiter.length;
    const isClosing = body[end] === DASH_BYTE && body[end + 1] === DASH_BYTE;
    if (isClosing) end += 2;
    // RFC 2046 §5.1.1 permits trailing LWSP (SP / HTAB) transport-padding before CRLF/LF.
    while (end < body.length && (body[end] === 0x20 || body[end] === 0x09)) {
      end += 1;
    }
    if (body[end] === 0x0d && body[end + 1] === 0x0a) {
      return { lineStart: pos, isClosing, nextLineStart: end + 2 };
    }
    if (body[end] === 0x0a) {
      return { lineStart: pos, isClosing, nextLineStart: end + 1 };
    }
    if (isClosing && end === body.length) {
      return { lineStart: pos, isClosing: true, nextLineStart: end };
    }
    cursor = pos + 1;
  }
  return undefined;
}

export function splitMultipartParts(body: Buffer, boundary: string): RawMimePart[] {
  if (!boundary) return [];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const parts: RawMimePart[] = [];
  let current = findBoundaryLine(body, delimiter, 0);

  while (current && !current.isClosing) {
    const partStart = current.nextLineStart;
    const next = findBoundaryLine(body, delimiter, partStart);
    if (!next) break;
    let partEnd = next.lineStart;
    if (partEnd >= partStart + 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= partStart + 1 && body[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const slice = body.subarray(partStart, partEnd);
    const parsed = splitRawMimeMessage(slice);
    if (parsed) parts.push(parsed);
    current = next;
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

export function extractRawMimeLeafParts(raw: Buffer, maxDepth = MAX_FORWARD_MIME_DEPTH): RawMimePart[] {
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

function isAttachmentDisposition(part: RawMimePart): boolean {
  return part.contentDisposition.trim().toLowerCase().startsWith('attachment');
}

function isReadableBodyLeaf(part: RawMimePart): boolean {
  if (isAttachmentDisposition(part)) return false;
  return (part.mimeType === 'text/plain' || part.mimeType === 'text/html') && part.filename === '';
}

function entityBytes(part: RawMimePart, isRoot: boolean, overrideMimeType?: string): Buffer {
  if (!isRoot) {
    if (!overrideMimeType || overrideMimeType === part.mimeType) return part.rawBytes;
    const split = findHeaderBodySplit(part.rawBytes);
    if (!split) return part.rawBytes;
    const lines = part.headerText.split(/\r?\n/u);
    let replaced = false;
    const updated = lines.map((line) => {
      if (!replaced && /^content-type\s*:/iu.test(line)) {
        replaced = true;
        const semi = line.indexOf(';');
        const params = semi >= 0 ? line.slice(semi) : '';
        return `Content-Type: ${overrideMimeType}${params}`;
      }
      return line;
    });
    if (!replaced) updated.unshift(`Content-Type: ${overrideMimeType}`);
    return Buffer.concat([Buffer.from(`${updated.join('\r\n')}\r\n\r\n`, 'latin1'), part.bodyBytes]);
  }

  const semi = part.contentType.indexOf(';');
  const params = semi >= 0 ? part.contentType.slice(semi) : '';
  const effectiveContentType = overrideMimeType ? `${overrideMimeType}${params}` : oneLine(part.contentType);
  const headers = [`Content-Type: ${oneLine(effectiveContentType)}`];
  if (part.contentTransferEncoding && part.contentTransferEncoding !== '7bit') {
    headers.push(`Content-Transfer-Encoding: ${oneLine(part.contentTransferEncoding)}`);
  }
  if (part.contentDisposition) {
    headers.push(`Content-Disposition: ${oneLine(part.contentDisposition)}`);
  }
  if (part.contentId) {
    headers.push(`Content-ID: <${oneLine(part.contentId)}>`);
  }
  return Buffer.concat([Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'latin1'), part.bodyBytes]);
}

function normalizeContentId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^<|>$/gu, '').trim();
  return trimmed || undefined;
}

function ensureContentIdHeader(entity: Buffer, contentId: string): Buffer {
  const safeCid = oneLine(contentId).replace(/["\\<>]/gu, '');
  if (!safeCid) return entity;
  return Buffer.concat([Buffer.from(`Content-ID: <${safeCid}>\r\n`, 'latin1'), entity]);
}

function rebuildMultipartEntity(
  subtype: string,
  childBuffers: readonly Buffer[],
  options: {
    readonly contentTypeParams?: readonly string[];
    readonly contentId?: string;
  } = {},
): Buffer {
  const boundary = `=_safe_${randomBytes(10).toString('hex')}`;
  const params = [...(options.contentTypeParams ?? []), `boundary="${boundary}"`].join('; ');
  const headerLines = [`Content-Type: ${subtype}; ${params}`];
  if (options.contentId) {
    const safeCid = oneLine(options.contentId).replace(/["\\<>]/gu, '');
    if (safeCid) headerLines.push(`Content-ID: <${safeCid}>`);
  }
  const chunks: Buffer[] = [Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'latin1')];
  for (const child of childBuffers) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'latin1'));
    chunks.push(child);
    chunks.push(Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${boundary}--`, 'latin1'));
  return Buffer.concat(chunks);
}

interface KeptMimeNode {
  readonly kind: 'kept';
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly contentId?: string;
  readonly hasBody: boolean;
  readonly verbatim: boolean;
  readonly droppedUnsafe: boolean;
  readonly attachmentLabels: readonly string[];
}

type FilteredMimeNode =
  | KeptMimeNode
  | {
      readonly kind: 'dropped';
      readonly droppedUnsafe: boolean;
    };

function isSafeInlineRasterPart(part: RawMimePart, insideRelated: boolean): SafeRasterImageMime | undefined {
  if (isAttachmentDisposition(part)) return undefined;
  if (!insideRelated && part.contentId === undefined) return undefined;
  if (part.mimeType === 'image/svg+xml') return undefined;
  if (!part.mimeType.startsWith('image/') && part.mimeType !== 'application/octet-stream') return undefined;
  const ext = /\.([A-Za-z0-9]+)$/u.exec(part.filename)?.[1]?.toLowerCase() ?? '';
  if (!SAFE_INLINE_IMAGE_EXTENSIONS.has(ext)) return undefined;
  return detectSafeRasterImageMime(decodeRawMimePartBody(part));
}

function filterMimeNode(
  part: RawMimePart,
  depth: number,
  isRoot: boolean,
  insideRelated: boolean,
  budget: { inspected: number },
): FilteredMimeNode {
  if (depth > MAX_FORWARD_MIME_DEPTH || budget.inspected >= MAX_FORWARD_MIME_PARTS) {
    return { kind: 'dropped', droppedUnsafe: true };
  }
  budget.inspected += 1;

  if (part.mimeType.startsWith('multipart/') && part.boundary) {
    const children = splitMultipartParts(part.bodyBytes, part.boundary);
    if (children.length === 0) {
      return { kind: 'dropped', droppedUnsafe: false };
    }

    if (part.mimeType === 'multipart/signed') {
      const signedBody = filterMimeNode(children[0]!, depth + 1, false, insideRelated, budget);
      const sigPart = children.length === 2 ? children[1] : undefined;
      const validDetachedSig =
        sigPart !== undefined &&
        DETACHED_SIGNATURE_MIMES.has(sigPart.mimeType) &&
        !sigPart.mimeType.startsWith('multipart/');

      if (signedBody.kind === 'kept' && signedBody.verbatim && validDetachedSig) {
        return {
          kind: 'kept',
          bytes: entityBytes(part, isRoot),
          mimeType: part.mimeType,
          ...(part.contentId ? { contentId: part.contentId } : {}),
          hasBody: signedBody.hasBody,
          verbatim: true,
          droppedUnsafe: false,
          attachmentLabels: signedBody.attachmentLabels,
        };
      }

      // Signature cannot be preserved verbatim (modified content or unexpected sibling parts).
      // Unwrap and keep only safe non-signature children.
      const kept: KeptMimeNode[] = [];
      let droppedUnsafe = signedBody.droppedUnsafe;
      if (signedBody.kind === 'kept') kept.push(signedBody);
      for (let i = 1; i < children.length; i += 1) {
        const sibling = children[i]!;
        if (DETACHED_SIGNATURE_MIMES.has(sibling.mimeType)) continue;
        const filtered = filterMimeNode(sibling, depth + 1, false, insideRelated, budget);
        if (filtered.droppedUnsafe) droppedUnsafe = true;
        if (filtered.kind === 'kept') kept.push(filtered);
      }
      if (kept.length === 0) return { kind: 'dropped', droppedUnsafe };
      if (kept.length === 1) {
        const only = kept[0]!;
        const inheritedCid = only.contentId ?? part.contentId;
        const bytes =
          !isRoot && !only.contentId && part.contentId ? ensureContentIdHeader(only.bytes, part.contentId) : only.bytes;
        return {
          kind: 'kept',
          bytes,
          mimeType: only.mimeType,
          ...(inheritedCid ? { contentId: inheritedCid } : {}),
          hasBody: only.hasBody,
          verbatim: false,
          droppedUnsafe,
          attachmentLabels: only.attachmentLabels,
        };
      }
      return {
        kind: 'kept',
        bytes: rebuildMultipartEntity(
          'multipart/mixed',
          kept.map((entry) => entry.bytes),
          !isRoot && part.contentId ? { contentId: part.contentId } : {},
        ),
        mimeType: 'multipart/mixed',
        ...(part.contentId ? { contentId: part.contentId } : {}),
        hasBody: kept.some((entry) => entry.hasBody),
        verbatim: false,
        droppedUnsafe,
        attachmentLabels: kept.flatMap((entry) => entry.attachmentLabels),
      };
    }

    const childInsideRelated = insideRelated || part.mimeType === 'multipart/related';
    const keptEntries: Array<{ readonly originalIndex: number; readonly node: KeptMimeNode }> = [];
    let allVerbatim = true;
    let droppedUnsafe = false;

    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      const filtered = filterMimeNode(child, depth + 1, false, childInsideRelated, budget);
      if (filtered.droppedUnsafe) droppedUnsafe = true;
      if (filtered.kind === 'kept') {
        keptEntries.push({ originalIndex: i, node: filtered });
        if (!filtered.verbatim) allVerbatim = false;
      } else {
        allVerbatim = false;
      }
    }

    if (keptEntries.length === 0) {
      return { kind: 'dropped', droppedUnsafe };
    }

    const preserveSubtype =
      part.mimeType === 'multipart/related' ||
      part.mimeType === 'multipart/alternative' ||
      part.mimeType === 'multipart/mixed';
    const attachmentLabels = keptEntries.flatMap((entry) => entry.node.attachmentLabels);

    if (allVerbatim && preserveSubtype) {
      return {
        kind: 'kept',
        bytes: entityBytes(part, isRoot),
        mimeType: part.mimeType,
        ...(part.contentId ? { contentId: part.contentId } : {}),
        hasBody: keptEntries.some((entry) => entry.node.hasBody),
        verbatim: true,
        droppedUnsafe: false,
        attachmentLabels,
      };
    }

    if (keptEntries.length === 1) {
      const only = keptEntries[0]!.node;
      const inheritedCid = only.contentId ?? part.contentId;
      const bytes =
        !isRoot && !only.contentId && part.contentId ? ensureContentIdHeader(only.bytes, part.contentId) : only.bytes;
      return {
        kind: 'kept',
        bytes,
        mimeType: only.mimeType,
        ...(inheritedCid ? { contentId: inheritedCid } : {}),
        hasBody: only.hasBody,
        verbatim: false,
        droppedUnsafe,
        attachmentLabels: only.attachmentLabels,
      };
    }

    const hasBody = keptEntries.some((entry) => entry.node.hasBody);
    if (part.mimeType === 'multipart/related') {
      if (!hasBody) {
        return {
          kind: 'kept',
          bytes: rebuildMultipartEntity(
            'multipart/mixed',
            keptEntries.map((entry) => entry.node.bytes),
            !isRoot && part.contentId ? { contentId: part.contentId } : {},
          ),
          mimeType: 'multipart/mixed',
          ...(part.contentId ? { contentId: part.contentId } : {}),
          hasBody: false,
          verbatim: false,
          droppedUnsafe,
          attachmentLabels,
        };
      }

      // RFC 2387: preserve the original `start` root when it survives, or select a surviving body replacement.
      const origStart = normalizeContentId(extractMimeParam(part.contentType, 'start'));
      const origRootEntry =
        origStart !== undefined
          ? keptEntries.find((entry) => entry.node.contentId === origStart)
          : keptEntries.find((entry) => entry.originalIndex === 0);
      const selectedRoot =
        origRootEntry && origRootEntry.node.hasBody ? origRootEntry : keptEntries.find((entry) => entry.node.hasBody)!;

      const orderedEntries = [...keptEntries];
      const rootParams: string[] = [];
      if (SAFE_MIME_TYPE_RE.test(selectedRoot.node.mimeType)) {
        rootParams.push(`type="${selectedRoot.node.mimeType}"`);
      }
      const selectedCid = selectedRoot.node.contentId
        ? oneLine(selectedRoot.node.contentId).replace(/["\\<>]/gu, '')
        : undefined;
      if (selectedCid) {
        if (origStart !== undefined || orderedEntries[0] !== selectedRoot) {
          rootParams.push(`start="<${selectedCid}>"`);
        }
      } else if (orderedEntries[0] !== selectedRoot) {
        const idx = orderedEntries.indexOf(selectedRoot);
        if (idx > 0) {
          orderedEntries.splice(idx, 1);
          orderedEntries.unshift(selectedRoot);
        }
      }

      return {
        kind: 'kept',
        bytes: rebuildMultipartEntity(
          'multipart/related',
          orderedEntries.map((entry) => entry.node.bytes),
          {
            contentTypeParams: rootParams,
            ...(!isRoot && part.contentId ? { contentId: part.contentId } : {}),
          },
        ),
        mimeType: 'multipart/related',
        ...(part.contentId ? { contentId: part.contentId } : {}),
        hasBody: true,
        verbatim: false,
        droppedUnsafe,
        attachmentLabels,
      };
    }

    const rebuiltSubtype = preserveSubtype ? part.mimeType : 'multipart/mixed';
    return {
      kind: 'kept',
      bytes: rebuildMultipartEntity(
        rebuiltSubtype,
        keptEntries.map((entry) => entry.node.bytes),
        !isRoot && part.contentId ? { contentId: part.contentId } : {},
      ),
      mimeType: rebuiltSubtype,
      ...(part.contentId ? { contentId: part.contentId } : {}),
      hasBody,
      verbatim: false,
      droppedUnsafe,
      attachmentLabels,
    };
  }

  if (isReadableBodyLeaf(part)) {
    return {
      kind: 'kept',
      bytes: entityBytes(part, isRoot),
      mimeType: part.mimeType,
      ...(part.contentId ? { contentId: part.contentId } : {}),
      hasBody: true,
      verbatim: true,
      droppedUnsafe: false,
      attachmentLabels: [],
    };
  }

  const inlineRasterMime = isSafeInlineRasterPart(part, insideRelated);
  if (inlineRasterMime) {
    const exactMatch = part.mimeType === inlineRasterMime;
    return {
      kind: 'kept',
      bytes: entityBytes(part, isRoot, exactMatch ? undefined : inlineRasterMime),
      mimeType: inlineRasterMime,
      ...(part.contentId ? { contentId: part.contentId } : {}),
      hasBody: false,
      verbatim: exactMatch,
      droppedUnsafe: false,
      attachmentLabels: [],
    };
  }

  const allowedAttachmentMime = canonicalAllowedReceiptAttachmentMime(part.filename, part.mimeType);
  if (allowedAttachmentMime) {
    const exactMatch = part.mimeType === allowedAttachmentMime;
    return {
      kind: 'kept',
      bytes: entityBytes(part, isRoot, exactMatch ? undefined : allowedAttachmentMime),
      mimeType: allowedAttachmentMime,
      ...(part.contentId ? { contentId: part.contentId } : {}),
      hasBody: false,
      verbatim: exactMatch,
      droppedUnsafe: false,
      attachmentLabels: [part.filename || allowedAttachmentMime],
    };
  }

  return { kind: 'dropped', droppedUnsafe: true };
}

function locallySavedAttachmentNames(attachmentsJson: string): ReadonlySet<string> {
  const names = new Set<string>();
  /* eslint-disable no-catch-all/no-catch-all -- tolerate malformed metadata */
  try {
    const parsed: unknown = JSON.parse(attachmentsJson);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (isRecord(entry) && typeof entry.name === 'string' && entry.savedLocally === true) {
          names.add(entry.name.toLowerCase());
        }
      }
    }
  } catch {
    // ignore
  }
  /* eslint-enable no-catch-all/no-catch-all */
  return names;
}

function buildBannerPart(input: {
  readonly row: BrowserReceiptDbRow;
  readonly browserLink: string | undefined;
  readonly omittedAttachments: readonly string[];
  readonly bodyOmitted: boolean;
  readonly unsafePartsOmitted: boolean;
  readonly timezone: string;
  readonly fallbackText?: string;
}): Buffer {
  const boundary = `=_banner_${randomBytes(10).toString('hex')}`;
  const receivedDisplay = formatLocalTime(input.row.received_at, input.timezone);

  const canDownloadOnBrowserPage =
    input.row.matched_status === 'matched' && input.row.errand_id !== null && input.browserLink !== undefined;
  const savedNames = canDownloadOnBrowserPage
    ? locallySavedAttachmentNames(input.row.attachments_json)
    : new Set<string>();
  const downloadableOmitted = canDownloadOnBrowserPage
    ? input.omittedAttachments.filter((name) => savedNames.has(name.toLowerCase()))
    : [];
  const unavailableOmitted = input.omittedAttachments.filter(
    (name) => !canDownloadOnBrowserPage || !savedNames.has(name.toLowerCase()),
  );

  const lines = [
    `Forwarded receipt from ${oneLine(input.row.sender_address)} (verified domain: ${oneLine(input.row.merchant_domain)})`,
    `Original subject: ${oneLine(input.row.subject)}`,
    `Received: ${receivedDisplay}`,
  ];
  if (downloadableOmitted.length > 0 && input.browserLink) {
    lines.push(
      `Attachments too large for email (${downloadableOmitted.join(', ')}) remain available to download on your browser page: ${input.browserLink}`,
    );
  }
  if (unavailableOmitted.length > 0) {
    lines.push(`Attachments omitted because they exceed the email size limit: ${unavailableOmitted.join(', ')}.`);
  }
  if (input.browserLink && downloadableOmitted.length === 0) {
    lines.push(`Private browser copy: ${input.browserLink}`);
  }
  if (input.bodyOmitted) {
    lines.push(
      input.fallbackText
        ? 'The original email body could not be forwarded within size or safety limits; the scrubbed text is included below.'
        : 'The original email body could not be forwarded within size or safety limits.',
    );
  }
  if (input.unsafePartsOmitted) {
    lines.push('Unsupported or unsafe parts from the original email were omitted.');
  }
  if (input.fallbackText) {
    lines.push('', input.fallbackText);
  }
  const plain = lines.join('\r\n');

  const htmlParts = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;font-size:13px;line-height:1.45;color:#333;background:#f5f6f8;border:1px solid #d9dde4;border-radius:8px;padding:12px 14px;margin-bottom:14px">`,
    `<div><strong>Forwarded receipt</strong> from <code>${escapeHtml(oneLine(input.row.sender_address))}</code> (verified domain: <strong>${escapeHtml(oneLine(input.row.merchant_domain))}</strong>)</div>`,
    `<div>Original subject: ${escapeHtml(oneLine(input.row.subject))}</div>`,
    `<div>Received: ${escapeHtml(receivedDisplay)}</div>`,
  ];
  if (downloadableOmitted.length > 0 && input.browserLink) {
    const label = escapeHtml(downloadableOmitted.join(', '));
    htmlParts.push(
      `<div style="margin-top:6px">Attachments too large for email (${label}) remain downloadable <a href="${escapeHtml(input.browserLink)}" rel="noopener noreferrer">on your browser page</a>.</div>`,
    );
  }
  if (unavailableOmitted.length > 0) {
    const label = escapeHtml(unavailableOmitted.join(', '));
    htmlParts.push(
      `<div style="margin-top:6px">Attachments omitted because they exceed the email size limit: ${label}.</div>`,
    );
  }
  if (input.browserLink && downloadableOmitted.length === 0) {
    htmlParts.push(
      `<div style="margin-top:6px"><a href="${escapeHtml(input.browserLink)}" rel="noopener noreferrer">Open private browser copy</a></div>`,
    );
  }
  if (input.bodyOmitted) {
    htmlParts.push(
      `<div style="margin-top:6px">${
        input.fallbackText
          ? 'The original email body could not be forwarded within size or safety limits; the scrubbed text is included below.'
          : 'The original email body could not be forwarded within size or safety limits.'
      }</div>`,
    );
  }
  if (input.unsafePartsOmitted) {
    htmlParts.push(
      '<div style="margin-top:6px">Unsupported or unsafe parts from the original email were omitted.</div>',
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
  let includedBody = false;
  let bodyOmitted = false;
  let unsafePartsOmitted = false;

  const parsed = splitRawMimeMessage(input.rawMime);
  const attachPartIfWithinBudget = (partBytes: Buffer, labels: readonly string[] = []): boolean => {
    if (usedBytes + partBytes.byteLength > maxBodyBytes) {
      if (labels.length > 0) omittedAttachments.push(...labels);
      return false;
    }
    forwardedParts.push(partBytes);
    usedBytes += partBytes.byteLength;
    return true;
  };

  const mimeBudget = { inspected: 0 };
  if (!parsed) {
    bodyOmitted = true;
    unsafePartsOmitted = true;
  } else if (parsed.mimeType === 'multipart/mixed' && parsed.boundary) {
    const children = splitMultipartParts(parsed.bodyBytes, parsed.boundary);
    for (const child of children) {
      const filtered = filterMimeNode(child, 1, false, false, mimeBudget);
      if (filtered.droppedUnsafe) unsafePartsOmitted = true;
      if (filtered.kind !== 'kept') continue;
      if (filtered.hasBody) {
        if (attachPartIfWithinBudget(filtered.bytes, filtered.attachmentLabels)) {
          includedBody = true;
        } else {
          bodyOmitted = true;
        }
      } else {
        attachPartIfWithinBudget(filtered.bytes, filtered.attachmentLabels);
      }
    }
  } else {
    const filtered = filterMimeNode(parsed, 0, true, false, mimeBudget);
    if (filtered.droppedUnsafe) unsafePartsOmitted = true;
    if (filtered.kind === 'kept') {
      if (filtered.hasBody) {
        if (attachPartIfWithinBudget(filtered.bytes, filtered.attachmentLabels)) {
          includedBody = true;
        } else {
          bodyOmitted = true;
        }
      } else {
        attachPartIfWithinBudget(filtered.bytes, filtered.attachmentLabels);
      }
    } else {
      bodyOmitted = true;
    }
  }

  const bannerPart = buildBannerPart({
    row: input.row,
    browserLink: input.browserLink,
    omittedAttachments,
    bodyOmitted: bodyOmitted || !includedBody,
    unsafePartsOmitted,
    timezone: input.timezone ?? TIMEZONE,
    ...(!includedBody && input.row.scrubbed_text ? { fallbackText: input.row.scrubbed_text } : {}),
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

type ForwardClaimOutcome =
  | {
      readonly kind: 'already_sent';
      readonly gmailMessageId: string;
      readonly rfc822MessageId: string;
      readonly forwardedAt: string;
    }
  | { readonly kind: 'in_progress' }
  | {
      readonly kind: 'claimed';
      readonly rfc822MessageId: string;
      readonly claimToken: string;
      readonly needsReconcile: boolean;
    };

async function claimReceiptForwardAttempt(input: {
  readonly row: BrowserReceiptDbRow;
  readonly targetEmail: string;
  readonly idDomain: string;
  readonly atIso: string;
}): Promise<ForwardClaimOutcome> {
  const db = getDb();
  const claimToken = randomUUID();
  let acquired = false;
  try {
    return await db.transaction(async () => {
      const existing = await db.get<ReceiptForwardRow>(
        `SELECT * FROM gws_ea_browser_receipt_forwards WHERE receipt_id = ? AND target_email = ?`,
        input.row.id,
        input.targetEmail,
      );

      if (existing) {
        if (existing.status === 'sent' && existing.gmail_message_id) {
          return {
            kind: 'already_sent',
            gmailMessageId: existing.gmail_message_id,
            rfc822MessageId: existing.rfc822_message_id,
            forwardedAt: existing.forwarded_at ?? input.atIso,
          };
        }
        if (
          existing.status === 'sending' &&
          existing.process_id === PROCESS_ID &&
          liveClaimTokens.has(existing.claim_token)
        ) {
          return { kind: 'in_progress' };
        }
        const updated = await db.run(
          `UPDATE gws_ea_browser_receipt_forwards
           SET status = 'sending', claim_token = ?, process_id = ?, attempt_started_at = ?
           WHERE receipt_id = ? AND target_email = ?
             AND (status = 'failed' OR (status = 'sending' AND claim_token = ?))`,
          claimToken,
          PROCESS_ID,
          input.atIso,
          input.row.id,
          input.targetEmail,
          existing.claim_token,
        );
        if (updated.changes !== 1) return { kind: 'in_progress' };
        liveClaimTokens.add(claimToken);
        acquired = true;
        return {
          kind: 'claimed',
          rfc822MessageId: existing.rfc822_message_id,
          claimToken,
          needsReconcile: true,
        };
      }

      // Backfill legacy forward columns on gws_ea_browser_receipts if present for this recipient.
      const latestReceipt = await db.get<
        Pick<
          BrowserReceiptDbRow,
          'forward_target_email' | 'forward_rfc822_message_id' | 'forward_message_id' | 'forwarded_at'
        >
      >(
        `SELECT forward_target_email, forward_rfc822_message_id, forward_message_id, forwarded_at
         FROM gws_ea_browser_receipts WHERE id = ?`,
        input.row.id,
      );

      if (
        latestReceipt &&
        latestReceipt.forward_target_email === input.targetEmail &&
        latestReceipt.forward_message_id
      ) {
        const legacyRfcId = latestReceipt.forward_rfc822_message_id ?? newMessageId(input.idDomain);
        const legacyForwardedAt = latestReceipt.forwarded_at ?? input.atIso;
        await db.run(
          `INSERT OR IGNORE INTO gws_ea_browser_receipt_forwards (
             receipt_id, target_email, rfc822_message_id, gmail_message_id,
             status, claim_token, process_id, attempt_started_at, forwarded_at
           ) VALUES (?, ?, ?, ?, 'sent', ?, ?, ?, ?)`,
          input.row.id,
          input.targetEmail,
          legacyRfcId,
          latestReceipt.forward_message_id,
          claimToken,
          PROCESS_ID,
          legacyForwardedAt,
          legacyForwardedAt,
        );
        return {
          kind: 'already_sent',
          gmailMessageId: latestReceipt.forward_message_id,
          rfc822MessageId: legacyRfcId,
          forwardedAt: legacyForwardedAt,
        };
      }

      const legacyPendingRfcId =
        latestReceipt?.forward_target_email === input.targetEmail && latestReceipt.forward_rfc822_message_id
          ? latestReceipt.forward_rfc822_message_id
          : undefined;
      const rfc822MessageId = legacyPendingRfcId ?? newMessageId(input.idDomain);

      try {
        await db.run(
          `INSERT INTO gws_ea_browser_receipt_forwards (
             receipt_id, target_email, rfc822_message_id, gmail_message_id,
             status, claim_token, process_id, attempt_started_at, forwarded_at
           ) VALUES (?, ?, ?, NULL, 'sending', ?, ?, ?, NULL)`,
          input.row.id,
          input.targetEmail,
          rfc822MessageId,
          claimToken,
          PROCESS_ID,
          input.atIso,
        );
      } catch (error) {
        if (isUniqueViolation(error)) return { kind: 'in_progress' };
        throw error;
      }

      liveClaimTokens.add(claimToken);
      acquired = true;
      return {
        kind: 'claimed',
        rfc822MessageId,
        claimToken,
        needsReconcile: legacyPendingRfcId !== undefined,
      };
    });
  } catch (error) {
    if (acquired) liveClaimTokens.delete(claimToken);
    throw error;
  }
}

async function markForwardSent(input: {
  readonly receiptId: string;
  readonly targetEmail: string;
  readonly claimToken: string;
  readonly rfc822MessageId: string;
  readonly gmailMessageId: string;
  readonly forwardedAt: string;
}): Promise<void> {
  const db = getDb();
  await db.transaction(async () => {
    const updated = await db.run(
      `UPDATE gws_ea_browser_receipt_forwards
       SET status = 'sent', gmail_message_id = ?, forwarded_at = ?
       WHERE receipt_id = ? AND target_email = ? AND status = 'sending' AND claim_token = ?`,
      input.gmailMessageId,
      input.forwardedAt,
      input.receiptId,
      input.targetEmail,
      input.claimToken,
    );
    if (updated.changes === 1) {
      await db.run(
        `UPDATE gws_ea_browser_receipts
         SET forward_target_email = ?, forward_rfc822_message_id = ?, forward_message_id = ?, forwarded_at = ?
         WHERE id = ?`,
        input.targetEmail,
        input.rfc822MessageId,
        input.gmailMessageId,
        input.forwardedAt,
        input.receiptId,
      );
    }
  });
}

async function markForwardFailed(input: {
  readonly receiptId: string;
  readonly targetEmail: string;
  readonly claimToken: string;
}): Promise<void> {
  const db = getDb();
  await db.run(
    `UPDATE gws_ea_browser_receipt_forwards
     SET status = 'failed'
     WHERE receipt_id = ? AND target_email = ? AND status = 'sending' AND claim_token = ?`,
    input.receiptId,
    input.targetEmail,
    input.claimToken,
  );
}

async function executeReceiptForward(input: {
  readonly row: BrowserReceiptDbRow;
  readonly targetEmail: string;
  readonly profile: GwsEaProfile;
  readonly gmail: GmailApi;
  readonly inbox: InboxRuntime | undefined;
  readonly assistantAddress?: string;
  readonly browserRootDir?: string;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<ForwardReceiptResult> {
  const idDomain =
    domainOf(
      input.assistantAddress ??
        input.inbox?.knownGmailAddress() ??
        input.profile.assistant_workspace_email ??
        'assistant.local',
    ) || 'assistant.local';

  // Claim inside a DB transaction BEFORE any Gmail or disk await that precedes a send.
  const claim = await claimReceiptForwardAttempt({
    row: input.row,
    targetEmail: input.targetEmail,
    idDomain,
    atIso: input.now().toISOString(),
  });

  if (claim.kind === 'already_sent') {
    return {
      ok: true,
      receiptId: input.row.id,
      to: input.targetEmail,
      gmailMessageId: claim.gmailMessageId,
      rfc822MessageId: claim.rfc822MessageId,
      forwardedAt: claim.forwardedAt,
      alreadyForwarded: true,
      omittedAttachments: [],
    };
  }
  if (claim.kind === 'in_progress') {
    return {
      ok: false,
      code: 'forward_in_progress',
      message: 'This receipt is already being forwarded to that address.',
    };
  }

  let finalized = false;
  try {
    if (claim.needsReconcile) {
      const existing = await findForwardedInGmail(input.gmail, claim.rfc822MessageId);
      if (existing) {
        const forwardedAt = input.now().toISOString();
        await markForwardSent({
          receiptId: input.row.id,
          targetEmail: input.targetEmail,
          claimToken: claim.claimToken,
          rfc822MessageId: claim.rfc822MessageId,
          gmailMessageId: existing.id,
          forwardedAt,
        });
        finalized = true;
        return {
          ok: true,
          receiptId: input.row.id,
          to: input.targetEmail,
          gmailMessageId: existing.id,
          rfc822MessageId: claim.rfc822MessageId,
          forwardedAt,
          alreadyForwarded: true,
          omittedAttachments: [],
        };
      }
    }

    const rootDir = input.browserRootDir ?? browserRoot();
    let rawMime: Buffer | undefined;
    if (input.row.raw_mime_path && rootDir) {
      rawMime = await readConfinedPrivateFile(input.row.raw_mime_path, browserReceiptsDir(rootDir));
    }
    if (!rawMime) {
      const fetched = await input.gmail.getMessage(input.row.gmail_message_id, 'raw');
      if (fetched?.raw) {
        rawMime = Buffer.from(fetched.raw, 'base64url');
      }
    }
    if (!rawMime) {
      await markForwardFailed({
        receiptId: input.row.id,
        targetEmail: input.targetEmail,
        claimToken: claim.claimToken,
      });
      finalized = true;
      return {
        ok: false,
        code: 'raw_unavailable',
        message: 'The original confirmation email is no longer available in Gmail or local storage.',
      };
    }

    const fromAddress =
      input.assistantAddress ??
      (input.inbox
        ? await input.inbox.gmailAddress()
        : (input.profile.assistant_workspace_email ?? (await input.gmail.getProfile()).emailAddress.toLowerCase()));

    const at = input.now();
    const browserLink = await optionalBrowserLink(input.row.errand_id);
    const clock = await loadPrincipalClock().catch(() => undefined);
    const { mime, omittedAttachments } = composeForwardedReceiptMime({
      row: input.row,
      rawMime,
      fromAddress,
      fromDisplayName: input.profile.assistant_display_name,
      toAddress: input.targetEmail,
      rfc822MessageId: claim.rfc822MessageId,
      date: at,
      timezone: clock?.(input.row.received_at) ?? TIMEZONE,
      ...(browserLink ? { browserLink } : {}),
    });

    const sent = await sendMediaWithReconciliation(input.gmail, mime, claim.rfc822MessageId, input.sleep);
    const forwardedAt = input.now().toISOString();
    await markForwardSent({
      receiptId: input.row.id,
      targetEmail: input.targetEmail,
      claimToken: claim.claimToken,
      rfc822MessageId: claim.rfc822MessageId,
      gmailMessageId: sent.id,
      forwardedAt,
    });
    finalized = true;

    return {
      ok: true,
      receiptId: input.row.id,
      to: input.targetEmail,
      gmailMessageId: sent.id,
      rfc822MessageId: claim.rfc822MessageId,
      forwardedAt,
      alreadyForwarded: false,
      omittedAttachments,
    };
  } catch (error) {
    if (!finalized) {
      await markForwardFailed({
        receiptId: input.row.id,
        targetEmail: input.targetEmail,
        claimToken: claim.claimToken,
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    liveClaimTokens.delete(claim.claimToken);
  }
}

export async function forwardPrivateReceiptToPrincipal(input: ForwardReceiptInput): Promise<ForwardReceiptResult> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_receipts'))) {
    return { ok: false, code: 'not_found', message: 'Receipt not found.' };
  }
  const row = await db.get<BrowserReceiptDbRow>('SELECT * FROM gws_ea_browser_receipts WHERE id = ?', input.receiptId);
  if (!row || row.disk_bytes < 0) {
    return { ok: false, code: 'not_found', message: 'Receipt not found.' };
  }

  const inbox = activeInbox();
  const now = input.now ?? inbox?.now ?? (() => new Date());
  if (row.matched_status === 'unmatched' && row.expires_at !== null && row.expires_at <= now().toISOString()) {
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

  const gmail = input.gmail ?? inbox?.gmail;
  if (!gmail) {
    return {
      ok: false,
      code: 'inbox_unavailable',
      message: 'The Gmail inbox is not connected right now.',
    };
  }
  const sleep =
    input.sleep ?? inbox?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const flightKey = `${row.id}\0${targetEmail}`;
  const existingFlight = inFlightForwards.get(flightKey);
  if (existingFlight) {
    const result = await existingFlight;
    return result.ok ? { ...result, alreadyForwarded: true } : result;
  }

  const flightPromise = executeReceiptForward({
    row,
    targetEmail,
    profile,
    gmail,
    inbox,
    now,
    sleep,
    ...(input.assistantAddress !== undefined ? { assistantAddress: input.assistantAddress } : {}),
    ...(input.browserRootDir !== undefined ? { browserRootDir: input.browserRootDir } : {}),
  });
  inFlightForwards.set(flightKey, flightPromise);
  try {
    return await flightPromise;
  } finally {
    if (inFlightForwards.get(flightKey) === flightPromise) {
      inFlightForwards.delete(flightKey);
    }
  }
}
