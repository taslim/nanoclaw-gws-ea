/**
 * Mail on the wire: reading the messages Gmail returns, and writing email in
 * their thread.
 *
 * Inbound, headers, readable text, and a description of each file are taken;
 * the router fetches the files' bytes itself. Outbound, an email is its
 * rendered HTML and the plain text it was written in, quoted-printable, with
 * any files after them. It is addressed to exactly the To, Cc, and Bcc it is
 * given, and no value can add a header, because every header value is reduced
 * to one line.
 *
 * Bcc goes in a header because that is the only way `users.messages.send`
 * takes recipients: Gmail sends to the To, Cc, and Bcc headers of the raw
 * message, and removes Bcc from the copies it delivers. Gmail reads those
 * headers only above the MIME headers, so they come first.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import type { OutboundFile } from '../../channels/adapter.js';
import { EMAIL_PATTERN } from '../../gws-ea/validation.js';
import { RECONCILIATION_HEADERS, type GmailMessage, type GmailMessagePart } from './gmail-api.js';

/** Total decoded file budget when copying mail through the inbox. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface MailHeader {
  readonly name: string;
  readonly value: string;
}

/** The address lowercased; the display name as written, if any. */
export interface Mailbox {
  readonly address: string;
  readonly displayName?: string;
}

export interface MailAttachment {
  /** As the sender named it; empty when they named it nothing. */
  readonly filename: string;
  readonly mimeType: string;
  readonly contentId?: string;
  /** Bytes, as Gmail reports it. */
  readonly size: number;
  /** What Gmail fetches it by, when its bytes are not inline. */
  readonly attachmentId?: string;
  /** Its bytes, base64url, when Gmail sent them inline. */
  readonly data?: string;
}

export interface DsnRecipient {
  readonly address: string;
  readonly action?: string;
}

export interface ParsedBounce {
  readonly action?: string;
  readonly status?: string;
  readonly diagnostic?: string;
  readonly finalRecipients: readonly string[];
  readonly recipients: readonly DsnRecipient[];
  readonly originalMessageIds: readonly string[];
  /** True when a valid top-level (or signed top-level) `multipart/report; report-type=delivery-status` part was parsed. */
  readonly structured?: true;
  /** True when a structured delivery-status part was present but its bytes could not be read. */
  readonly statusUnreadable?: true;
}

export interface ParsedMail {
  readonly id: string;
  readonly threadId: string;
  readonly labelIds: readonly string[];
  /** Every header, topmost first, as Gmail returned them. */
  readonly headers: readonly MailHeader[];
  /** The one From mailbox, or undefined when From is missing or names more than one. */
  readonly from: Mailbox | undefined;
  readonly to: readonly Mailbox[];
  readonly cc: readonly Mailbox[];
  readonly subject: string;
  readonly rfcMessageId: string | undefined;
  readonly inReplyTo: readonly string[];
  readonly references: readonly string[];
  /**
   * The readable text: the plain-text part, or the HTML part's text when there
   * is none, with what the HTML quotes marked `> ` so it stays apart.
   */
  readonly text: string;
  /** Untrusted original HTML for host inspection and sanitized quotes. */
  readonly html: string | undefined;
  readonly attachments: readonly MailAttachment[];
  /** When Gmail received it, from `internalDate`; undefined when Gmail gave none. */
  readonly receivedAt: Date | undefined;
  /** Delivery-status metadata parsed from a delivery-status report or explicit bounce headers. */
  readonly dsn?: ParsedBounce;
}

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

export function headerValues(headers: readonly MailHeader[], name: string): string[] {
  const wanted = name.toLowerCase();
  return headers.filter((header) => header.name.toLowerCase() === wanted).map((header) => header.value);
}

export function headerValue(headers: readonly MailHeader[], name: string): string | undefined {
  return headerValues(headers, name)[0];
}

function decodeBytes(bytes: Buffer, charset: string): string {
  /* eslint-disable no-catch-all/no-catch-all -- an unknown charset label reads as UTF-8 rather than failing the message */
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function decodeQ(text: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '_') bytes.push(0x20);
    else if (character === '=' && /^[0-9A-Fa-f]{2}$/u.test(text.slice(index + 1, index + 3))) {
      bytes.push(parseInt(text.slice(index + 1, index + 3), 16));
      index += 2;
    } else bytes.push(character.charCodeAt(0) & 0xff);
  }
  return Buffer.from(bytes);
}

const ENCODED_WORD = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/gu;

/** RFC 2047 encoded words, decoded; whitespace between two adjacent encoded words is dropped. */
export function decodeEncodedWords(value: string): string {
  const joined = value.replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)/gu, '$1');
  return joined.replace(ENCODED_WORD, (_word, charset: string, encoding: string, text: string) => {
    const bytes = encoding.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : decodeQ(text);
    return decodeBytes(bytes, charset.split('*')[0] ?? 'utf-8');
  });
}

