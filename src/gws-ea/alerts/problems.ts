/**
 * When something is a problem, when it has become much worse and when it is over. Pure: what was known, what a pass
 * read and the time go in; what is known now and what to tell the operator come out.
 */
import { UNLISTED, type DiagnosticRecord } from '../../diagnostics/record.js';
import {
  CLAIM_CODES,
  FAILED_STATUSES,
  HEALTH_PASSES,
  OPENS_AT_ONCE,
  ORDINARY_CODES,
  QUIET_MS,
  REFUSALS,
  WARNING_PASSES,
  WORSE,
} from './thresholds.js';

export const HEALTH_CONDITIONS = [
  'service_stopped',
  'host_unreachable',
  'gateway_down',
  'google_signed_out',
  'chat_not_receiving',
  'whatsapp_signed_out',
  'inbox_failing',
  'calendar_updates_failing',
  'credentials_unavailable',
  'replies_failing',
] as const;
export type HealthCondition = (typeof HEALTH_CONDITIONS)[number];

/** What a problem is about. Two entries with the same facts are the same problem. */
export type ProblemSubject =
  | { readonly signal: 'health'; readonly condition: HealthCondition }
  /** `at` tells apart texts that may not be shown. */
  | { readonly signal: 'error' | 'warning'; readonly text: string; readonly at: string | null }
  | { readonly signal: 'claim'; readonly code: string }
  /** `action` is null when no tool was involved. */
  | { readonly signal: 'refusal'; readonly action: string | null; readonly code: string };

export interface Sightings {
  readonly count: number;
  readonly last_at: string;
  readonly last_release: string | null;
  /** The latest session it happened in, and the latest code beside a log text. */
  readonly session: string | null;
  readonly code: string | null;
  /** Entries per minute since the epoch, for the last hour. */
  readonly minutes: readonly (readonly [minute: number, entries: number])[];
}

interface ProblemBase {
  readonly instance_id: string;
}

type RecordedSubject = Exclude<ProblemSubject, { readonly signal: 'health' }>;
type HealthSubject = Extract<ProblemSubject, { readonly signal: 'health' }>;

export type Problem = ProblemBase &
  (
    | {
        readonly state: 'watching';
        readonly subject: RecordedSubject;
        readonly seen: Sightings;
        /** When each of the latest entries came, and the passes that saw one. */
        readonly times: readonly string[];
        readonly passes: readonly number[];
      }
    | {
        readonly state: 'open';
        readonly subject: RecordedSubject;
        readonly seen: Sightings;
        readonly opened_at: string;
        readonly announced_at: string;
        /** Entries an hour when the operator was last told. */
        readonly announced_rate: number;
      }
    | { readonly state: 'watching'; readonly subject: HealthSubject; readonly bad_passes: number }
    | {
        readonly state: 'open';
        readonly subject: HealthSubject;
        readonly opened_at: string;
        readonly good_passes: number;
      }
  );

export type OpenProblem = Extract<Problem, { readonly state: 'open' }>;
type RecordedProblem = Extract<Problem, { readonly seen: Sightings }>;
type HealthProblem = Exclude<Problem, RecordedProblem>;

export interface Announcement {
  readonly change: 'opened' | 'worse' | 'cleared';
  readonly problem: OpenProblem;
}

/** How long the assistant has been running on one release; null while it is off or between releases. */
export interface SteadyRun {
  readonly release: string;
  readonly since: string;
}

export type HealthReading =
  /** A condition that could not be checked is absent, and changes nothing. */
  | { readonly state: 'observed'; readonly conditions: ReadonlyMap<HealthCondition, 'good' | 'bad'> }
  /** Being updated, rolled back or removed. */
  | { readonly state: 'changing' }
  | { readonly state: 'off' };

export interface AssistantReading {
  /** New since the last pass, oldest first. */
  readonly records: readonly DiagnosticRecord[];
  readonly health: HealthReading;
  readonly steady: SteadyRun | null;
}

export interface PassInput {
  readonly now: Date;
  /** Counts completed passes. */
  readonly pass: number;
  readonly assistants: ReadonlyMap<string, AssistantReading>;
}

export interface PassOutcome {
  readonly problems: readonly Problem[];
  readonly announcements: readonly Announcement[];
}

const MINUTE_MS = 60_000;

