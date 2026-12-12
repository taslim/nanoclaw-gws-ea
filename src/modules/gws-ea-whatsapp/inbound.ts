import { chatAcceptsInbound } from '../gws-ea-chats/db.js';
import { normalizeMessageContent, type WAMessage } from '@whiskeysockets/baileys';

import type { ChannelSetup, InboundMessage } from '../../channels/adapter.js';
import { requestExcerpt } from '../../channels/ask-question.js';
import type { Answers } from '../../channels/answers.js';
import { log } from '../../log.js';
import type { WhatsAppSocket } from './adapter.js';
import { normalizedJid, resolvePerson } from './identity.js';
import type { WhatsAppIndex } from './index-store.js';
import { inboundMedia, isForwarded, messageContext, type WhatsAppAttachment } from './media.js';
import { observeWhatsAppMessage } from './observers.js';
import type { WhatsAppPerson } from './paths.js';

export interface WhatsAppContent {
  readonly text: string;
  readonly sender: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly chatJid: string;
  readonly isGroup: boolean;
  readonly fromMe: boolean;
  readonly forwarded: boolean;
  /** Member keys, with `you` for the assistant. */
  readonly mentions?: readonly string[];
  readonly attachments?: readonly WhatsAppAttachment[];
  readonly replyTo?: {
    readonly id: string;
    readonly text?: string;
    readonly sender?: string;
    readonly senderId?: string;
    readonly self?: true;
  };
  readonly reaction?: {
    readonly emoji: string;
    readonly target: {
      readonly self: boolean;
      readonly sender: string;
      readonly senderId?: string;
      readonly excerpt: string;
    };
  };
}

export interface WhatsAppInboundOptions {
  readonly socket: () => WhatsAppSocket;
  readonly index: WhatsAppIndex;
  readonly setup: ChannelSetup;
  readonly answers: Answers;
  readonly download: (raw: WAMessage) => Promise<Buffer>;
  readonly now: () => number;
  readonly onDirectMessage: (person: WhatsAppPerson, at: number) => void;
}