/** Comments in parentheses removed, honoring quoted strings and escapes. */
function stripComments(value: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\' && (quoted || depth > 0)) {
      if (depth === 0) out += character + (value[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (depth === 0 && character === '"') quoted = !quoted;
    if (!quoted) {
      if (character === '(') {
        depth += 1;
        continue;
      }
      if (character === ')' && depth > 0) {
        depth -= 1;
        continue;
      }
    }
    if (depth === 0) out += character;
  }
  return out;
}

/** Split on `separator` where it is outside quotes, comments, and angle brackets. */
function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\' && quoted) {
      current += character + (value[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (character === '"') quoted = !quoted;
    else if (!quoted && character === '<') angle += 1;
    else if (!quoted && character === '>' && angle > 0) angle -= 1;
    if (!quoted && angle === 0 && character === separator) {
      parts.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/gu, '$1');
  }
  return trimmed;
}

/** An address as compared everywhere: trimmed and lowercased; undefined when it is no address. */
export function normalizeAddress(value: string): string | undefined {
  const address = value.trim().toLowerCase();
  if (address.length > 254 || !EMAIL_PATTERN.test(address) || /[<>"(),;:\\[\]]/u.test(address)) return undefined;
  return address;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}

/**
 * An address list (From, To, Cc, Sender). Undefined when any entry is not a
 * mailbox, including group syntax, so a malformed list never yields a partial
 * one.
 */
export function parseAddressList(value: string): Mailbox[] | undefined {
  const mailboxes: Mailbox[] = [];
  for (const raw of splitTopLevel(value.replace(/\r?\n[ \t]+/gu, ' '), ',')) {
    const entry = stripComments(raw).trim();
    if (entry === '') continue;
    if (splitTopLevel(entry, ':').length > 1) return undefined;
    const open = entry.lastIndexOf('<');
    let address: string | undefined;
    let displayName: string | undefined;
    if (open >= 0) {
      const close = entry.indexOf('>', open);
      if (close < 0 || entry.slice(close + 1).trim() !== '') return undefined;
      address = normalizeAddress(entry.slice(open + 1, close));
      const name = decodeEncodedWords(unquote(entry.slice(0, open))).trim();
      if (name !== '') displayName = name;
    } else {
      address = normalizeAddress(entry);
    }
    if (address === undefined) return undefined;
    mailboxes.push(displayName === undefined ? { address } : { address, displayName });
  }
  return mailboxes.length > 0 ? mailboxes : undefined;
}

export function messageIdsOf(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...value.matchAll(/<[^<>\s]+>/gu)].map((match) => match[0]);
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

function charsetOf(part: GmailMessagePart): string {
  const contentType = headerValue(part.headers ?? [], 'Content-Type') ?? '';
  return /charset\s*=\s*"?([^";\s]+)"?/iu.exec(contentType)?.[1]?.toLowerCase() ?? 'utf-8';
}

function partText(part: GmailMessagePart): string | undefined {
  const data = part.body?.data;
  if (data === undefined) return undefined;
  return decodeBytes(Buffer.from(data, 'base64url'), charsetOf(part)).replace(/\r\n?/gu, '\n');
}

const DELIVERY_STATUS_REPORT_TYPE = /;\s*report-type\s*=\s*"?delivery-status"?(?:\s*;|\s*$)/iu;
const MAX_DSN_BYTES = 64 * 1024;
const MAX_DSN_DIAGNOSTIC = 2_000;
const MAX_DSN_ITEMS = 50;
export const NON_FAILURE_DSN_ACTIONS: ReadonlySet<string> = new Set(['delivered', 'relayed', 'expanded']);
const RECONCILIATION_HEADER_NAMES: ReadonlySet<string> = new Set(
  RECONCILIATION_HEADERS.map((name) => name.toLowerCase()),
);
const DSN_STATUS_PART_TYPES: ReadonlySet<string> = new Set([
  'message/delivery-status',
  'message/global-delivery-status',
]);
const DSN_HEADER_PART_TYPES: ReadonlySet<string> = new Set([
  'text/rfc822-headers',
  'message/rfc822',
  'message/global',
  'message/global-headers',
]);
const EMBEDDED_MESSAGE_PART_TYPES: ReadonlySet<string> = new Set(['message/rfc822', 'message/global']);

/** True when an address belongs to a standard MTA bounce sender (`mailer-daemon` or `postmaster`). */
export function isBounceSenderAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const local = address.slice(0, address.lastIndexOf('@'));
  return local === 'mailer-daemon' || local === 'postmaster';
}

/** True when top-level headers or sender match explicit delivery-bounce indicators. */
export function hasExplicitBounceHeaders(headers: readonly MailHeader[], from: Mailbox | undefined): boolean {
  if (isDeliveryStatusReport(headers) || isBounceSenderAddress(from?.address)) return true;
  return (
    headerValue(headers, 'Return-Path')?.trim() === '<>' &&
    headerValues(headers, 'X-Failed-Recipients').some((value) => value.trim() !== '')
  );
}

/** True when Content-Type declares `multipart/report` with `report-type=delivery-status`. */
export function isDeliveryStatusReport(headers: readonly MailHeader[]): boolean {
  const unfolded = (headerValue(headers, 'Content-Type') ?? '').replace(/\r?\n[ \t]+/gu, ' ');
  return /^\s*multipart\/report\b/iu.test(unfolded) && DELIVERY_STATUS_REPORT_TYPE.test(unfolded);
}

