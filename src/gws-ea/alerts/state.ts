/** What the last pass knew. It belongs to one space: alerts sent anywhere else start from the present. */
import path from 'node:path';

import type { RecordPosition } from '../../diagnostics/reader.js';
import { isErrno } from '../../community-portal/errors.js';
import { preparePrivateDirectory, type ControlPlanePaths } from '../paths.js';
import { readOwnerOnlyFile, writePrivateTextFile } from '../secrets.js';
import { canonicalTimestamp, INSTANCE_ID_PATTERN, isRecord } from '../validation.js';
import {
  HEALTH_CONDITIONS,
  type HealthCondition,
  type Problem,
  type ProblemSubject,
  type Sightings,
  type SteadyRun,
} from './problems.js';

export interface WatchedAssistant {
  /** Where the next pass reads on. */
  readonly position: RecordPosition;
  readonly steady: SteadyRun | null;
}

export type Posting =
  | { readonly state: 'accepted' }
  /** Nothing since has reached the space; the same news is tried again every pass. */
  | { readonly state: 'failing'; readonly code: string; readonly since: string };

export interface AlertsState {
  readonly space: string;
  /** Passes completed. */
  readonly pass: number;
  readonly completed_at: string | null;
  readonly posting: Posting;
  readonly problems: readonly Problem[];
  readonly assistants: Readonly<Record<string, WatchedAssistant>>;
}

const SCHEMA_VERSION = 1;

export function initialState(space: string): AlertsState {
  return { space, pass: 0, completed_at: null, posting: { state: 'accepted' }, problems: [], assistants: {} };
}

export function alertsFile(paths: ControlPlanePaths, name: string): string {
  return path.join(paths.configRoot, 'alerts', name);
}

const isTime = (value: unknown): value is string => canonicalTimestamp(value) !== undefined;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isSubject(value: unknown): value is ProblemSubject {
  if (!isRecord(value)) return false;
  switch (value.signal) {
    case 'health':
      return HEALTH_CONDITIONS.includes(value.condition as HealthCondition);
    case 'failing':
      return typeof value.text === 'string';
    case 'error':
    case 'warning':
      return typeof value.text === 'string' && isTextOrNull(value.at);
    case 'claim':
      return typeof value.code === 'string';
    case 'refusal':
      return typeof value.code === 'string' && isTextOrNull(value.action);
    default:
      return false;
  }
}

function isSightings(value: unknown): value is Sightings {
  return (
    isRecord(value) &&
    isCount(value.count) &&
    isTime(value.last_at) &&
    isTextOrNull(value.last_release) &&
    isTextOrNull(value.session) &&
    isTextOrNull(value.code) &&
    Array.isArray(value.minutes) &&
    value.minutes.every((entry: unknown) => Array.isArray(entry) && entry.length === 2 && entry.every(isCount))
  );
}

function isProblem(value: unknown): value is Problem {
  if (!isRecord(value) || typeof value.instance_id !== 'string' || !isSubject(value.subject)) return false;
  const observed = value.subject.signal === 'health' || value.subject.signal === 'failing';
  if (!observed && !isSightings(value.seen)) return false;
  switch (value.state) {
    case 'watching':
      return (
        !observed &&
        Array.isArray(value.times) &&
        value.times.every(isTime) &&
        Array.isArray(value.passes) &&
        value.passes.every(isCount)
      );
    case 'open':
      return (
        isTime(value.opened_at) &&
        (observed ? isCount(value.good_passes) : isTime(value.announced_at) && isCount(value.announced_rate)) &&
        (value.subject.signal !== 'failing' || isTextOrNull(value.session))
      );
    default:
      return false;
  }
}

function isPosting(value: unknown): value is Posting {
  if (!isRecord(value)) return false;
  return (
    value.state === 'accepted' || (value.state === 'failing' && typeof value.code === 'string' && isTime(value.since))
  );
}

function isWatched(value: unknown): value is WatchedAssistant {
  if (!isRecord(value) || !isRecord(value.position)) return false;
  const { position, steady } = value;
  return (
    typeof position.day === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/u.test(position.day) &&
    isCount(position.offset) &&
    position.offset >= 0 &&
    (steady === null || (isRecord(steady) && typeof steady.release === 'string' && isTime(steady.since)))
  );
}

/** A problem this release cannot read is dropped alone: the rest still has to be closed, and read on from. */
function storedState(value: unknown): AlertsState | undefined {
  if (!isRecord(value) || !Array.isArray(value.problems)) return undefined;
  const state = { ...value, problems: value.problems.filter(isProblem) };
  return isState(state) ? state : undefined;
}

function isState(value: Record<string, unknown>): value is Record<string, unknown> & AlertsState {
  const { assistants, problems } = value;
  return (
    value.schema_version === SCHEMA_VERSION &&
    typeof value.space === 'string' &&
    isCount(value.pass) &&
    (value.completed_at === null || isTime(value.completed_at)) &&
    isPosting(value.posting) &&
    Array.isArray(problems) &&
    problems.every(isProblem) &&
    isRecord(assistants) &&
    Object.entries(assistants).every(([id, entry]) => INSTANCE_ID_PATTERN.test(id) && isWatched(entry))
  );
}

/** The state of `space`; a state that is missing, another space's or unreadable starts afresh. */
export async function readAlertsState(paths: ControlPlanePaths, space: string): Promise<AlertsState> {
  let stored: unknown;
  try {
    stored = JSON.parse(await readOwnerOnlyFile(alertsFile(paths, 'state.json')));
  } catch (error) {
    if (isErrno(error, 'ENOENT') || error instanceof SyntaxError) return initialState(space);
    throw error;
  }
  const state = storedState(stored);
  return state?.space === space ? state : initialState(space);
}

export async function writeAlertsState(paths: ControlPlanePaths, state: AlertsState): Promise<void> {
  const file = alertsFile(paths, 'state.json');
  await preparePrivateDirectory(path.dirname(file));
  await writePrivateTextFile(file, `${JSON.stringify({ ...state, schema_version: SCHEMA_VERSION })}\n`);
}
