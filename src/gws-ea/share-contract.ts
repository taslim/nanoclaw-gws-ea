/** What the sharing command and the assistant's host agree on. The table outlives releases, so both sides read it here. */
import { isRecord } from './validation.js';

export const SHARE_COMMAND = 'gws-ea-share-conversation';
export const SHARES_TABLE = 'gws_ea_conversation_shares';

const HOUR_MS = 60 * 60 * 1000;
export const MAX_SHARE_WINDOW_MS = 48 * HOUR_MS;

export interface ShareWindow {
  /** ISO, UTC. Both ends are inside the window. */
  readonly from: string;
  readonly to: string;
}

export type ShareReply =
  | { readonly state: 'asked'; readonly answer_by: string; readonly new_request: boolean }
  | { readonly state: 'granted'; readonly access_ends_at: string }
  | { readonly state: 'declined' }
  | { readonly state: 'unavailable'; readonly reason: 'no_session' | 'no_principal' | 'not_delivered' };

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** Undefined for a window no request may cover: malformed, empty, longer than the limit, or not over yet. */
export function shareWindow(from: unknown, to: unknown, now: Date): ShareWindow | undefined {
  if (!isTime(from) || !isTime(to)) return undefined;
  const span = Date.parse(to) - Date.parse(from);
  return span > 0 && span <= MAX_SHARE_WINDOW_MS && Date.parse(to) <= now.getTime() ? { from, to } : undefined;
}

export function parseShareReply(value: unknown): ShareReply | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.state) {
    case 'asked':
      return isTime(value.answer_by) && typeof value.new_request === 'boolean'
        ? { state: 'asked', answer_by: value.answer_by, new_request: value.new_request }
        : undefined;
    case 'granted':
      return isTime(value.access_ends_at) ? { state: 'granted', access_ends_at: value.access_ends_at } : undefined;
    case 'declined':
      return { state: 'declined' };
    case 'unavailable': {
      const { reason } = value;
      return reason === 'no_session' || reason === 'no_principal' || reason === 'not_delivered'
        ? { state: 'unavailable', reason }
        : undefined;
    }
    default:
      return undefined;
  }
}