export function partMimeType(part: GmailMessagePart): string {
  const explicit = (part.mimeType ?? '').trim().toLowerCase();
  if (explicit !== '') return explicit;
  const fromHeader = headerValue(part.headers ?? [], 'Content-Type') ?? '';
  return fromHeader.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isDeliveryStatusReportPart(part: GmailMessagePart): boolean {
  const unfolded = (headerValue(part.headers ?? [], 'Content-Type') ?? '').replace(/\r?\n[ \t]+/gu, ' ');
  if (!DELIVERY_STATUS_REPORT_TYPE.test(unfolded)) return false;
  return /^\s*multipart\/report\b/iu.test(unfolded) || partMimeType(part) === 'multipart/report';
}

function partTextBounded(part: GmailMessagePart, maxBytes: number): string | undefined {
  const data = part.body?.data;
  if (data === undefined) return undefined;
  const maxChars = Math.ceil((maxBytes * 4) / 3) + 4;
  const bytes = Buffer.from(data.slice(0, maxChars), 'base64url').subarray(0, maxBytes);
  return decodeBytes(bytes, charsetOf(part)).replace(/\r\n?/gu, '\n');
}

function dsnMessageIdsOf(value: string): string[] {
  const bracketed = messageIdsOf(value);
  if (bracketed.length > 0) return bracketed;
  const trimmed = value.trim();
  return /^[^<>\s@]+@[^<>\s@]+$/u.test(trimmed) ? [`<${trimmed}>`] : [];
}

function parseSingleAddress(raw: string): string | undefined {
  return parseAddressList(raw)?.[0]?.address ?? normalizeAddress(raw.replace(/^<|>$/gu, ''));
}

function decodeRfc6533Utf8Address(value: string): string | undefined {
  let valid = true;
  const decoded = value.replace(/\\x\{([0-9A-Fa-f]{2,6})\}/gu, (_match, hex: string) => {
    const code = parseInt(hex, 16);
    if (
      !Number.isSafeInteger(code) ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      valid = false;
      return '';
    }
    return String.fromCodePoint(code);
  });
  return valid ? decoded : undefined;
}

function parseDsnRecipient(value: string): string | undefined {
  const semi = value.indexOf(';');
  const addressType = semi >= 0 ? value.slice(0, semi).trim().toLowerCase() : '';
  const raw = (semi >= 0 ? value.slice(semi + 1) : value).trim();
  if (raw === '') return undefined;
  const normalized = addressType === 'utf-8' ? decodeRfc6533Utf8Address(raw) : raw;
  return normalized === undefined ? undefined : parseSingleAddress(normalized);
}

function failedRecipientsFromHeaders(headers: readonly MailHeader[]): string[] {
  const out: string[] = [];
  for (const value of headerValues(headers, 'X-Failed-Recipients')) {
    for (const raw of splitTopLevel(value.replace(/\r?\n[ \t]+/gu, ' '), ',')) {
      const cleaned = stripComments(raw).trim();
      if (cleaned === '') continue;
      const address = parseSingleAddress(cleaned);
      if (address !== undefined) out.push(address);
    }
  }
  return out;
}

function extractHeaderMessageIds(headers: readonly MailHeader[]): string[] {
  return RECONCILIATION_HEADERS.flatMap((name) =>
    headerValues(headers, name).flatMap((value) => dsnMessageIdsOf(value)),
  );
}

function extractRawHeaderMessageIds(text: string): string[] {
  const blank = text.search(/\n[ \t]*\n/u);
  const head = (blank >= 0 ? text.slice(0, blank) : text).replace(/\n[ \t]+/gu, ' ');
  const ids: string[] = [];
  for (const line of head.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (RECONCILIATION_HEADER_NAMES.has(name)) {
      ids.push(...dsnMessageIdsOf(line.slice(colon + 1)));
    }
  }
  return ids;
}

interface DsnRecipientBlock {
  readonly action?: string;
  readonly status?: string;
  readonly diagnostic?: string;
  readonly recipients: readonly string[];
}

function dsnActionRank(action: string | undefined): number {
  if (action === 'failed') return 3;
  if (action === 'delayed') return 2;
  if (action !== undefined && !NON_FAILURE_DSN_ACTIONS.has(action)) return 1;
  return 0;
}

function parseDeliveryStatusText(text: string): {
  readonly blocks: readonly DsnRecipientBlock[];
  readonly originalMessageIds: readonly string[];
} {
  const blocks: DsnRecipientBlock[] = [];
  const originalMessageIds: string[] = [];
  for (const section of text.split(/\n[ \t]*\n/u)) {
    const unfolded = section.replace(/\n[ \t]+/gu, ' ');
    let action: string | undefined;
    let status: string | undefined;
    let diagnostic: string | undefined;
    const recipients: string[] = [];
    let hasRecipientField = false;
    for (const line of unfolded.split('\n')) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (value === '') continue;
      if (
        name === 'original-message-id' ||
        name === 'x-original-message-id' ||
        name === 'x-google-original-message-id'
      ) {
        originalMessageIds.push(...dsnMessageIdsOf(value));
      } else if (name === 'action') {
        hasRecipientField = true;
        const token = value
          .split(/[;\s(]/u)[0]
          ?.trim()
          .toLowerCase();
        if (token) action ??= token;
      } else if (name === 'status') {
        hasRecipientField = true;
        status ??= value.split(/\s+/u)[0]?.trim();
      } else if (name === 'diagnostic-code') {
        hasRecipientField = true;
        diagnostic ??= value.replace(/\s+/gu, ' ').slice(0, MAX_DSN_DIAGNOSTIC);
      } else if (name === 'final-recipient' || name === 'original-recipient') {
        hasRecipientField = true;
        const address = parseDsnRecipient(value);
        if (address !== undefined) recipients.push(address);
      }
    }
    if (hasRecipientField) {
      blocks.push({
        ...(action === undefined ? {} : { action }),
        ...(status === undefined ? {} : { status }),
        ...(diagnostic === undefined ? {} : { diagnostic }),
        recipients,
      });
    }
  }
  return { blocks, originalMessageIds };
}

function isAttachment(part: GmailMessagePart): boolean {
  return (part.filename ?? '') !== '' || part.body?.attachmentId !== undefined;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeHtmlEntities(text: string): string {
  // Mail is untrusted: a numeric entity outside Unicode stays as written instead of throwing.
  const point = (value: number, entity: string): string =>
    Number.isSafeInteger(value) && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) return point(parseInt(code.slice(2), 16), entity);
    if (code.startsWith('#')) return point(parseInt(code.slice(1), 10), entity);
    return ENTITIES[code.toLowerCase()] ?? entity;
  });
}

