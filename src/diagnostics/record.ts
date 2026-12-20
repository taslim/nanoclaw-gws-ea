import dns from 'node:dns';
import os from 'node:os';

import { OPERATIONAL_CODES } from '../modules/gws-ea-browser/operational-codes.js';
import type { DiagnosticsCatalog } from './catalog.js';

/** Stands for a value that was there but is not on the allow-list. */
export const UNLISTED = 'unlisted';

/** A job agent's own name can describe its job, so it is only ever `job`. */
export const AGENT_ROLES = ['main', 'external-email', 'external-chat', 'browser', 'job', 'other'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** What the host was doing when it decided something no tool call shows. */
export const OUTCOME_AREAS = ['inbox', 'email-handoff'] as const;
export type OutcomeArea = (typeof OUTCOME_AREAS)[number];

const LOG_LEVELS = ['warn', 'error', 'fatal'] as const;
export type RecordedLevel = (typeof LOG_LEVELS)[number];

interface RecordBase {
  /** ISO, UTC. */
  readonly time: string;
  /** The release's name, the first eight hex digits of its commit. */
  readonly release?: string;
  readonly session?: string;
}

export interface LogRecord extends RecordBase {
  readonly kind: 'log';
  readonly level: RecordedLevel;
  readonly text: string;
  /** `src/file.ts:line`. */
  readonly at?: string;
  readonly errorClass?: string;
  readonly code?: string;
}

export interface AnswerRecord extends RecordBase {
  readonly kind: 'answer';
  readonly role: AgentRole;
  readonly action: string;
  readonly ok: boolean;
  /** Why it was refused, failed or stopped. */
  readonly code?: string;
  /** How it ended, when the tool names its endings. */
  readonly status?: string;
  readonly durationMs?: number;
}

export interface OutcomeRecord extends RecordBase {
  readonly kind: 'outcome';
  readonly area: OutcomeArea;
  readonly code: string;
}

export type DiagnosticRecord = LogRecord | AnswerRecord | OutcomeRecord;

/** One ordinary word can be both a code and something a person wrote, so these are named instead of collected. */
const SINGLE_WORD_CODES: ReadonlySet<string> = new Set([
  ...[...OPERATIONAL_CODES].filter((code) => !/[_-]/u.test(code)),
  'forbidden',
]);

const SYSTEM_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(os.constants.errno),
  ...Object.values(dns).flatMap((value: unknown) =>
    typeof value === 'string' && /^E[A-Z]+$/u.test(value) ? [value] : [],
  ),
  'EAI_AGAIN',
  'EAI_FAIL',
]);
const RUNTIME_CODE = /^(?:ERR|SQLITE|UND_ERR)_[A-Z0-9_]{1,60}$/u;

const BUILT_IN_ERRORS: ReadonlySet<string> = new Set([
  'Error',
  'AggregateError',
  'AssertionError',
  'DOMException',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'SystemError',
  'TypeError',
  'URIError',
]);

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const RELEASE = /^[0-9a-f]{8}$/u;
/** The shape `generateId` in `src/session-manager.ts` gives. */
export const SESSION_REFERENCE = /^sess-\d{10,16}-[a-z0-9]{1,12}$/u;
const LOCATION = /^(?:src|dist)\/[A-Za-z0-9_./-]{1,200}\.[jt]s:\d{1,6}$/u;
const ACTION = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+){0,12}$/u;

function oneOf<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value);
}

function matching(pattern: RegExp, value: unknown): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** Undefined when there is nothing to say; `UNLISTED` when there is, but it may not be shown. */
export function allowedCode(value: unknown, catalog: DiagnosticsCatalog): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const code = typeof value === 'number' ? String(value) : value;
  if (typeof code !== 'string') return UNLISTED;
  if (/^[1-5]\d\d$/u.test(code)) return code;
  if (SYSTEM_CODES.has(code) || RUNTIME_CODE.test(code)) return code;
  return SINGLE_WORD_CODES.has(code) || catalog.codes.has(code) ? code : UNLISTED;
}

function allowedText(value: unknown, catalog: DiagnosticsCatalog): string {
  return typeof value === 'string' && catalog.texts.has(value) ? value : UNLISTED;
}

function allowedErrorClass(value: unknown, catalog: DiagnosticsCatalog): string | undefined {
  if (typeof value !== 'string') return undefined;
  return BUILT_IN_ERRORS.has(value) || catalog.errorClasses.has(value) ? value : undefined;
}

/**
 * The one filter, run when a record is written and again when it is read. It copies named fields and never spreads
 * its input, so a field nobody listed cannot pass. Undefined when the value is not a record at all.
 */
export function toRecord(value: unknown, catalog: DiagnosticsCatalog): DiagnosticRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const input = value as Readonly<Record<string, unknown>>;
  const time = matching(TIME, input.time);
  if (time === undefined) return undefined;
  const release = matching(RELEASE, input.release);
  const session = matching(SESSION_REFERENCE, input.session);
  const code = allowedCode(input.code, catalog);
  const base = { time, ...(release && { release }), ...(session && { session }) };
  switch (input.kind) {
    case 'log': {
      const level = oneOf(LOG_LEVELS, input.level);
      if (level === undefined) return undefined;
      const at = matching(LOCATION, input.at);
      const errorClass = allowedErrorClass(input.errorClass, catalog);
      return {
        ...base,
        kind: 'log',
        level,
        text: allowedText(input.text, catalog),
        ...(at && { at }),
        ...(errorClass && { errorClass }),
        ...(code && { code }),
      };
    }
    case 'answer': {
      const { durationMs, ok } = input;
      if (typeof ok !== 'boolean') return undefined;
      // Many answers hold a row whose own status says nothing about the call, so an unlisted one is no signal.
      const status = allowedCode(input.status, catalog);
      return {
        ...base,
        kind: 'answer',
        role: oneOf(AGENT_ROLES, input.role) ?? 'other',
        action: matching(ACTION, input.action) ?? UNLISTED,
        ok,
        ...(code && { code }),
        ...(status && status !== UNLISTED && { status }),
        ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0 && { durationMs }),
      };
    }
    case 'outcome': {
      const area = oneOf(OUTCOME_AREAS, input.area);
      return area && code ? { ...base, kind: 'outcome', area, code } : undefined;
    }
    default:
      return undefined;
  }
}

/** One line of a diagnostics file. */
export function parseRecord(line: string, catalog: DiagnosticsCatalog): DiagnosticRecord | undefined {
  try {
    return toRecord(JSON.parse(line), catalog);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
