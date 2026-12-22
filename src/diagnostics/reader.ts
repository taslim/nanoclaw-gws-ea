/** Reads the days `writer.ts` leaves, from wherever the last read ended. */
import fs from 'node:fs';
import path from 'node:path';

import { readCatalog, mergeCatalogs, type DiagnosticsCatalog } from './catalog.js';
import { parseRecord, type DiagnosticRecord } from './record.js';
import { dayFile, recordedDays } from './writer.js';

export interface RecordPosition {
  readonly day: string;
  readonly offset: number;
}

export interface RecordsRead {
  readonly records: readonly DiagnosticRecord[];
  readonly next: RecordPosition;
}

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';

function daysIn(directory: string): string[] {
  try {
    return recordedDays(fs.readdirSync(directory));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Whole lines only: the host may be writing the last one. None from a day the host deleted since it was listed. */
function linesFrom(file: string, offset: number): { readonly lines: readonly string[]; readonly end: number } {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return { lines: [], end: offset };
    throw error;
  }
  try {
    const { size } = fs.fstatSync(descriptor);
    if (size <= offset) return { lines: [], end: offset };
    const content = Buffer.alloc(size - offset);
    const read = fs.readSync(descriptor, content, 0, content.length, offset);
    const whole = content.subarray(0, content.subarray(0, read).lastIndexOf('\n') + 1);
    return { lines: whole.toString('utf8').split('\n').slice(0, -1), end: offset + whole.length };
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Where a reader that wants only what comes next begins. */
export function recordEnd(directory: string, now: Date): RecordPosition {
  const day = daysIn(directory).at(-1);
  return day === undefined
    ? { day: now.toISOString().slice(0, 10), offset: 0 }
    : { day, offset: fs.statSync(path.join(directory, dayFile(day)), { throwIfNoEntry: false })?.size ?? 0 };
}

export function readRecords(directory: string, catalog: DiagnosticsCatalog, from: RecordPosition): RecordsRead {
  let next = from;
  const records: DiagnosticRecord[] = [];
  for (const day of daysIn(directory)) {
    if (day < from.day) continue;
    const { lines, end } = linesFrom(path.join(directory, dayFile(day)), day === from.day ? from.offset : 0);
    next = { day, offset: end };
    for (const line of lines) {
      const record = parseRecord(line, catalog);
      if (record) records.push(record);
    }
  }
  return { records, next };
}

/** Undefined when none of the releases at `roots` keeps a record. */
export function releasesCatalog(roots: readonly string[]): DiagnosticsCatalog | undefined {
  const catalogs = roots.map(readCatalog).filter((catalog) => catalog !== undefined);
  return catalogs.length === 0 ? undefined : mergeCatalogs(catalogs);
}