export function htmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '')
      .replace(/<br\s*\/?>/giu, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)\s*>/giu, '\n')
      .replace(/<[^>]*>/gu, ''),
  )
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/** Anchor labels and complete targets, decoded without interpreting what the links do. */
export function htmlLinks(html: string): readonly { readonly label: string; readonly href: string }[] {
  const links: { label: string; href: string }[] = [];
  const markup = html.replace(/<!--[\s\S]*?-->/gu, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '');
  for (const anchor of markup.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a\s*>/giu)) {
    const attributes = anchor[1] ?? '';
    for (const attribute of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/gu)) {
      if (attribute[1]?.toLowerCase() !== 'href') continue;
      const href = attribute[2] ?? attribute[3] ?? attribute[4];
      if (href !== undefined) links.push({ label: htmlToText(anchor[2] ?? ''), href: decodeHtmlEntities(href) });
      break;
    }
  }
  return links;
}

/**
 * Where an HTML body starts quoting: Gmail's quote, a blockquote (Apple Mail,
 * Gmail), or Outlook's reply-and-forward header.
 */
const HTML_QUOTE = /<div\b[^>]*\bclass="[^"]*\bgmail_quote\b|<blockquote\b|<div\b[^>]*\bid="divRplyFwdMsg"/iu;

/** An HTML-only body's text, with everything from its quote on marked `> `, as a plain-text part would quote it. */
function htmlBodyText(html: string): string {
  const start = html.search(HTML_QUOTE);
  if (start < 0) return htmlToText(html);
  const quoted = htmlToText(html.slice(start))
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
  return `${htmlToText(html.slice(0, start))}\n\n${quoted}`;
}

function attachmentOf(part: GmailMessagePart): MailAttachment {
  const { attachmentId, data } = part.body ?? {};
  const contentId = headerValue(part.headers ?? [], 'Content-ID')
    ?.trim()
    .replace(/^<([^<>]+)>$/u, '$1');
  return {
    filename: part.filename ?? '',
    mimeType: (part.mimeType ?? 'application/octet-stream').toLowerCase(),
    size: part.body?.size ?? 0,
    ...(contentId ? { contentId } : {}),
    ...(attachmentId === undefined ? {} : { attachmentId }),
    ...(attachmentId === undefined && data !== undefined ? { data } : {}),
  };
}

