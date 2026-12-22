/**
 * The host's content-free record: one file a day, one JSON line an entry, readable while the host is down. An
 * operator sees this instead of the logs and transcripts, which hold what people wrote.
 */
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { LogSink } from '../log.js';
import type { DiagnosticsCatalog } from './catalog.js';
import { allowedCode, toRecord, UNLISTED, type AgentRole, type OutcomeArea } from './record.js';

const KEPT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u;

/** Below an assistant's `logs/`. */
export const DIAGNOSTICS_DIRECTORY = 'diagnostics';

export function dayFile(day: string): string {
  return `${day}.jsonl`;
}

/** The days a diagnostics directory holds, oldest first. */
export function recordedDays(names: readonly string[]): string[] {
  return names
    .map((name) => DAY_FILE.exec(name)?.[1])
    .filter((day): day is string => day !== undefined)
    .sort();
}

export interface DiagnosticsWriterOptions {
  /** The running release. Its name is recorded when it is one gws-ea deployed. */
  readonly root: string;
  readonly directory: string;
  readonly catalog: DiagnosticsCatalog;
  readonly now?: () => Date;
}

export interface AnswerEntry {
  readonly role: AgentRole;
  readonly session: string;
  readonly action: string;
  readonly ok: boolean;
  readonly code?: unknown;
  readonly status?: unknown;
  readonly durationMs?: number;
}

export interface OutcomeEntry {
  readonly area: OutcomeArea;
  readonly code: string;
  readonly session?: string;
}

export interface DiagnosticsWriter {
  readonly log: LogSink;
  answer(entry: AnswerEntry): void;
  outcome(entry: OutcomeEntry): void;
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** The first code that may be shown, the error's own before one its caller added. */
function codeOf(data: Readonly<Record<string, unknown>>, err: unknown, catalog: DiagnosticsCatalog): unknown {
  const codes = [
    field(err, 'code'),
    field(field(err, 'cause'), 'code'),
    field(err, 'status'),
    data.code,
    data.reason,
    data.status,
  ].filter((value) => typeof value === 'string' || typeof value === 'number');
  return codes.find((code) => allowedCode(code, catalog) !== UNLISTED) ?? codes[0];
}

/** Compiled positions are translated back to source, so a line number means something to whoever reads it. */
function sourceLocator(root: string): (stack: string | undefined) => string | undefined {
  const maps = new Map<string, SourceMap | undefined>();
  const mapFor = (file: string): SourceMap | undefined => {
    if (!maps.has(file)) {
      const mapFile = `${file}.map`;
      maps.set(file, fs.existsSync(mapFile) ? new SourceMap(JSON.parse(fs.readFileSync(mapFile, 'utf8'))) : undefined);
    }
    return maps.get(file);
  };
  return (stack) => {
    for (const line of stack?.split('\n') ?? []) {
      const frame = /^\s+at (?:.* \()?(file:\/\/\/[^\s()]+|\/[^()]+):(\d+):(\d+)\)?$/u.exec(line);
      if (!frame) continue;
      const file = frame[1]!.startsWith('file:') ? fileURLToPath(frame[1]!) : frame[1]!;
      const relative = path.relative(root, file);
      if (!/^(?:src|dist)\//u.test(relative)) continue;
      if (/^(?:src|dist)\/(?:log|retried-work|diagnostics\/writer)\.[jt]s$/u.test(relative)) continue;
      // An error's message sits in its stack and can imitate a frame.
      if (!fs.existsSync(file)) continue;
      const entry = mapFor(file)?.findEntry(Number(frame[2]) - 1, Number(frame[3]) - 1);
      if (entry && 'originalSource' in entry) {
        const source = path.relative(root, path.resolve(path.dirname(file), entry.originalSource));
        return `${source}:${entry.originalLine + 1}`;
      }
      return `${relative}:${frame[2]}`;
    }
    return undefined;
  };
}

export function createDiagnosticsWriter(options: DiagnosticsWriterOptions): DiagnosticsWriter {
  const { directory, catalog } = options;
  const now = options.now ?? (() => new Date());
  const release = path.basename(options.root);
  const locate = sourceLocator(options.root);
  let openDay: string | undefined;

  const openDirectory = (at: Date, day: string): void => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const oldest = new Date(at.getTime() - KEPT_DAYS * DAY_MS).toISOString().slice(0, 10);
    for (const kept of recordedDays(fs.readdirSync(directory))) {
      if (kept < oldest) fs.rmSync(path.join(directory, dayFile(kept)), { force: true });
    }
    openDay = day;
  };

  const write = (entry: () => Record<string, unknown>): void => {
    /* eslint-disable no-catch-all/no-catch-all -- called from the host's logging, which must never throw */
    try {
      const at = now();
      const time = at.toISOString();
      const record = toRecord({ ...entry(), time, release }, catalog);
      if (!record) return;
      const day = time.slice(0, 10);
      if (openDay !== day) openDirectory(at, day);
      fs.appendFileSync(path.join(directory, dayFile(day)), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // The host log already has the line; the next entry tries the directory again.
      openDay = undefined;
    }
    /* eslint-enable no-catch-all/no-catch-all */
  };

  return {
    log: (level, text, data = {}) => {
      if (level !== 'warn' && level !== 'error' && level !== 'fatal') return;
      const caller = new Error().stack;
      write(() => {
        const err = data.err ?? data.error;
        return {
          kind: 'log',
          level,
          text,
          at: locate(caller) ?? (err instanceof Error ? locate(err.stack) : undefined),
          errorClass: err instanceof Error ? err.constructor.name : undefined,
          code: codeOf(data, err, catalog),
          session: data.sessionId,
        };
      });
    },
    answer: (entry) => write(() => ({ kind: 'answer', ...entry })),
    outcome: (entry) => write(() => ({ kind: 'outcome', ...entry })),
  };
}
