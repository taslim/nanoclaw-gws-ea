/** Read a single Gmail message. The host owns every byte copied into the forward. */
import { randomUUID } from 'node:crypto';

import { forbidden } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { matchesSignInWindow } from './sign-in-windows.js';
import { isReservedSignInMail } from './db.js';
import type { GmailMessagePart } from './gmail-api.js';
import {
  headerValue,
  MAX_ATTACHMENT_BYTES,
  parseGmailMessage,
  partMimeType,
  unnamedAttachment,
  type MailFile,
  type ParsedMail,
} from './mime.js';
import type { InboxRuntime } from './runtime.js';

export async function checkForwardSource(mail: ParsedMail): Promise<void> {
  if (!mail.receivedAt)
    throw forbidden('Gmail did not provide a receipt time for this message. Nothing was forwarded.');
  if ((await isReservedSignInMail(mail.id)) || (await matchesSignInWindow(getDb(), mail))) {
    throw forbidden('A sign-in message cannot be forwarded.');
  }
}

export interface ForwardSource {
  readonly mail: ParsedMail;
  readonly segments: readonly Pick<ParsedMail, 'text' | 'html'>[];
  readonly files: MailFile[];
  readonly inline: ReadonlyMap<string, string>;
}

// Mixed mail can resume after a file. Keep each alternative group together so
// its plain and HTML versions represent one segment, not two copies.
function bodySegments(part: GmailMessagePart): GmailMessagePart[] {
  if (part.filename) return [];
  if (partMimeType(part) === 'multipart/alternative' || !part.parts?.length) return [part];
  return part.parts.flatMap(bodySegments);
}

export async function forwardSource(runtime: InboxRuntime, id: string): Promise<ForwardSource> {
  const message = await runtime.gmail.getMessage(id, 'full');
  if (message?.id !== id || !message.payload || message.labelIds?.includes('DRAFT')) {
    throw forbidden('Select an existing, sent or received Gmail message to forward.');
  }
  await checkForwardSource(parseGmailMessage({ ...message, payload: { headers: message.payload.headers } }));
  let bytes = 0;
  let count = 0;

  // Gmail may store a large text body behind an attachment ID. Conversely, a file
  // can have no filename and be supplied directly in the message.
  async function hydrate(part: GmailMessagePart): Promise<GmailMessagePart> {
    const type = partMimeType(part);
    if (
      type.startsWith('multipart/') &&
      !part.filename &&
      (part.parts?.length || (part.body?.size === 0 && !part.body.data && !part.body.attachmentId))
    ) {
      const parts: GmailMessagePart[] = [];
      for (const child of part.parts ?? []) parts.push(await hydrate(child));
      return { ...part, parts };
    }
    const attachment =
      part.filename ||
      /^attachment\b/iu.test(headerValue(part.headers ?? [], 'Content-Disposition') ?? '') ||
      (type !== 'text/plain' && type !== 'text/html');
    const size = part.body?.size;
    if (bytes + (size ?? 0) > MAX_ATTACHMENT_BYTES) throw forbidden('This message and its attachments exceed 25 MiB.');
    const data = part.body?.attachmentId
      ? await runtime.gmail.getAttachment(id, part.body.attachmentId)
      : (part.body?.data ?? (size === 0 && !part.parts?.length ? '' : undefined));
    if (data === undefined || !/^[A-Za-z0-9_-]*={0,2}$/u.test(data) || data.replace(/=+$/u, '').length % 4 === 1) {
      throw forbidden('Could not read the entire message or an attachment. Nothing was forwarded.');
    }
    const length = Buffer.byteLength(data, 'base64url');
    if (size !== undefined && size !== length)
      throw forbidden('Incomplete message or attachment. Nothing was forwarded.');
    bytes += length;
    if (bytes > MAX_ATTACHMENT_BYTES) throw forbidden('This message and its attachments exceed 25 MiB.');
    return {
      ...part,
      mimeType: type,
      body: { size: length, data },
      ...(attachment && !part.filename ? { filename: unnamedAttachment(type, ++count) } : {}),
    };
  }
  const payload = await hydrate(message.payload);
  const mail = parseGmailMessage({ ...message, payload });
  if (mail.dsn?.structured) throw forbidden('A delivery status report cannot be forwarded intact.');
  const parts = bodySegments(payload);
  const segments = parts.length > 1 ? parts.map((part) => parseGmailMessage({ ...message, payload: part })) : [mail];
  const inline = new Map<string, string>();
  const files = mail.attachments.map((file): MailFile => {
    if (file.data === undefined) throw forbidden('An attachment is missing. Nothing was forwarded.');
    const copy = { filename: file.filename, mimeType: file.mimeType, data: Buffer.from(file.data, 'base64url') };
    if (!file.contentId || !/^image\/(?:jpeg|png|gif|webp)$/u.test(file.mimeType) || inline.has(file.contentId))
      return copy;
    const inlineId = `${randomUUID()}@inline.local`;
    inline.set(file.contentId, inlineId);
    return { ...copy, inlineId };
  });
  return { mail, segments, files, inline };
}