function receivedAt(internalDate: string | undefined): Date | undefined {
  if (internalDate === undefined || !/^\d{1,15}$/u.test(internalDate)) return undefined;
  const date = new Date(Number(internalDate));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const MAX_DSN_ATTACHMENT_FETCHES = 4;

/**
 * Fetches inline data for attachment-backed delivery-status and returned-header
 * parts within a valid top-level (or signed top-level) delivery-status report,
 * so `parseGmailMessage` can extract DSN fields and original Message-IDs even
 * when Gmail stores those parts by `attachmentId`.
 */
export async function hydrateDeliveryReportParts(
  message: GmailMessage,
  getAttachment: (messageId: string, attachmentId: string) => Promise<string | undefined>,
): Promise<GmailMessage> {
  const payload = message.payload;
  if (payload === undefined) return message;
  let fetches = 0;

  const hydratePart = async (part: GmailMessagePart, allowDeliveryReport: boolean): Promise<GmailMessagePart> => {
    if (!allowDeliveryReport || isAttachment(part)) return part;
    if (isDeliveryStatusReportPart(part)) {
      const children = part.parts ?? [];
      let changed = false;
      const nextChildren: GmailMessagePart[] = [];
      for (const child of children) {
        const childType = partMimeType(child);
        const attachmentId = child.body?.attachmentId;
        if (
          (DSN_STATUS_PART_TYPES.has(childType) || DSN_HEADER_PART_TYPES.has(childType)) &&
          child.body?.data === undefined &&
          attachmentId !== undefined &&
          fetches < MAX_DSN_ATTACHMENT_FETCHES
        ) {
          fetches += 1;
          const data = await getAttachment(message.id, attachmentId);
          if (data !== undefined) {
            changed = true;
            nextChildren.push({ ...child, body: { ...child.body, data } });
            continue;
          }
        }
        nextChildren.push(child);
      }
      return changed ? { ...part, parts: nextChildren } : part;
    }
    if (partMimeType(part) !== 'multipart/signed') return part;
    const children = part.parts ?? [];
    let changed = false;
    const nextChildren: GmailMessagePart[] = [];
    for (const child of children) {
      const nextChild = await hydratePart(child, true);
      if (nextChild !== child) changed = true;
      nextChildren.push(nextChild);
    }
    return changed ? { ...part, parts: nextChildren } : part;
  };

  const nextPayload = await hydratePart(payload, true);
  return nextPayload === payload ? message : { ...message, payload: nextPayload };
}

/** A Gmail message (format `full` or `metadata`) reduced to what routing reads. */
export function parseGmailMessage(message: GmailMessage): ParsedMail {
  const payload = message.payload ?? {};
  const headers = payload.headers ?? [];
  let plain: string | undefined;
  let html: string | undefined;
  const attachments: MailAttachment[] = [];
  let hasDeliveryReport = false;
  let statusUnreadable = false;
  const dsnBlocks: DsnRecipientBlock[] = [];
  const dsnMessageIds: string[] = [];

  const inspectDeliveryReportChildren = (children: readonly GmailMessagePart[]): Set<GmailMessagePart> => {
    const consumed = new Set<GmailMessagePart>();
    for (const child of children) {
      const childType = partMimeType(child);
      if (DSN_STATUS_PART_TYPES.has(childType)) {
        consumed.add(child);
        const text = partTextBounded(child, MAX_DSN_BYTES);
        if (text !== undefined) {
          const parsed = parseDeliveryStatusText(text);
          dsnBlocks.push(...parsed.blocks);
          dsnMessageIds.push(...parsed.originalMessageIds);
        } else {
          statusUnreadable = true;
        }
      } else if (DSN_HEADER_PART_TYPES.has(childType)) {
        consumed.add(child);
        dsnMessageIds.push(...extractHeaderMessageIds(child.headers ?? []));
        const text = partTextBounded(child, MAX_DSN_BYTES);
        if (text !== undefined) dsnMessageIds.push(...extractRawHeaderMessageIds(text));
        if (EMBEDDED_MESSAGE_PART_TYPES.has(childType)) {
          for (const inner of child.parts ?? []) {
            dsnMessageIds.push(...extractHeaderMessageIds(inner.headers ?? []));
          }
        }
      }
    }
    return consumed;
  };

  const visit = (part: GmailMessagePart, allowDeliveryReport: boolean): void => {
    const type = partMimeType(part);
    const attachment = isAttachment(part);
    const consumed =
      allowDeliveryReport && !attachment && isDeliveryStatusReportPart(part)
        ? ((hasDeliveryReport = true), inspectDeliveryReportChildren(part.parts ?? []))
        : undefined;

    if (EMBEDDED_MESSAGE_PART_TYPES.has(type)) {
      if (attachment) attachments.push(attachmentOf(part));
      return;
    }
    if (attachment) {
      attachments.push(attachmentOf(part));
      return;
    }
    if (type === 'text/plain' && plain === undefined) plain = partText(part);
    else if (type === 'text/html' && html === undefined) html = partText(part);

    const allowChildDeliveryReport = allowDeliveryReport && type === 'multipart/signed';
    for (const child of part.parts ?? []) {
      if (consumed?.has(child)) continue;
      visit(child, allowChildDeliveryReport);
    }
  };

  visit(payload, true);

  const fromList = parseAddressList(headerValues(headers, 'From').join(', '));
  const from = headerValues(headers, 'From').length === 1 && fromList?.length === 1 ? fromList[0] : undefined;
  const list = (name: string) => parseAddressList(headerValues(headers, name).join(', ')) ?? [];

  const explicitBounce = hasDeliveryReport || hasExplicitBounceHeaders(headers, from);

  const primaryBlock = [...dsnBlocks].sort((a, b) => dsnActionRank(b.action) - dsnActionRank(a.action))[0];
  const hasFailureOrDelay = dsnBlocks.some((block) => dsnActionRank(block.action) >= 1);
  const recipientActions = new Map<string, string | undefined>();
  for (const block of dsnBlocks) {
    if (hasFailureOrDelay && dsnActionRank(block.action) < 1) continue;
    for (const address of block.recipients) {
      if (
        !recipientActions.has(address) ||
        dsnActionRank(block.action) > dsnActionRank(recipientActions.get(address))
      ) {
        recipientActions.set(address, block.action);
      }
    }
  }
  if (explicitBounce) {
    for (const address of failedRecipientsFromHeaders(headers)) {
      if (!recipientActions.has(address) || recipientActions.get(address) === undefined) {
        recipientActions.set(address, 'failed');
      }
    }
  }
  const recipients: DsnRecipient[] = [...recipientActions.entries()]
    .slice(0, MAX_DSN_ITEMS)
    .map(([address, action]) => ({ address, ...(action === undefined ? {} : { action }) }));
  const finalRecipients = recipients.map((entry) => entry.address);
  const originalMessageIds = [...new Set(dsnMessageIds)].slice(0, MAX_DSN_ITEMS);

  const dsn: ParsedBounce | undefined =
    hasDeliveryReport || primaryBlock !== undefined || finalRecipients.length > 0 || originalMessageIds.length > 0
      ? {
          ...(primaryBlock?.action === undefined ? {} : { action: primaryBlock.action }),
          ...(primaryBlock?.status === undefined ? {} : { status: primaryBlock.status }),
          ...(primaryBlock?.diagnostic === undefined ? {} : { diagnostic: primaryBlock.diagnostic }),
          finalRecipients,
          recipients,
          originalMessageIds,
          ...(hasDeliveryReport ? { structured: true as const } : {}),
          ...(statusUnreadable && primaryBlock === undefined ? { statusUnreadable: true as const } : {}),
        }
      : undefined;

  return {
    id: message.id,
    threadId: message.threadId,
    labelIds: message.labelIds ?? [],
    headers,
    from,
    to: list('To'),
    cc: list('Cc'),
    subject: decodeEncodedWords(headerValue(headers, 'Subject') ?? '')
      .replace(/\s+/gu, ' ')
      .trim(),
    rfcMessageId: messageIdsOf(headerValue(headers, 'Message-ID'))[0],
    inReplyTo: messageIdsOf(headerValue(headers, 'In-Reply-To')),
    references: messageIdsOf(headerValue(headers, 'References')),
    text: (plain ?? (html === undefined ? '' : htmlBodyText(html))).trim(),
    html,
    attachments,
    receivedAt: receivedAt(message.internalDate),
    ...(dsn === undefined ? {} : { dsn }),
  };
}

const QUOTE_START = [
  /^>/u,
  /^On\b.*\bwrote:\s*$/u,
  /^-{2,}\s*Forwarded message\s*-{2,}/iu,
  /^-{3,}\s*Original Message\s*-{3,}/iu,
  /^_{10,}\s*$/u,
  // Apple Mail, on a Mac and an iPhone.
  /^Begin forwarded message:\s*$/iu,
];

/** Outlook's bare header block: a From line, then Sent or Date, and To or Subject, within the next lines. */
function startsHeaderBlock(lines: readonly string[], index: number): boolean {
  if (!/^\*?From:\*?\s*\S/u.test(lines[index] ?? '')) return false;
  const next = lines.slice(index + 1, index + 5);
  return (
    next.some((line) => /^\*?(?:Sent|Date):\*?\s*\S/u.test(line)) &&
    next.some((line) => /^\*?(?:To|Subject):\*?/u.test(line))
  );
}

const FORWARD_SUBJECT = /^\s*(?:re:\s*)*fwd?:/iu;

/**
 * The writer's own words, and everything quoted or forwarded below them.
 * Quoted text is someone else's, so it is never read as the writer's. A
 * forward whose client left no marker this knows (its `subject` says `Fwd:`)
 * keeps only its first paragraph as the writer's.
 */
export function splitQuoted(text: string, subject = ''): { readonly own: string; readonly quoted: string } {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const trimmed = lines.map((line) => line.trimStart());
  const start = trimmed.findIndex((line, index) => {
    if (QUOTE_START.some((pattern) => pattern.test(line))) return true;
    // "On <date>, <name>" wrapped onto a second line ending in "wrote:".
    if (/^On\b/u.test(line) && /\bwrote:\s*$/u.test(trimmed[index + 1] ?? '')) return true;
    return startsHeaderBlock(trimmed, index);
  });
  if (start >= 0) {
    return { own: lines.slice(0, start).join('\n').trim(), quoted: lines.slice(start).join('\n').trim() };
  }
  if (FORWARD_SUBJECT.test(subject)) {
    const [first = '', ...rest] = text.trim().split(/\n[ \t]*\n/u);
    return { own: first.trim(), quoted: rest.join('\n\n').trim() };
  }
  return { own: text.trim(), quoted: '' };
}

// ---------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------

export interface MailFile extends OutboundFile {
  /** A fresh host-generated identifier for an inline image. */
  readonly inlineId?: string;
}

export interface OutgoingMail {
  readonly from: Mailbox;
  /** The recipients, exactly as placed; together they are what the audience check saw. */
  readonly to: readonly string[];
  readonly cc: readonly string[];
  /** Delivered to, never shown to anyone else. */
  readonly bcc: readonly string[];
  /** The thread's subject; a reply's gains "Re:" once. */
  readonly subject: string;
  readonly messageId: string;
  /** The message this answers, which makes it a reply. */
  readonly inReplyTo?: string;
  readonly references: readonly string[];
  /** The body as `renderEmail` made it: the plain text it was written in, and its HTML. */
  readonly text: string;
  readonly html: string;
  readonly attachments?: readonly MailFile[];
  readonly date: Date;
}

type Addressing = Omit<OutgoingMail, 'text' | 'html' | 'attachments'>;

/** The longest line written: RFC 2045 holds encoded lines to 76 characters, and headers fold to the same. */
const MAX_LINE = 76;
/** UTF-8 bytes per RFC 2047 encoded word, so a header's name and its first word fit on one line. */
const ENCODED_WORD_BYTES = 39;

function isControl(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code <= 0x1f || code === 0x7f;
}

/** One line, with no control character that could end a header early. */
export function oneLine(value: string): string {
  return Array.from(value, (character) => (isControl(character) ? ' ' : character))
    .join('')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isPlainAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/u.test(value);
}

/** RFC 2047 encoded words, each of whole characters, separated by spaces a header folds at. */
function encodeWords(value: string): string {
  const word = (chunk: string) => `=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`;
  const words: string[] = [];
  let chunk = '';
  for (const character of value) {
    if (chunk !== '' && Buffer.byteLength(chunk + character, 'utf8') > ENCODED_WORD_BYTES) {
      words.push(word(chunk));
      chunk = '';
    }
    chunk += character;
  }
  if (chunk !== '') words.push(word(chunk));
  return words.join(' ');
}

function headerText(value: string): string {
  const line = oneLine(value);
  return isPlainAscii(line) ? line : encodeWords(line);
}

function mailboxText(mailbox: Mailbox): string {
  const name = mailbox.displayName === undefined ? '' : oneLine(mailbox.displayName);
  if (name === '') return mailbox.address;
  if (!isPlainAscii(name)) return `${encodeWords(name)} <${mailbox.address}>`;
  return /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]+$/u.test(name)
    ? `${name} <${mailbox.address}>`
    : `"${name.replace(/(["\\])/gu, '\\$1')}" <${mailbox.address}>`;
}