function subjectOf(record: DiagnosticRecord): RecordedSubject | undefined {
  switch (record.kind) {
    case 'log':
      return {
        signal: record.level === 'warn' ? 'warning' : 'error',
        text: record.text,
        at: record.text === UNLISTED ? (record.at ?? null) : null,
      };
    case 'outcome':
      return codeSubject(null, record.code);
    case 'answer': {
      const { ok, action, code, status } = record;
      // A reason beside a success may be prose; that it is not listed says nothing went wrong.
      if (code !== undefined && !(ok && code === UNLISTED)) return codeSubject(action, code);
      return status !== undefined && FAILED_STATUSES.has(status) ? codeSubject(action, status) : undefined;
    }
  }
}

function codeSubject(action: string | null, code: string): RecordedSubject | undefined {
  if (CLAIM_CODES.has(code)) return { signal: 'claim', code };
  return ORDINARY_CODES.has(code) ? undefined : { signal: 'refusal', action, code };
}

function keyOf(instanceId: string, subject: ProblemSubject): string {
  switch (subject.signal) {
    case 'health':
      return JSON.stringify([instanceId, 'health', subject.condition]);
    case 'error':
    case 'warning':
      return JSON.stringify([instanceId, subject.signal, subject.text, subject.at]);
    case 'claim':
      return JSON.stringify([instanceId, 'claim', subject.code]);
    case 'refusal':
      return JSON.stringify([instanceId, 'refusal', subject.action, subject.code]);
  }
}

function sighted(seen: Sightings | undefined, record: DiagnosticRecord): Sightings {
  const minute = Math.floor(new Date(record.time).getTime() / MINUTE_MS);
  const minutes = new Map(seen?.minutes);
  minutes.set(minute, (minutes.get(minute) ?? 0) + 1);
  return {
    count: (seen?.count ?? 0) + 1,
    last_at: seen !== undefined && seen.last_at > record.time ? seen.last_at : record.time,
    last_release: record.release ?? null,
    session: record.session ?? seen?.session ?? null,
    code: (record.kind === 'log' ? record.code : undefined) ?? seen?.code ?? null,
    minutes: [...minutes],
  };
}

/** Keeps the last hour's minutes. */
function recent(seen: Sightings, now: Date): Sightings {
  const oldest = Math.floor((now.getTime() - WORSE.windowMs) / MINUTE_MS);
  return { ...seen, minutes: seen.minutes.filter(([minute]) => minute > oldest) };
}

function hourly(seen: Sightings): number {
  return seen.minutes.reduce((total, [, entries]) => total + entries, 0);
}

type WatchedRecorded = Extract<RecordedProblem, { readonly state: 'watching' }>;

function ready({ subject, times, passes }: WatchedRecorded): boolean {
  switch (subject.signal) {
    case 'error':
    case 'claim':
      return true;
    case 'warning':
      return passes.length >= WARNING_PASSES.seen;
    case 'refusal':
      return times.length >= REFUSALS.count;
  }
}

function isOver(seen: Sightings, steady: SteadyRun | null, now: Date): boolean {
  // Silence means nothing while the assistant is not running.
  if (steady === null) return false;
  const quietSince = Math.max(new Date(seen.last_at).getTime(), new Date(steady.since).getTime());
  const otherRelease = seen.last_release !== null && seen.last_release !== steady.release;
  return now.getTime() - quietSince >= (otherRelease ? QUIET_MS.otherRelease : QUIET_MS.sameRelease);
}

interface Step {
  /** Undefined once there is nothing left to remember. */
  readonly problem: Problem | undefined;
  readonly announcement?: Announcement;
}

function opened(problem: OpenProblem): Step {
  return { problem, announcement: { change: 'opened', problem } };
}

