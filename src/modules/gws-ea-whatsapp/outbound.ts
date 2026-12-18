import { createHash, randomUUID } from 'node:crypto';

import type { AnyMessageContent } from '@whiskeysockets/baileys';

import { ChannelNotConnectedError, type OutboundMessage } from '../../channels/adapter.js';
import { escapeInvisibles } from '../../card-text.js';
import { answerInstructions, normalizeOptions, type RawOption } from '../../channels/ask-question.js';
import { indexPostedRequest } from '../../channels/answers.js';
import { cardProblems, isCardPart, type CardPart } from '../../channels/card-parts.js';
import { OutboundRefusedError } from '../../delivery.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { whatsappStatusCode, type WhatsAppContacts, type WhatsAppOutreachRequest } from './contacts.js';
import { outageAt, type WhatsAppLink, type WhatsAppPerson } from './paths.js';
import type { SqliteStateAdapter } from '../../state-sqlite.js';
import type { WhatsAppSocket } from './adapter.js';
import { formatWhatsApp } from './format.js';
import type { WhatsAppIndex } from './index-store.js';
import { principalTimezoneForWhatsApp, whatsAppNeedsRelinkOutboundReason } from './status.js';

const HELD_SEND_LIMIT_MS = 4 * 60 * 60 * 1000;
/** Baileys rc14 messages-send.js spreads caller options after generateMessageIDV2 and relays fullMsg.key.id. */
export function whatsappMessageId(rowId: string, part = 0): string {
  return `3EB0${createHash('sha256').update(rowId).update(`:${part}`).digest('hex').slice(0, 28).toUpperCase()}`;
}

function rawOptions(value: unknown): RawOption[] {
  if (!Array.isArray(value)) throw new Error('WhatsApp request has no options');
  return value.map((item: unknown): RawOption => {
    if (typeof item === 'string') return item;
    if (!isRecord(item) || typeof item.label !== 'string') throw new Error('WhatsApp request has an invalid option');
    return {
      label: item.label,
      ...(typeof item.value === 'string' ? { value: item.value } : {}),
      ...(typeof item.selectedLabel === 'string' ? { selectedLabel: item.selectedLabel } : {}),
      ...(item.reaction === 'thumbs_down' ? { reaction: item.reaction } : {}),
    };
  });
}

/** Make control, bidi, and invisible characters visible while keeping ordinary whitespace and backticks. */
function visibleText(text: string): string {
  return text
    .split(/([\t\r\n`])/u)
    .map((part) => (/^[\t\r\n`]$/u.test(part) ? part : escapeInvisibles(part)))
    .join('');
}

function renderCardPart(part: CardPart): string {
  const props = isRecord(part.props) ? part.props : {};
  switch (part.type) {
    case 'Text': {
      const content = typeof props.content === 'string' ? props.content : '';
      if (!content) return '';
      if (props.style === 'bold') return `**${content}**`;
      if (props.style === 'muted') return `*${content}*`;
      return content;
    }
    case 'Fields': {
      const fields = Array.isArray(part.children) ? part.children : [];
      const lines: string[] = [];
      for (const field of fields) {
        if (!isRecord(field) || field.type !== 'Field') continue;
        const fieldProps = isRecord(field.props) ? field.props : {};
        const label = typeof fieldProps.label === 'string' ? fieldProps.label : '';
        const value =
          typeof fieldProps.value === 'string'
            ? fieldProps.value
            : Number.isFinite(fieldProps.value)
              ? String(fieldProps.value)
              : '';
        if (label && value) lines.push(`**${label}:** ${value}`);
      }
      return lines.join('\n');
    }
    case 'Table': {
      const headers = Array.isArray(props.headers) ? props.headers.map(String) : [];
      const rows = Array.isArray(props.rows)
        ? props.rows.filter(Array.isArray).map((row) => row.map(String).join(' | '))
        : [];
      const caption = typeof props.caption === 'string' && props.caption.trim() ? `*${props.caption.trim()}*` : '';
      const headerLine = headers.length > 0 ? `**${headers.join(' | ')}**` : '';
      return [caption, headerLine, ...rows].filter(Boolean).join('\n');
    }
    case 'Chart': {
      const title = typeof props.title === 'string' ? `**${props.title}**` : '';
      const chart = isRecord(props.chart) ? props.chart : {};
      const lines: string[] = title ? [title] : [];
      if (chart.type === 'pie' && Array.isArray(chart.segments)) {
        for (const segment of chart.segments) {
          if (!isRecord(segment)) continue;
          lines.push(`- ${String(segment.label)}: ${String(segment.value)}`);
        }
      } else if (
        (chart.type === 'bar' || chart.type === 'line' || chart.type === 'area') &&
        Array.isArray(chart.categories) &&
        Array.isArray(chart.series)
      ) {
        const categories = chart.categories.map(String);
        const axes = [
          typeof chart.xLabel === 'string' ? chart.xLabel : '',
          typeof chart.yLabel === 'string' ? chart.yLabel : '',
        ].filter(Boolean);
        if (axes.length > 0) lines.push(`*${axes.join(' / ')}*`);
        for (const entry of chart.series) {
          if (!isRecord(entry) || !Array.isArray(entry.values)) continue;
          const values: unknown[] = entry.values;
          const points = categories.map((cat, index) => `${cat}: ${String(values[index])}`).join(', ');
          lines.push(`- ${String(entry.name)}: ${points}`);
        }
      }
      return lines.join('\n');
    }
    case 'Divider':
      return '';
    default:
      return '';
  }
}