/** `Name: value`, folded at spaces so each line stays within 76 characters wherever a space allows. */
function headerLine(name: string, value: string): string {
  const [first, ...rest] = value.split(' ');
  const lines: string[] = [];
  let line = `${name}: ${first}`;
  for (const word of rest) {
    if (line.length + 1 + word.length > MAX_LINE) {
      lines.push(line);
      line = ` ${word}`;
    } else line += ` ${word}`;
  }
  return [...lines, line].join('\r\n');
}

function replySubject(subject: string): string {
  return subject === '' || /^re:/iu.test(subject) ? subject : `Re: ${subject}`;
}

function messageIdToken(value: string): string {
  if (!/^<[^<>\s]+>$/u.test(value)) throw new Error(`Not a message ID: ${JSON.stringify(value)}`);
  return value;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An RFC 5322 date in UTC. */
function mailDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
  );
}

function addressLine(name: 'To' | 'Cc' | 'Bcc', addresses: readonly string[]): string[] {
  if (addresses.length === 0) return [];
  const checked = addresses.map((address) => {
    const normalized = normalizeAddress(address);
    if (normalized === undefined) throw new Error(`Not an email address: ${JSON.stringify(address)}`);
    return normalized;
  });
  return [headerLine(name, checked.join(', '))];
}

