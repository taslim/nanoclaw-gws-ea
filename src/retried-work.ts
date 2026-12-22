/**
 * Work the host tries again by itself, and what of it is failing now. An error line says the host gave up; a failure
 * that is tried again is told here instead, so whoever watches the host can see which failures last.
 */
import { log } from './log.js';

/** An item's work may have gone away with its session or message, so its failure is forgotten unless it repeats. */
const ITEM_FORGOTTEN_AFTER_MS = 10 * 60_000;

/** Failures without a success between them. */
interface Run {
  readonly since: number;
  readonly lastFailure: number;
  readonly attempts: number;
  readonly session: string | null;
}

export interface FailingWork {
  readonly text: string;
  readonly since: string;
  readonly attempts: number;
  readonly session: string | null;
}

export interface RetriedWork {
  /** `item` tells apart what fails and recovers separately; without one, the work is a loop that always runs again. */
  failed(data: Readonly<Record<string, unknown>>, item?: string): void;
  /** The work succeeded, or something else now reports why it cannot. */
  over(item?: string): void;
}

const LOOP = Symbol('loop');
type RunKey = string | typeof LOOP;

const works = new Map<string, Map<RunKey, Run>>();

function isLive(key: RunKey, run: Run, now: number): boolean {
  return key === LOOP || now - run.lastFailure < ITEM_FORGOTTEN_AFTER_MS;
}

/** `text` must be a literal: the diagnostics catalog reads it from here. Calls with the same text share their runs. */
export function retriedWork(text: string): RetriedWork {
  const runs = works.get(text) ?? new Map<RunKey, Run>();
  works.set(text, runs);
  return {
    failed(data, item) {
      const key = item ?? LOOP;
      const now = Date.now();
      const known = runs.get(key);
      const run = known && isLive(key, known, now) ? known : undefined;
      const session = typeof data.sessionId === 'string' ? data.sessionId : null;
      runs.set(key, { since: run?.since ?? now, lastFailure: now, attempts: (run?.attempts ?? 0) + 1, session });
      // Once a run: a failure retried every second would otherwise fill the log.
      if (run) log.debug(text, data);
      else log.warn(text, data);
    },
    over(item) {
      const key = item ?? LOOP;
      const run = runs.get(key);
      if (!run) return;
      runs.delete(key);
      log.info('Work that was failing recovered', {
        work: text,
        ...(item === undefined ? {} : { item }),
        attempts: run.attempts,
        since: new Date(run.since).toISOString(),
      });
    },
  };
}

/** Delivery and the sweep both read a session's mailbox, and one that cannot be read stops both. */
export const mailboxWork = retriedWork('Session mailbox work failed');

function moreTelling(left: Run, right: Run): boolean {
  const retried = Number(left.attempts > 1) - Number(right.attempts > 1);
  return retried === 0 ? left.since < right.since : retried > 0;
}

/** What is failing now, one entry for each kind of work however many items it fails for. */
export function failingWork(): FailingWork[] {
  const now = Date.now();
  const failing: FailingWork[] = [];
  for (const [text, runs] of works) {
    let shown: Run | undefined;
    for (const [key, run] of runs) {
      if (!isLive(key, run, now)) runs.delete(key);
      else if (!shown || moreTelling(run, shown)) shown = run;
    }
    if (shown) {
      const { since, attempts, session } = shown;
      failing.push({ text, since: new Date(since).toISOString(), attempts, session });
    }
  }
  return failing;
}