function renderCardContent(content: Record<string, unknown>): string | null {
  if (!isRecord(content.card)) {
    throw new OutboundRefusedError('gws-ea-whatsapp:invalid-card', 'WhatsApp card refused: card must be an object');
  }
  const card = content.card;
  const problems = cardProblems(card);
  if (problems.length > 0) {
    throw new OutboundRefusedError('gws-ea-whatsapp:invalid-card', `WhatsApp card refused: ${problems.join('; ')}`);
  }
  const blocks: string[] = [];
  if (typeof card.title === 'string' && card.title.trim()) blocks.push(`**${card.title.trim()}**`);
  if (typeof card.description === 'string' && card.description.trim()) blocks.push(card.description);
  if (Array.isArray(card.children)) {
    for (const child of card.children) {
      if (isCardPart(child)) {
        const rendered = renderCardPart(child);
        if (rendered) blocks.push(rendered);
      } else if (typeof child === 'string' && child) {
        blocks.push(child);
      } else if (isRecord(child) && typeof child.text === 'string' && child.text) {
        blocks.push(child.text);
      }
    }
  }
  if (Array.isArray(card.actions)) {
    const links: string[] = [];
    for (const action of card.actions) {
      if (!isRecord(action)) continue;
      if (typeof action.url === 'string' && action.url && typeof action.label === 'string' && action.label) {
        links.push(`[${action.label}](${action.url})`);
      }
    }
    if (links.length > 0) blocks.push(links.join('\n'));
  }
  if (blocks.length > 0) return blocks.join('\n\n');
  if (typeof content.fallbackText === 'string' && content.fallbackText.trim()) return content.fallbackText.trim();
  return null;
}

function words(content: Record<string, unknown>): string {
  if (content.type === 'ask_question') {
    if (typeof content.title !== 'string' || typeof content.questionId !== 'string')
      throw new Error('WhatsApp request has no title or question id');
    if (content.requirePresentation === true)
      throw new Error('WhatsApp cannot present a request requiring a custom card');
    const options = normalizeOptions(rawOptions(content.options));
    const how = answerInstructions(options, content.fromAgent === true ? 'question' : 'approval');
    return [`**${content.title}**`, typeof content.question === 'string' ? content.question : '', how]
      .filter(Boolean)
      .join('\n\n');
  }
  const text =
    typeof content.markdown === 'string' ? content.markdown : typeof content.text === 'string' ? content.text : '';
  if (text) return text;
  if (isRecord(content.terminalCard) && typeof content.terminalCard.resolution === 'string')
    return content.terminalCard.resolution;
  return '';
}

export type WhatsAppDirectSendDecision = 'allowed' | 'principal-unbound' | 'principal-number-changed';

export interface WhatsAppOutboundOptions {
  readonly index: WhatsAppIndex;
  readonly contacts: WhatsAppContacts;
  readonly resolvePerson: (jid: string) => Promise<WhatsAppPerson | undefined>;
  readonly directSendAllowed: (person: WhatsAppPerson) => Promise<WhatsAppDirectSendDecision>;
  readonly link: () => Promise<WhatsAppLink | undefined>;
  readonly state: SqliteStateAdapter;
  readonly socket: () => WhatsAppSocket | undefined;
  readonly connected: () => boolean;
  readonly sender: () => string;
  readonly now: () => number;
}

