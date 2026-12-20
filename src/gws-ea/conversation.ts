/**
 * One session as it happened, in words: its messages, what its agent asked the host to do, and the tools it used.
 * Transcripts are never read. One agent's transcripts share a directory, and they hold tool results and summaries of
 * other conversations, as do the host's answers and the context it copies in.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

import { mergeCatalogs } from '../diagnostics/catalog.js';
import { readToolLog } from '../diagnostics/tool-log.js';
import { parseZonedToUtc } from '../timezone.js';
import { catalogOf, entryLine, sessionDirectory, stampToSecond } from './log-entries.js';
import type { InstanceLayout } from './release-layout.js';
import { GwsEaError } from './types.js';
import { isRecord } from './validation.js';
import { openWithoutSideFiles } from './verify.js';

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
  const heading = request
    ? `asked     ${visible(String(content.action))}`
    : `${direction.padEnd(8)}  ${visible(row.kind)}`;
  return { at: date.getTime(), lines: [`${stampToSecond(date, timezone)}  ${heading}`, ...bodyLines(content)] };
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

/** The session's moments from `since` on, in order, as printable lines. */
export async function conversationLines(
  layout: InstanceLayout,
  session: string,
  since: Date,
  timezone: string,
): Promise<string[]> {
  const directory = await sessionDirectory(layout, session);
  if (directory === undefined) {
    throw new GwsEaError('unknown_session', `This assistant has no session ${session}.`);
  }
  // With no release that lists its tools, the calls still show, the host's own without their names.
  const catalog = (await catalogOf(layout)) ?? mergeCatalogs([]);
  const calls = readToolLog(directory, catalog)?.calls ?? [];
  return [
    ...mailboxRows(path.join(directory, 'inbound.db'), MESSAGES_IN).map((row) => moment('received', row, timezone)),
    ...mailboxRows(path.join(directory, 'outbound.db'), MESSAGES_OUT).map((row) => moment('sent', row, timezone)),
    ...calls.map((call): Moment => ({
      at: Date.parse(call.time),
      lines: [entryLine({ kind: 'call', session: '', ...call }, timezone)],
    })),
  ]
    .filter((entry) => entry !== undefined)
    .filter(({ at }) => at >= since.getTime())
    .sort((left, right) => left.at - right.at)
    .flatMap(({ lines }) => lines);
}
