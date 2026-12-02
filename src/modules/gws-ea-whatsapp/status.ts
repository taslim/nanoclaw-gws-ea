/** Shared WhatsApp link status formatting and refusal wording across transport, link lifecycle, and chat actions. */
import { getDb } from '../../db/connection.js';
import { formatLocalTimeWithZone } from '../../timezone.js';
import { loadTimeline, zoneAt } from '../gws-ea-whereabouts/timeline.js';
import { outageAt, readWhatsAppLink, whatsappDirectory, type WhatsAppLink } from './paths.js';

export type WhatsAppChatAction = 'reach-out' | 'handoff' | 'leave';

export async function principalTimezoneForWhatsApp(at?: string): Promise<string | undefined> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_whereabouts_base')) || !(await db.hasTable('gws_ea_profile'))) return undefined;
  const timeline = await loadTimeline();
  const instant = at !== undefined ? Date.parse(at) : Date.now();
  return zoneAt(timeline, Number.isFinite(instant) ? instant : Date.now()) ?? undefined;
}

export function formatWhatsAppTimestamp(at: string, timezone?: string): string {
  return Number.isFinite(Date.parse(at)) ? formatLocalTimeWithZone(at, timezone ?? 'UTC') : at;
}

function sinceClause(link: WhatsAppLink, timezone?: string): string {
  const at = outageAt(link);
  return at ? ` since ${formatWhatsAppTimestamp(at, timezone)}` : '';
}

function loggedOutSummary(link: WhatsAppLink, timezone?: string): string {
  const account = link.number ? ` (${link.number})` : '';
  return `WhatsApp${account} was logged out${sinceClause(link, timezone)} and stays down until the principal links it again.`;
}

/** to: main */
function principalOutboundNeedsRelinkReason(summary: string): string {
  return `${summary} Reply in Google Chat instead, and offer to re-link with whatsapp_link when they are ready.`;
}

/** to: external-chat, job */
function chatOutboundNeedsRelinkReason(summary: string): string {
  return `${summary} Do not retry or schedule reminders to resend on WhatsApp; use tell_main if this work cannot wait.`;
}

export function whatsAppNeedsRelinkOutboundReason(
  link: WhatsAppLink,
  isPrincipalDirectMessage: boolean,
  timezone?: string,
): string {
  const summary = loggedOutSummary(link, timezone);
  return isPrincipalDirectMessage
    ? principalOutboundNeedsRelinkReason(summary)
    : chatOutboundNeedsRelinkReason(summary);
}

/** to: main */
export async function whatsAppUnavailableActionReason(action: WhatsAppChatAction): Promise<string> {
  const directory = whatsappDirectory();
  if (!directory) {
    return action === 'reach-out'
      ? 'WhatsApp is unavailable. Use email or tell the principal.'
      : 'WhatsApp is unavailable right now.';
  }
  const link = await readWhatsAppLink(directory);
  if (!link) {
    return action === 'reach-out'
      ? 'WhatsApp is not linked yet. Use email, or ask the principal in Google Chat if they want to link WhatsApp.'
      : 'WhatsApp is not linked.';
  }
  if (link.state === 'needs-relink') {
    const timezone = await principalTimezoneForWhatsApp(outageAt(link));
    const summary = loggedOutSummary(link, timezone);
    switch (action) {
      case 'reach-out':
        return `${summary} Use email, or tell the principal in Google Chat and offer to re-link with whatsapp_link when they reply.`;
      case 'handoff':
        return `${summary} Nothing was handed over. Tell the principal in Google Chat and offer to re-link with whatsapp_link when they reply.`;
      case 'leave':
        return `${summary} Cannot leave this WhatsApp group until it is linked again. Tell the principal in Google Chat and offer to re-link with whatsapp_link when they reply.`;
      default: {
        const unreachable: never = action;
        throw new Error(`Unknown WhatsApp action: ${String(unreachable)}`);
      }
    }
  }
  if (link.state === 'linking') {
    return action === 'reach-out'
      ? 'WhatsApp is waiting for a pairing code to connect. Wait for linking to finish, or use email.'
      : 'WhatsApp is waiting for a pairing code to connect. Wait for linking to finish and try again.';
  }
  return action === 'reach-out'
    ? 'WhatsApp is temporarily reconnecting. Try again shortly, or use email.'
    : 'WhatsApp is temporarily reconnecting. Try again shortly.';
}

/** to: main */
export function outageNoteText(link: WhatsAppLink, legacyAlreadyNotified: boolean, timezone?: string): string {
  const summary = loggedOutSummary(link, timezone);
  return legacyAlreadyNotified
    ? `${summary} The principal was already sent a disconnect notice in Google Chat when this happened, so do not send another unprompted notice. If they ask or when they are ready, offer to re-link with whatsapp_link.`
    : `${summary} Tell the principal once in Google Chat and ask them to reply when ready to re-link. Request a fresh pairing code with whatsapp_link only after they reply.`;
}

/** to: main */
export function principalNumberChangedNoteText(link: WhatsAppLink): string {
  const account = link.number ? ` (${link.number})` : '';
  return `The principal’s WhatsApp phone number changed, so their WhatsApp messages${account} are held out of the assistant’s conversation and cannot be used. Tell the principal once in Google Chat that because their WhatsApp number changed, their operator needs to unlink WhatsApp first before linking the new number with a fresh binding proof. A re-link cannot change the bound principal.`;
}

/** to: main */
export function reconnectedNoteText(link: WhatsAppLink): string {
  return link.number ? `WhatsApp is connected again as ${link.number}.` : 'WhatsApp is connected again.';
}