export function createWhatsAppOutbound(options: WhatsAppOutboundOptions) {
  const inflight = new Map<string, Promise<string>>();
  async function deliver(
    platformId: string,
    message: OutboundMessage,
    key: string,
    host: boolean,
    request?: WhatsAppOutreachRequest,
  ): Promise<string> {
    if (!isRecord(message.content)) throw new Error('WhatsApp outbound content must be an object');
    const content = message.content;
    let admittedRequest = request;
    const messageId = whatsappMessageId(key);
    const originalTime = message.timestamp === undefined ? options.now() : Date.parse(message.timestamp);
    if (!Number.isFinite(originalTime)) throw new Error('WhatsApp outbound row has an invalid original timestamp');
    const existing = options.index.recordedSend(key);
    if (existing?.accepted) {
      if (host) options.index.complete(key);
      return existing.messageId;
    }
    const currentLink = await options.link();
    if (currentLink?.state === 'needs-relink') {
      options.index.complete(key);
      const isPrincipalDirectMessage =
        currentLink.principal?.lid !== undefined && platformId === `${currentLink.principal.lid}@lid`;
      throw new OutboundRefusedError(
        'gws-ea-whatsapp:needs-relink',
        whatsAppNeedsRelinkOutboundReason(
          currentLink,
          isPrincipalDirectMessage,
          await principalTimezoneForWhatsApp(outageAt(currentLink)),
        ),
      );
    }
    const pending = options.index.prepare(key, platformId, messageId, originalTime);
    if (pending.accepted) {
      if (host) options.index.complete(key);
      return pending.messageId;
    }
    if (options.now() - pending.createdAt > HELD_SEND_LIMIT_MS) {
      options.index.complete(key);
      throw new OutboundRefusedError(
        'gws-ea-whatsapp:stale',
        'WhatsApp was unavailable for more than four hours. Please check whether the message is still wanted.',
      );
    }
    const canonicalLid = /^(\d+)@lid$/u.exec(platformId)?.[1];
    if (canonicalLid) admittedRequest ??= options.contacts.claimDM(canonicalLid, key, pending.createdAt);
    const socket = options.socket();
    if (!socket || !options.connected()) throw new ChannelNotConnectedError();
    const isHostRequest =
      (content.type === 'ask_question' && content.fromAgent !== true) ||
      (content.operation === 'edit' && typeof content.questionId === 'string');
    let rawText: string;
    if (content.type === 'card') {
      let renderedCard: string | null;
      try {
        renderedCard = renderCardContent(content);
      } catch (error) {
        if (error instanceof OutboundRefusedError) options.index.complete(key);
        throw error;
      }
      if (renderedCard === null && !message.files?.length) {
        log.warn('send_card payload empty, skipping delivery');
        options.index.complete(key);
        return '';
      }
      rawText = renderedCard ?? '';
    } else {
      rawText = words(content);
    }
    const text = isHostRequest ? visibleText(rawText) : rawText;
    const formatted = formatWhatsApp(text, { mentions: !isHostRequest });
    const parts: AnyMessageContent[] = [];
    if (content.operation === 'reaction') {
      if (typeof content.messageId !== 'string' || typeof content.emoji !== 'string')
        throw new Error('WhatsApp reaction has no message id or emoji');
      const target = options.index.message(platformId, content.messageId);
      const participant = target?.participant;
      if (platformId.endsWith('@g.us') && target?.fromMe !== true && participant === undefined)
        throw new Error('WhatsApp cannot react to a group message whose sender it does not have');
      parts.push({
        react: {
          text: content.emoji,
          key: {
            remoteJid: platformId,
            id: content.messageId,
            fromMe: target?.fromMe ?? false,
            ...(participant === undefined ? {} : { participant }),
          },
        },
      });
    } else if (content.operation === 'edit') {
      const target =
        typeof content.questionId === 'string'
          ? typeof content.messageId === 'string' &&
            options.index.request(content.messageId)?.questionId === content.questionId &&
            options.index.request(content.messageId)?.platformId === platformId
            ? content.messageId
            : options.index.requestMessage(content.questionId, platformId)
          : typeof content.messageId === 'string'
            ? content.messageId
            : undefined;
      if (!target || !options.index.message(platformId, target)?.fromMe)
        throw new Error('WhatsApp cannot edit a message it did not send in this chat');
      if (typeof content.questionId !== 'string' && options.index.request(target))
        throw new Error('An open WhatsApp request may only be edited by its outcome handler');
      parts.push({
        text: formatted.text,
        mentions: formatted.mentions,
        edit: { remoteJid: platformId, id: target, fromMe: true },
      });
    } else {
      for (const [i, file] of (message.files ?? []).entries()) {
        const mime = file.mimeType ?? 'application/octet-stream';
        const caption = i === 0 ? formatted.text : undefined;
        if (mime.startsWith('image/'))
          parts.push({ image: file.data, mimetype: mime, caption, mentions: formatted.mentions });
        else if (mime.startsWith('video/'))
          parts.push({ video: file.data, mimetype: mime, caption, mentions: formatted.mentions });
        else if (mime.startsWith('audio/')) parts.push({ audio: file.data, mimetype: mime });
        else
          parts.push({
            document: file.data,
            fileName: file.filename,
            mimetype: mime,
            caption,
            mentions: formatted.mentions,
          });
      }
      if (!parts.length || (message.files?.[0]?.mimeType?.startsWith('audio/') && formatted.text))
        parts.push({ text: formatted.text, mentions: formatted.mentions });
    }
    if (!parts.length || (!formatted.text && !message.files?.length && content.operation !== 'reaction'))
      throw new Error('WhatsApp outbound message has no content');
    let firstId = pending.messageId;
    for (const [i, part] of parts.entries()) {
      const id = whatsappMessageId(key, i);
      if (i === 0) firstId = id;
      if (options.index.message(platformId, id)?.fromMe) continue;
      const person = !platformId.endsWith('@g.us') ? await options.resolvePerson(platformId) : undefined;
      if (!platformId.endsWith('@g.us') && !person)
        throw new Error('WhatsApp first contact requires a resolved recipient');
      if (person) {
        const directSend = await options.directSendAllowed(person);
        if (directSend === 'principal-number-changed') {
          options.index.complete(key);
          throw new OutboundRefusedError(
            'gws-ea-whatsapp:principal-number-changed',
            'The principal’s WhatsApp phone number changed, so WhatsApp cannot be used for them. Reply in Google Chat instead; changing the bound WhatsApp number requires their operator to unlink WhatsApp first and complete a fresh binding.',
          );
        }
        if (directSend !== 'allowed')
          throw new OutboundRefusedError(
            'gws-ea-whatsapp:principal-unbound',
            'The principal must send the binding code from their own WhatsApp before the assistant can write to them.',
          );
        admittedRequest ??= options.contacts.claimDM(person.lid, key, pending.createdAt);
        await options.contacts.reserve([person.lid], key, admittedRequest);
        options.contacts.handoff(id, person.lid, key, admittedRequest);
      }
      try {
        const sent = await socket.sendMessage(platformId, part, { messageId: id });
        if (sent?.key.id !== id)
          throw new Error('WhatsApp returned a different message id from the caller-provided id');
        const sentRecord = {
          chat: platformId,
          id,
          sender: options.sender(),
          fromMe: true,
          forwarded: false,
          text: formatted.text,
          at: options.now(),
        };
        if ('edit' in part && part.edit?.id) {
          options.index.recordEdit(key, sentRecord, part.edit.id, typeof content.questionId === 'string', sent.message);
        } else {
          options.index.sent(sentRecord, sent.message);
        }
      } catch (error) {
        const status = whatsappStatusCode(error);
        if (status === 463 && person) {
          await options.contacts.refused(person.lid, key, admittedRequest?.principalMessageId ?? null);
          options.index.complete(key);
          throw new OutboundRefusedError(
            'gws-ea-whatsapp:contact-refused',
            'WhatsApp refused first contact (463). Use email or tell the principal.',
          );
        }
        if (status === 400 || status === 403 || status === 404) {
          options.index.complete(key);
          throw new OutboundRefusedError('gws-ea-whatsapp:refused', `WhatsApp refused the message (${status}).`);
        }
        throw error;
      }
    }
    if (content.type === 'ask_question' && typeof content.questionId === 'string') {
      const postedAt = new Date(pending.createdAt).toISOString();
      options.index.rememberRequest(firstId, platformId, content.questionId, postedAt);
      const recorded = `whatsapp-request-indexed:${firstId}`;
      if (!(await options.state.get(recorded))) {
        await indexPostedRequest(options.state, 'whatsapp', platformId, firstId, postedAt);
        await options.state.set(recorded, true);
      }
    }
    if (content.operation !== 'edit') options.index.accepted(key);
    if (host) options.index.complete(key);
    return firstId;
  }
  return {
    deliver(
      platformId: string,
      message: OutboundMessage,
      rowId?: string,
      request?: WhatsAppOutreachRequest,
    ): Promise<string> {
      // A terminal edit consumes its request index. A lost host reply must
      // find that edit's receipt even after restart, before looking up the
      // now-closed request. Unrelated host messages remain independent.
      let key = rowId;
      if (key === undefined) {
        const content = message.content;
        if (
          !isRecord(content) ||
          content.operation !== 'edit' ||
          typeof content.questionId !== 'string' ||
          typeof content.messageId !== 'string'
        )
          return deliver(platformId, message, `host-${randomUUID()}`, true, request);
        const identity = JSON.stringify([platformId, content.questionId, content.messageId]);
        key = `host-outcome-${createHash('sha256').update(identity).digest('hex')}`;
      }
      const running = inflight.get(key);
      if (running) return running;
      const run = deliver(platformId, message, key, rowId === undefined, request);
      inflight.set(key, run);
      void run
        .finally(() => {
          inflight.delete(key);
        })
        .catch(() => undefined);
      return run;
    },
    complete: (rowId: string) => options.index.complete(rowId),
  };
}
