/**
 * One session as it happened, in words: its messages, what its agent asked the host to do, and the tools it used.
 * Transcripts are never read. One agent's transcripts share a directory, and they hold tool results and summaries from
 * outside any window, as do the host's answers and the context it copies in from other conversations.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

import { readToolLog } from '../diagnostics/tool-log.js';
import { formatLocalStamp, parseZonedToUtc } from '../timezone.js';
import { catalogOf, entryLine, sessionDirectory } from './log-entries.js';
import type { InstanceLayout } from './release-layout.js';
import { SHARES_TABLE, type ShareWindow } from './share-contract.js';
import { GwsEaError } from './types.js';
import { isRecord } from './validation.js';
import { centralDatabaseFile, openWithoutSideFiles } from './verify.js';

const MESSAGES_IN = `SELECT timestamp, kind, content FROM messages_in
  WHERE kind IN ('chat', 'chat-sdk', 'task')
    AND (channel_type IS NULL OR channel_type NOT IN ('session-echo', 'chat-seed'))
    AND id NOT LIKE 'chat-context-%'
  ORDER BY seq`;
const MESSAGES_OUT = 'SELECT timestamp, kind, content FROM messages_out ORDER BY seq';

interface MessageRow {
  readonly timestamp: string;
  readonly kind: string;
  readonly content: string;
}

interface Moment {
  readonly at: number;
  readonly lines: readonly string[];
}

export type ShareAnswer =
  | { readonly state: 'granted'; readonly windows: readonly ShareWindow[] }
  | { readonly state: 'asked' | 'declined' | 'expired' | 'ended' | 'none' };

interface StoredShare {
  readonly window_from: string;
  readonly window_to: string;
  readonly state: 'asked' | 'granted' | 'declined' | 'expired';
  readonly answer_by: string;
  readonly access_ends_at: string | null;
}

/** What the principal answered about this session, newest first. Anything that cannot be read fails the command. */
export function shareAnswer(layout: InstanceLayout, session: string, now: Date): ShareAnswer {
  const file = centralDatabaseFile(layout.state);
  if (!existsSync(file)) return { state: 'none' };
  const db = openWithoutSideFiles(file);
  let shares: StoredShare[];
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(SHARES_TABLE);
    if (table === undefined) return { state: 'none' };
    shares = db
      .prepare<[string], StoredShare>(
        `SELECT window_from, window_to, state, answer_by, access_ends_at FROM ${SHARES_TABLE}
          WHERE session_id = ? ORDER BY asked_at DESC, rowid DESC`,
      )
      .all(session);
  } finally {
    db.close();
  }
  const at = now.toISOString();
  const windows = shares
    .filter(({ state, access_ends_at: end }) => state === 'granted' && end !== null && end > at)
    .map(({ window_from: from, window_to: to }) => ({ from, to }));
  if (windows.length > 0) return { state: 'granted', windows };
  const latest = shares.at(0);
  if (latest === undefined) return { state: 'none' };
  if (latest.state === 'granted') return { state: 'ended' };
  // The host records an unanswered request as expired when it next looks, which a stopped host does not.
  return { state: latest.state === 'asked' && latest.answer_by <= at ? 'expired' : latest.state };
}

/** Other people's text must not move the cursor, erase a line or reorder what is shown. */
function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`,
    ).join(''),
  );
}

function contentOf(content: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : { text: content };
  } catch (error) {
    if (error instanceof SyntaxError) return { text: content };
    throw error;
  }
}

function bodyLines(content: Readonly<Record<string, unknown>>): string[] {
  const { text, sender, ...rest } = content;
  const words = typeof text === 'string' ? text.split(/\r?\n/u) : [];
  const said = typeof sender === 'string' ? [`${sender}:`, ...words] : words;
  const other = {
    ...rest,
    ...(text !== undefined && typeof text !== 'string' ? { text } : {}),
    ...(sender !== undefined && typeof sender !== 'string' ? { sender } : {}),
  };
  return [...said, ...(Object.keys(other).length === 0 ? [] : [JSON.stringify(other)])].map(
    (line) => `    ${visible(line)}`,
  );
}

function moment(direction: 'received' | 'sent', row: MessageRow, timezone: string): Moment | undefined {
  const date = parseZonedToUtc(row.timestamp, 'UTC');
  if (Number.isNaN(date.getTime())) return undefined;
  const content = contentOf(row.content);
  const request = row.kind === 'system' && typeof content.action === 'string';
  const time = `${formatLocalStamp(date, timezone)}:${date.toISOString().slice(17, 19)}`;
  const heading = request ? `asked     ${visible(String(content.action))}` : `${direction.padEnd(8)}  ${row.kind}`;
  return { at: date.getTime(), lines: [`${time}  ${heading}`, ...bodyLines(content)] };
}

function mailboxRows(file: string, query: string): MessageRow[] {
  if (!existsSync(file)) return [];
  const db = openWithoutSideFiles(file);
  try {
    return db.prepare<[], MessageRow>(query).all();
  } finally {
    db.close();
  }
}

/** The session's moments that fall in one of `windows`, in order, as printable lines. */
export async function conversationLines(
  layout: InstanceLayout,
  session: string,
  windows: readonly ShareWindow[],
  timezone: string,
): Promise<string[]> {
  const directory = await sessionDirectory(layout, session);
  if (directory === undefined) {
    throw new GwsEaError('unknown_session', `This assistant has no session ${session}.`);
  }
  const catalog = await catalogOf(layout);
  const calls = (catalog === undefined ? undefined : readToolLog(directory, catalog))?.calls ?? [];
  const spans = windows.map(({ from, to }) => [Date.parse(from), Date.parse(to)] as const);
  return [
    ...mailboxRows(path.join(directory, 'inbound.db'), MESSAGES_IN).map((row) => moment('received', row, timezone)),
    ...mailboxRows(path.join(directory, 'outbound.db'), MESSAGES_OUT).map((row) => moment('sent', row, timezone)),
    ...calls.map((call): Moment => ({
      at: Date.parse(call.time),
      lines: [entryLine({ kind: 'call', session: '', ...call }, timezone)],
    })),
  ]
    .filter((entry) => entry !== undefined)
    .filter(({ at }) => spans.some(([from, to]) => at >= from && at <= to))
    .sort((left, right) => left.at - right.at)
    .flatMap(({ lines }) => lines);
}