/** The headers above the MIME ones, Bcc among them, in the order Gmail reads them. */
function addressingHeaders(mail: Addressing): string[] {
  if (mail.to.length + mail.cc.length + mail.bcc.length === 0) {
    throw new Error('A message needs at least one recipient');
  }
  const subject = oneLine(mail.subject);
  const references = mail.references.map(messageIdToken);
  return [
    headerLine('From', mailboxText(mail.from)),
    ...addressLine('To', mail.to),
    ...addressLine('Cc', mail.cc),
    ...addressLine('Bcc', mail.bcc),
    headerLine('Subject', headerText(mail.inReplyTo === undefined ? subject : replySubject(subject))),
    `Date: ${mailDate(mail.date)}`,
    `Message-ID: ${messageIdToken(mail.messageId)}`,
    ...(mail.inReplyTo === undefined ? [] : [`In-Reply-To: ${messageIdToken(mail.inReplyTo)}`]),
    ...(references.length === 0 ? [] : [headerLine('References', references.join(' '))]),
    'MIME-Version: 1.0',
  ];
}

interface Entity {
  readonly headers: readonly string[];
  readonly body: string;
}

function serialize(entity: Entity): string {
  return `${entity.headers.join('\r\n')}\r\n\r\n${entity.body}`;
}

