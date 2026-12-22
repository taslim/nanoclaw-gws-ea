import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from './log.js';
import { failingWork, retriedWork, type FailingWork } from './retried-work.js';

const MINUTE = 60_000;

let test = 0;
let text: string;
const failing = (): FailingWork | undefined => failingWork().find((work) => work.text === text);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  text = `Work ${(test += 1)} failed`;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('work the host tries again', () => {
  it('is failing from its first failure until it succeeds', () => {
    const sweep = retriedWork(text);
    expect(failing()).toBeUndefined();

    sweep.failed({ err: new Error('no answer') });
    expect(failing()).toEqual({ text, since: '2026-12-22T10:00:00.000Z', attempts: 1, session: null });
    vi.advanceTimersByTime(MINUTE);
    sweep.failed({ err: new Error('no answer') });
    expect(failing()).toEqual({ text, since: '2026-12-22T10:00:00.000Z', attempts: 2, session: null });

    sweep.over();
    expect(failing()).toBeUndefined();
    vi.advanceTimersByTime(MINUTE);
    sweep.failed({ err: new Error('no answer') });
    expect(failing()).toMatchObject({ since: '2026-12-22T10:02:00.000Z', attempts: 1 });
  });

  it('warns once for each run of failures', () => {
    const warn = vi.spyOn(log, 'warn');
    const poll = retriedWork(text);
    poll.failed({}, 'a');
    poll.failed({}, 'a');
    poll.failed({}, 'b');
    expect(warn).toHaveBeenCalledTimes(2);
    poll.over('a');
    poll.failed({}, 'a');
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('forgets an item that stopped being tried, and starts a new run if it fails again', () => {
    const start = retriedWork(text);
    start.failed({}, 'gone');
    start.failed({}, 'gone');
    vi.advanceTimersByTime(9 * MINUTE);
    expect(failing()).toMatchObject({ attempts: 2 });
    vi.advanceTimersByTime(MINUTE);
    start.failed({}, 'gone');
    expect(failing()).toMatchObject({ since: '2026-12-22T10:10:00.000Z', attempts: 1 });
    vi.advanceTimersByTime(10 * MINUTE);
    expect(failing()).toBeUndefined();
  });

  it('keeps a loop failing however long its next turn takes', () => {
    retriedWork(text).failed({});
    vi.advanceTimersByTime(60 * MINUTE);
    expect(failing()).toMatchObject({ attempts: 1 });
  });

  it('names the longest failure among those whose retry failed too', () => {
    const start = retriedWork(text);
    start.failed({ sessionId: 'untried' }, 'untried');
    vi.advanceTimersByTime(MINUTE);
    start.failed({ sessionId: 'longest' }, 'longest');
    vi.advanceTimersByTime(MINUTE);
    start.failed({ sessionId: 'later' }, 'later');
    expect(failing()).toMatchObject({ session: 'untried', attempts: 1 });
    start.failed({ sessionId: 'later' }, 'later');
    start.failed({ sessionId: 'longest' }, 'longest');
    expect(failing()).toEqual({ text, since: '2026-12-22T10:01:00.000Z', attempts: 2, session: 'longest' });
  });

  it('counts the same text from two places as one kind of work', () => {
    retriedWork(text).failed({}, 's1:delivery');
    retriedWork(text).failed({}, 's1:sweep');
    expect(failingWork().filter((work) => work.text === text)).toHaveLength(1);
    retriedWork(text).over('s1:delivery');
    expect(failing()).toBeDefined();
  });
});
