/** What an assistant's host and tools did, read from records that never hold what anyone wrote. */
import { existsSync } from 'node:fs';
import path from 'node:path';

import type { DiagnosticsCatalog } from '../diagnostics/catalog.js';
import { readRecords, releasesCatalog, type RecordPosition } from '../diagnostics/reader.js';
import type { DiagnosticRecord } from '../diagnostics/record.js';
import { readToolLog, type ToolCall } from '../diagnostics/tool-log.js';
import { DIAGNOSTICS_DIRECTORY } from '../diagnostics/writer.js';
import { formatLocalStamp } from '../timezone.js';
import { FAILED_STATUSES } from './alerts/thresholds.js';
import { entries, releaseRoots, type InstanceLayout } from './release-layout.js';
import { GwsEaError } from './types.js';

export interface CallEntry extends ToolCall {
  readonly kind: 'call';
  readonly session: string;
}

export type LogEntry = DiagnosticRecord | CallEntry;

/** Undefined when no release on disk keeps a record. */
export async function catalogOf(layout: InstanceLayout): Promise<DiagnosticsCatalog | undefined> {
  return releasesCatalog(await releaseRoots(layout));
}

/** The host's side of the session's `/workspace`. */
export async function sessionDirectory(layout: InstanceLayout, session: string): Promise<string | undefined> {
  const root = path.join(layout.state, 'data', 'v2-sessions');
  return (await entries(root))
    .map((group) => path.join(root, group, session))
    .find((directory) => existsSync(directory));
}

/** Leaves out the calls that went through. */
function isProblem(entry: LogEntry): boolean {
  switch (entry.kind) {
    case 'log':
    case 'outcome':
      return true;
    case 'answer':
      return !entry.ok || entry.code !== undefined || (entry.status !== undefined && FAILED_STATUSES.has(entry.status));
    case 'call':
      return entry.outcome !== 'ok';
  }
}

export interface LogQuery {
  readonly since: Date;
  readonly session?: string;
  readonly problemsOnly: boolean;
}

interface LogRead {
  readonly entries: readonly LogEntry[];
  /** Where the record continues. */
  readonly next: RecordPosition;
  /** The asked session's own tool log, with the lines in it that are no tool call. */
  readonly toolLog: { readonly state: 'not_asked' | 'none' } | { readonly state: 'read'; readonly unreadable: number };
}

function selected(records: readonly DiagnosticRecord[], query: LogQuery): DiagnosticRecord[] {
  return records.filter(
    (record) =>
      (query.session === undefined || record.session === query.session) && (!query.problemsOnly || isProblem(record)),
  );
}

export const recordDirectory = (layout: InstanceLayout): string => path.join(layout.logs, DIAGNOSTICS_DIRECTORY);

/** Whether any record kept names the session, however old: its directory may be gone. */
function isRecorded(layout: InstanceLayout, catalog: DiagnosticsCatalog, session: string): boolean {
  const { records } = readRecords(recordDirectory(layout), catalog, { day: '', offset: 0 });
  return records.some((record) => record.session === session);
}

export async function readLog(layout: InstanceLayout, catalog: DiagnosticsCatalog, query: LogQuery): Promise<LogRead> {
  const since = query.since.toISOString();
  const read = readRecords(recordDirectory(layout), catalog, { day: since.slice(0, 10), offset: 0 });
  const records = selected(read.records, query);
  const { session } = query;
  const directory = session === undefined ? undefined : await sessionDirectory(layout, session);
  if (session !== undefined && directory === undefined && !isRecorded(layout, catalog, session)) {
    throw new GwsEaError('unknown_session', `This assistant has no session ${session}.`);
  }
  const tools = directory === undefined ? undefined : readToolLog(directory, catalog);
  const calls = (tools?.calls ?? [])
    .map((call): CallEntry => ({ kind: 'call', session: session ?? '', ...call }))
    .filter((call) => !query.problemsOnly || isProblem(call));
  return {
    entries: [...records, ...calls]
      .filter(({ time }) => time >= since)
      .sort((left, right) => (left.time < right.time ? -1 : Number(left.time > right.time))),
    next: read.next,
    toolLog:
      tools !== undefined
        ? { state: 'read', unreadable: tools.malformed }
        : { state: session === undefined ? 'not_asked' : 'none' },
  };
}

function duration(milliseconds: number | undefined): string | undefined {
  return milliseconds === undefined ? undefined : `${(milliseconds / 1000).toFixed(1)}s`;
}

export function stampToSecond(date: Date, timezone: string): string {
  return `${formatLocalStamp(date, timezone)}:${date.toISOString().slice(17, 19)}`;
}

/** `2026-12-18 09:30:05  1a2b3c4d  error    The inbox poll could not finish  GoogleApiError 503  src/…:41  sess-…` */
export function entryLine(entry: LogEntry, timezone: string): string {
  const time = stampToSecond(new Date(entry.time), timezone);
  const line = (release: string | undefined, kind: string, ...facts: readonly (string | undefined)[]): string =>
    [
      time,
      (release ?? '').padEnd(8),
      kind.padEnd(7),
      ...facts.filter((fact) => fact !== undefined && fact !== ''),
    ].join('  ');
  switch (entry.kind) {
    case 'log': {
      const { release, level, text, errorClass, code, at, session } = entry;
      return line(release, level, text, [errorClass, code].filter(Boolean).join(' '), at, session);
    }
    case 'answer': {
      const { release, role, action, ok, code, status, durationMs, session } = entry;
      const ending = [ok ? 'ok' : 'refused', code, status].filter(Boolean).join(' ');
      return line(release, 'answer', role, action, ending, duration(durationMs), session);
    }
    case 'outcome':
      return line(entry.release, 'outcome', entry.area, entry.code, entry.session);
    case 'call':
      return line(undefined, 'call', entry.tool, entry.outcome, duration(entry.durationMs), entry.session);
  }
}

/** The last few problems since `since`, for a command that stops on one. Empty when the release keeps no record. */
export async function recentProblems(layout: InstanceLayout, since: string, limit = 20): Promise<string[]> {
  const catalog = await catalogOf(layout);
  if (catalog === undefined) return [];
  const read = await readLog(layout, catalog, { since: new Date(since), problemsOnly: true });
  const timezone = localTimezone();
  return read.entries.slice(-limit).map((entry) => entryLine(entry, timezone));
}

/** Prints what the host adds until `wait` says to stop. */
export async function followRecord(
  layout: InstanceLayout,
  from: RecordPosition,
  query: LogQuery,
  print: (record: DiagnosticRecord) => void,
  wait: () => Promise<boolean>,
): Promise<void> {
  let position = from;
  while (await wait()) {
    // Read afresh each time: an update adds the texts of its own release.
    const read = readRecords(recordDirectory(layout), (await catalogOf(layout)) ?? noCatalog(layout), position);
    position = read.next;
    for (const record of selected(read.records, query)) print(record);
  }
}

function noCatalog(layout: InstanceLayout): never {
  throw new GwsEaError('log_unavailable', `No release under ${layout.root} keeps a content-free log.`);
}

export function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