function stepRecorded(
  instanceId: string,
  subject: RecordedSubject,
  previous: RecordedProblem | undefined,
  records: readonly DiagnosticRecord[],
  reading: AssistantReading,
  { now, pass }: PassInput,
): Step {
  const counted = records.reduce<Sightings | undefined>(sighted, previous?.seen);
  if (counted === undefined) return { problem: undefined };
  const seen = recent(counted, now);
  const at = now.toISOString();

  if (previous?.state === 'open') {
    if (records.length === 0 && isOver(seen, reading.steady, now)) {
      return { problem: undefined, announcement: { change: 'cleared', problem: { ...previous, seen } } };
    }
    const rate = hourly(seen);
    // A rate is known only an hour after the operator was told; until then it is still being learned.
    if (now.getTime() - new Date(previous.announced_at).getTime() < WORSE.windowMs) {
      return { problem: { ...previous, seen, announced_rate: Math.max(previous.announced_rate, rate) } };
    }
    if (rate >= WORSE.entries && rate >= WORSE.times * previous.announced_rate) {
      const problem: OpenProblem = { ...previous, seen, announced_at: at, announced_rate: rate };
      return { problem, announcement: { change: 'worse', problem } };
    }
    return { problem: { ...previous, seen } };
  }

  const watching: WatchedRecorded = {
    instance_id: instanceId,
    state: 'watching',
    subject,
    seen,
    times: [...(previous?.times ?? []), ...records.map(({ time }) => time)]
      .filter((time) => now.getTime() - new Date(time).getTime() < REFUSALS.withinMs)
      .slice(-REFUSALS.count),
    passes: [...(previous?.passes ?? []), ...(records.length > 0 ? [pass] : [])].filter(
      (seenIn) => seenIn > pass - WARNING_PASSES.of,
    ),
  };
  if (records.length > 0 && ready(watching)) {
    return opened({
      instance_id: instanceId,
      state: 'open',
      subject,
      seen,
      opened_at: at,
      announced_at: at,
      announced_rate: hourly(seen),
    });
  }
  const remembered = subject.signal === 'warning' ? watching.passes.length > 0 : watching.times.length > 0;
  return { problem: remembered ? watching : undefined };
}

function stepHealth(
  instanceId: string,
  subject: HealthSubject,
  previous: HealthProblem | undefined,
  health: HealthReading,
  now: Date,
): Step {
  if (health.state === 'off') return { problem: undefined };
  const reading = health.state === 'observed' ? health.conditions.get(subject.condition) : undefined;
  if (reading === undefined) return { problem: previous };
  if (previous?.state === 'open') {
    if (reading === 'bad') return { problem: { ...previous, good_passes: 0 } };
    const problem = { ...previous, good_passes: previous.good_passes + 1 };
    return problem.good_passes >= HEALTH_PASSES
      ? { problem: undefined, announcement: { change: 'cleared', problem } }
      : { problem };
  }
  if (reading === 'good') return { problem: undefined };
  const badPasses = (previous?.bad_passes ?? 0) + 1;
  return badPasses >= (OPENS_AT_ONCE.has(subject.condition) ? 1 : HEALTH_PASSES)
    ? opened({ instance_id: instanceId, state: 'open', subject, opened_at: now.toISOString(), good_passes: 0 })
    : { problem: { instance_id: instanceId, state: 'watching', subject, bad_passes: badPasses } };
}

/** Problems of an assistant that is gone from `assistants` are forgotten without a word. */
export function advanceProblems(previous: readonly Problem[], input: PassInput): PassOutcome {
  const steps: Step[] = [];
  for (const [instanceId, reading] of input.assistants) {
    const own = previous.filter((problem) => problem.instance_id === instanceId);
    const subjects = new Map<string, RecordedSubject>();
    const known = new Map<string, RecordedProblem>();
    const entries = new Map<string, DiagnosticRecord[]>();
    const health = new Map<HealthCondition, HealthProblem>();
    for (const problem of own) {
      if (!('seen' in problem)) {
        health.set(problem.subject.condition, problem);
        continue;
      }
      const key = keyOf(instanceId, problem.subject);
      subjects.set(key, problem.subject);
      known.set(key, problem);
    }
    for (const record of reading.records) {
      const subject = subjectOf(record);
      if (subject === undefined) continue;
      const key = keyOf(instanceId, subject);
      subjects.set(key, subject);
      entries.set(key, [...(entries.get(key) ?? []), record]);
    }
    for (const condition of HEALTH_CONDITIONS) {
      steps.push(
        stepHealth(instanceId, { signal: 'health', condition }, health.get(condition), reading.health, input.now),
      );
    }
    for (const [key, subject] of subjects) {
      steps.push(stepRecorded(instanceId, subject, known.get(key), entries.get(key) ?? [], reading, input));
    }
  }
  return {
    problems: steps.flatMap(({ problem }) => (problem ? [problem] : [])),
    announcements: steps.flatMap(({ announcement }) => (announcement ? [announcement] : [])),
  };
}

export function steadyRun(previous: SteadyRun | null, release: string | undefined, now: Date): SteadyRun | null {
  if (release === undefined) return null;
  return previous?.release === release ? previous : { release, since: now.toISOString() };
}