/** One serial durable inbox: a duplicate concurrent event cannot pass a still-running route. */
export function createWhatsAppInbound(options: WhatsAppInboundOptions) {
  let tail = Promise.resolve();
  async function route(raw: WAMessage): Promise<void> {
    const rawChat = raw.key.remoteJid;
    const id = raw.key.id;
    if (!id || !rawChat || rawChat === 'status@broadcast' || rawChat.endsWith('@broadcast') || raw.key.fromMe) return;
    const message = normalizeMessageContent(raw.message);
    if (!message) {
      options.index.finishIntake(rawChat, id);
      return;
    }
    const isGroup = rawChat.endsWith('@g.us');
    const socket = options.socket();
    const rawSender = raw.key.participant || rawChat;
    const alternate = isGroup ? raw.key.participantAlt : raw.key.remoteJidAlt;
    let person;
    try {
      person = await resolvePerson(socket, options.index, rawSender, alternate);
    } catch (error) {
      if (!isGroup) throw error;
      log.warn('WhatsApp sender could not be resolved', { sender: rawSender, err: error });
    }
    if (!person) {
      log.warn('WhatsApp sender has no resolved LID', { sender: rawSender, isGroup });
      if (!isGroup) {
        options.index.finishIntake(rawChat, id);
        return;
      }
    }
    const platformId = isGroup ? rawChat : `${person?.lid}@lid`;
    if (options.index.message(platformId, id)?.routed) {
      options.index.finishIntake(rawChat, id);
      return;
    }
    const sender = person ? `whatsapp:${person.lid}` : `whatsapp:${normalizedJid(rawSender)}`;
    const context = messageContext(message);
    const forwarded = isForwarded(context);
    let text =
      message.conversation ??
      message.extendedTextMessage?.text ??
      message.imageMessage?.caption ??
      message.videoMessage?.caption ??
      message.documentMessage?.caption ??
      '';
    const at = Number(raw.messageTimestamp ?? 0) * 1000 || options.now();
    const senderName = raw.pushName || options.index.name(normalizedJid(rawSender)) || person?.lid || rawSender;
    if (raw.pushName) {
      options.index.rememberName(normalizedJid(rawSender), raw.pushName);
      if (person) options.index.rememberName(`${person.lid}@lid`, raw.pushName);
    }
    // Save before media/host routing: WhatsApp has already acknowledged this message.
    options.index.receive(
      {
        chat: platformId,
        id,
        sender,
        ...(isGroup && raw.key.participant ? { participant: raw.key.participant } : {}),
        fromMe: false,
        forwarded,
        text,
        at,
        routed: false,
      },
      raw,
    );
    if (!isGroup && person) options.onDirectMessage(person, at);
    const self = [socket.user?.id, socket.user?.lid]
      .filter((jid): jid is string => typeof jid === 'string')
      .map(normalizedJid);
    // Names make the text readable; the keys say for certain who each mention is.
    const mentions = new Set<string>();
    for (const mention of context?.mentionedJid ?? []) {
      const jid = normalizedJid(mention);
      const own = self.includes(jid);
      let mentioned;
      if (!own) {
        try {
          mentioned = await resolvePerson(socket, options.index, jid);
          /* eslint-disable-next-line no-catch-all/no-catch-all -- a mention's key is never worth the message: it routes with that mention unkeyed */
        } catch (error) {
          log.warn('WhatsApp mention could not be resolved', { mention: jid, err: error });
        }
      }
      if (own) mentions.add('you');
      else if (mentioned) mentions.add(`whatsapp:${mentioned.lid}`);
      const name = own ? socket.user?.name : options.index.name(jid);
      if (name) text = text.replaceAll(`@${jid.split('@')[0]}`, `@${name}`);
    }
    const quotedId = context?.stanzaId || undefined;
    const quoted = quotedId ? options.index.message(platformId, quotedId) : undefined;
    const reaction = message.reactionMessage;
    const target = reaction?.key?.id ? options.index.message(platformId, reaction.key.id) : undefined;
    /** The index keeps a message's author as its member key; the agent reads their name beside it. */
    const author = (stored: { readonly sender: string; readonly fromMe: boolean }) => {
      if (stored.fromMe) return { sender: socket.user?.name || 'you', self: true as const };
      const jid = stored.sender.replace(/^whatsapp:/u, '');
      return {
        sender: options.index.name(jid.includes('@') ? jid : `${jid}@lid`) || stored.sender,
        senderId: stored.sender,
      };
    };
    const attachments = await inboundMedia(
      raw,
      message,
      await chatAcceptsInbound('whatsapp', platformId),
      options.download,
    );
    const content: WhatsAppContent = {
      text: reaction ? '' : text,
      sender: senderName,
      senderId: sender,
      senderName,
      chatJid: platformId,
      isGroup,
      fromMe: false,
      forwarded,
      ...(mentions.size ? { mentions: [...mentions] } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(quotedId
        ? {
            replyTo: {
              id: quotedId,
              ...(quoted ? { text: quoted.fromMe ? requestExcerpt(quoted.text) : quoted.text, ...author(quoted) } : {}),
            },
          }
        : {}),
      ...(reaction?.key?.id
        ? {
            reaction: {
              emoji: reaction.text ?? '',
              target: {
                ...(target ? author(target) : { sender: 'unknown' }),
                self: target?.fromMe === true,
                excerpt: (target?.fromMe ? requestExcerpt(target.text) : (target?.text ?? '')).slice(0, 280),
              },
            },
          }
        : {}),
    };
    const mentioned = (context?.mentionedJid ?? []).some((jid) => self.includes(normalizedJid(jid)));
    const inbound: InboundMessage = {
      id,
      kind: 'chat',
      content,
      timestamp: new Date(at).toISOString(),
      isGroup,
      deduplicate: true,
      isMention: person !== undefined && (!isGroup || mentioned || quoted?.fromMe === true || target?.fromMe === true),
      ...(person ? { authenticatedSender: { userId: sender, displayName: senderName, kind: 'human' } } : {}),
      ...(reaction ? { reaction: true, quiet: target?.fromMe !== true } : {}),
    };
    const received = { raw, platformId, isGroup, person, content, inbound };
    const observation = await observeWhatsAppMessage(received);
    if (observation === 'hold' && person) {
      options.index.hold(rawChat, id, person.lid);
      return;
    }
    if (observation === 'consume') {
      options.index.routed(platformId, id, rawChat);
      return;
    }
    const answered =
      person &&
      !forwarded &&
      (reaction?.key?.id
        ? await options.answers.takeReaction({
            id,
            platformId,
            userId: sender,
            isMe: false,
            emoji: reaction.text ?? '',
            messageId: reaction.key.id,
          })
        : await options.answers.takeMessage({
            id,
            platformId,
            userId: sender,
            isMe: false,
            isDM: !isGroup,
            at: new Date(at),
            text,
            ...(quotedId ? { quote: { messageId: quotedId } } : {}),
          }));
    if (!answered && (text || attachments.length || reaction)) {
      options.setup.onMetadata(platformId, undefined, isGroup);
      await options.setup.onInbound(platformId, null, inbound);
    }
    options.index.routed(platformId, id, rawChat);
  }
  const enqueue = (messages: readonly WAMessage[]): Promise<void> => {
    for (const message of messages) options.index.intake(message);
    options.index.prune(options.now());
    const run = tail.then(async () => {
      for (const message of messages) {
        /* eslint-disable no-catch-all/no-catch-all -- leave every failed route durably queued for replay */
        try {
          await route(message);
        } catch (error) {
          log.error('WhatsApp message remains unrouted for replay', { messageId: message.key.id, err: error });
        }
        /* eslint-enable no-catch-all/no-catch-all */
      }
    });
    tail = run;
    return run;
  };
  return { receive: enqueue, replay: () => enqueue(options.index.unrouted()), settled: () => tail };
}