/** One line of text, quoted-printable (RFC 2045 §6.7), soft-broken so no encoded line passes 76 characters. */
function quotedPrintableLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8');
  const lines: string[] = [];
  let current = '';
  bytes.forEach((byte, index) => {
    const blank = byte === 0x20 || byte === 0x09;
    const literal = (byte >= 0x21 && byte <= 0x7e && byte !== 0x3d) || (blank && index < bytes.length - 1);
    const token = literal ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    if (current.length + token.length > MAX_LINE - 1) {
      lines.push(`${current}=`);
      current = '';
    }
    current += token;
  });
  return [...lines, current].join('\r\n');
}

function textEntity(subtype: 'plain' | 'html', content: string): Entity {
  return {
    headers: [`Content-Type: text/${subtype}; charset=UTF-8`, 'Content-Transfer-Encoding: quoted-printable'],
    body: content
      .split(/\r\n|\r|\n/u)
      .map(quotedPrintableLine)
      .join('\r\n'),
  };
}

/** The types of the files people send most; any other goes as bytes, which mail clients name by extension. */
const ATTACHMENT_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  ics: 'text/calendar',
  txt: 'text/plain',
  csv: 'text/csv',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  html: 'text/html',
  eml: 'message/rfc822',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
};

export function unnamedAttachment(type: string, index: number): string {
  const extension = Object.keys(ATTACHMENT_TYPES).find((key) => ATTACHMENT_TYPES[key] === type);
  return `attachment-${index}.${extension ?? 'bin'}`;
}

/** A file's name as a parameter: quoted when it is plain ASCII, RFC 2231 encoded when it is not. */
function fileParameter(name: 'name' | 'filename', filename: string): string {
  const value = oneLine(filename);
  if (isPlainAscii(value)) return `${name}="${value.replace(/(["\\])/gu, '\\$1')}"`;
  const encoded = encodeURIComponent(value).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${name}*=UTF-8''${encoded}`;
}

function attachmentEntity(file: MailFile): Entity {
  const extension = /\.([A-Za-z0-9]+)$/u.exec(file.filename)?.[1]?.toLowerCase() ?? '';
  const declared =
    file.mimeType && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/iu.test(file.mimeType)
      ? file.mimeType
      : (ATTACHMENT_TYPES[extension] ?? 'application/octet-stream');
  // Base64 would be invalid on a message or multipart container. A copied
  // calendar is a download, not a fresh invitation from the assistant.
  const type =
    /^(?:message\/|multipart\/)/iu.test(declared) || file.mimeType?.toLowerCase() === 'text/calendar'
      ? 'application/octet-stream'
      : declared;
  if (file.inlineId && !/^[a-z0-9.-]+@[a-z0-9.-]+$/iu.test(file.inlineId)) throw new Error('Invalid inline image id');
  return {
    headers: [
      headerLine('Content-Type', `${type}; ${fileParameter('name', file.filename)}`),
      headerLine(
        'Content-Disposition',
        `${file.inlineId ? 'inline' : 'attachment'}; ${fileParameter('filename', file.filename)}`,
      ),
      ...(file.inlineId ? [`Content-ID: <${file.inlineId}>`] : []),
      'Content-Transfer-Encoding: base64',
    ],
    body: (file.data.toString('base64').match(/.{1,76}/gu) ?? []).join('\r\n'),
  };
}

/** Parts under a fresh random boundary, which no part can contain by chance. */
function multipart(subtype: 'alternative' | 'mixed' | 'related', parts: readonly Entity[]): Entity {
  const boundary = `=_${randomBytes(12).toString('hex')}`;
  const rootType = subtype === 'related' ? ' type="text/html";' : '';
  return {
    headers: [headerLine('Content-Type', `multipart/${subtype};${rootType} boundary="${boundary}"`)],
    body: `${parts.map((part) => `--${boundary}\r\n${serialize(part)}\r\n`).join('')}--${boundary}--`,
  };
}

/**
 * An email, as the RFC 822 text `users.messages.send` takes (before
 * base64url): `multipart/alternative` with the plain text first, inside
 * `multipart/mixed` when files go with it.
 */
export function buildMime(mail: OutgoingMail): string {
  const headers = addressingHeaders(mail);
  const inline = (mail.attachments ?? []).filter((file) => file.inlineId);
  const files = (mail.attachments ?? []).filter((file) => !file.inlineId);
  const html = textEntity('html', mail.html);
  const rich = inline.length ? multipart('related', [html, ...inline.map(attachmentEntity)]) : html;
  const body = multipart('alternative', [textEntity('plain', mail.text), rich]);
  const root = files.length === 0 ? body : multipart('mixed', [body, ...files.map(attachmentEntity)]);
  return serialize({ headers: [...headers, ...root.headers], body: root.body });
}

/** The `raw` field `users.messages.send` takes. */
export function encodeRaw(mime: string): string {
  return Buffer.from(mime, 'utf8').toString('base64url');
}

/** A Message-ID allocated before the send, so a retry can find the message it may already have sent. */
export function newMessageId(domain: string): string {
  return `<gws-ea.${randomUUID()}@${domain}>`;
}
