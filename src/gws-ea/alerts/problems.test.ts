import { describe, expect, it } from 'vitest';

import type { DiagnosticRecord } from '../../diagnostics/record.js';
import {
  advanceProblems,
  steadyRun,
  type Announcement,
  type HealthCondition,
  type HealthReading,
  type Problem,
  type SteadyRun,
  type Verdict,
} from './problems.js';

const ONE = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';
const START = new Date('2026-11-02T09:00:00.000Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PASS = 5 * MINUTE;

interface PassFacts {
  readonly records?: readonly DiagnosticRecord[];
  readonly health?: HealthReading;
  /** Undefined while the assistant is not running. */
  readonly release?: string | undefined;
}

/** Passes over assistants, one every five minutes unless moved on by hand. */
class Watch {
  now = START;
  private pass = 0;
  private problems: readonly Problem[] = [];
  private readonly steady = new Map<string, SteadyRun | null>();

  run(facts: Readonly<Record<string, PassFacts>>): string[] {
    this.now += PASS;
    this.pass += 1;
    const now = new Date(this.now);
    const outcome = advanceProblems(this.problems, {
      now,
      pass: this.pass,
      assistants: new Map(
        Object.entries(facts).map(([id, fact]) => {
          const run = steadyRun(this.steady.get(id) ?? null, 'release' in fact ? fact.release : 'aaaaaaaa', now);
          this.steady.set(id, run);
          return [
            id,
            {
              records: fact.records ?? [],
              health: fact.health ?? health({}),
              steady: run,
            },
          ];
        }),
      ),
    });
    this.problems = outcome.problems;
    return outcome.announcements.map(said);
  }

  at(offset = 0): string {
    return new Date(this.now + PASS + offset).toISOString();
  }

  get open(): number {
    return this.problems.filter(({ state }) => state === 'open').length;
  }

  get remembered(): number {
    return this.problems.length;
  }
}

function said({ change, problem: { subject } }: Announcement): string {
  switch (subject.signal) {
    case 'health':
      return `${change} ${subject.condition}`;
    case 'failing':
      return `${change} ${subject.text}`;
    case 'error':
    case 'warning':
      return `${change} ${subject.text}${subject.at ? ` ${subject.at}` : ''}`;
    case 'claim':
      return `${change} ${subject.code}`;
    case 'refusal':
      return `${change} ${subject.action} ${subject.code}`;
  }
}

function logged(time: string, fields: Partial<Extract<DiagnosticRecord, { kind: 'log' }>> = {}): DiagnosticRecord {
  return { kind: 'log', time, release: 'aaaaaaaa', level: 'error', text: 'The inbox poll failed', ...fields };
}

function answered(time: string, fields: Partial<Extract<DiagnosticRecord, { kind: 'answer' }>>): DiagnosticRecord {
  return { kind: 'answer', time, release: 'aaaaaaaa', role: 'browser', action: 'browser_batch', ok: false, ...fields };
}

function times(count: number, entry: (index: number) => DiagnosticRecord): DiagnosticRecord[] {
  return Array.from({ length: count }, (_, index) => entry(index));
}

const health = (conditions: Partial<Record<HealthCondition, Verdict>>): HealthReading => ({
  state: 'observed',
  conditions: new Map(Object.entries(conditions) as [HealthCondition, Verdict][]),
  gatewayClosedSince: null,
  failing: null,
});

/** `undefined` when nothing is failing. */
const failing = (confirmed: boolean | undefined): HealthReading => ({
  state: 'observed',
  conditions: new Map(),
  gatewayClosedSince: null,
  failing: new Map(
    confirmed === undefined
      ? []
      : [['Session mailbox work failed', { since: '', attempts: 2, session: null, confirmed }]],
  ),
});

describe('a logged problem', () => {
  it('is announced once when an error first appears, though it fails every minute for twelve hours', () => {
    const watch = new Watch();
    const announced = times(144, () => logged('')).flatMap(() =>
      watch.run({ [ONE]: { records: times(5, (index) => logged(watch.at(-index * MINUTE))) } }),
    );
    expect(announced).toEqual(['opened The inbox poll failed']);
  });

  it('opens a warning at the sixth of twelve passes, not the fifth, however many entries one pass holds', () => {
    const watch = new Watch();
    const warn = () => ({ [ONE]: { records: times(9, () => logged(watch.at(), { level: 'warn' })) } });
    const quiet = { [ONE]: {} };
    for (const step of [warn(), quiet, warn(), quiet, warn(), quiet, warn(), quiet, warn()]) {
      expect(watch.run(step)).toEqual([]);
    }
    expect(watch.run(warn())).toEqual(['opened The inbox poll failed']);
  });

  it('counts no warning a gateway that is down explains, and still announces an error', () => {
    const watch = new Watch();
    const warning = () => logged(watch.at(-1000), { level: 'warn' });
    const since = watch.at(-2000);
    const down: HealthReading = {
      state: 'observed',
      conditions: new Map([['gateway_down', 'bad']]),
      gatewayClosedSince: since,
      failing: null,
    };
    expect(watch.run({ [ONE]: { records: [warning()], health: down } })).toEqual(['opened gateway_down']);
    for (let pass = 2; pass <= 12; pass += 1) {
      expect(watch.run({ [ONE]: { records: [warning()], health: down } })).toEqual([]);
    }
    expect(watch.run({ [ONE]: { records: [logged(watch.at(-1000))], health: down } })).toEqual([
      'opened The inbox poll failed',
    ]);

    const back = { gateway_down: 'good' } as const;
    const after = Array.from({ length: 6 }, () => watch.run({ [ONE]: { records: [warning()], health: health(back) } }));
    expect(after).toEqual([[], ['cleared gateway_down'], [], [], [], ['opened The inbox poll failed']]);
  });

  it('takes a crash the host was restarted from for a warning', () => {
    const watch = new Watch();
    const crash = () => ({ [ONE]: { records: [logged(watch.at(), { level: 'fatal' })] } });
    expect(times(5, () => logged('')).flatMap(() => watch.run(crash()))).toEqual([]);
    expect(watch.run(crash())).toEqual(['opened The inbox poll failed']);
  });

  it('forgets a warning too rare to matter', () => {
    const watch = new Watch();
    for (let seen = 0; seen < 8; seen += 1) {
      watch.run({ [ONE]: { records: [logged(watch.at(), { level: 'warn' })] } });
      for (let pass = 0; pass < 2; pass += 1) expect(watch.run({ [ONE]: {} })).toEqual([]);
    }
    for (let pass = 0; pass < 12; pass += 1) watch.run({ [ONE]: {} });
    expect(watch.remembered).toBe(0);
  });

  it('tells apart texts that may not be shown by where they were logged', () => {
    const watch = new Watch();
    const unlisted = (at: string) => logged(watch.at(), { text: 'unlisted', at });
    expect(watch.run({ [ONE]: { records: [unlisted('src/a.ts:1'), unlisted('src/b.ts:2')] } })).toEqual([
      'opened unlisted src/a.ts:1',
      'opened unlisted src/b.ts:2',
    ]);
  });

  it('is announced again when it happens far more often, and not while it keeps its pace', () => {
    const watch = new Watch();
    const every = (passes: number, entries: number) =>
      times(passes, () => logged('')).flatMap(() =>
        watch.run({ [ONE]: { records: times(entries, () => logged(watch.at())) } }),
      );
    // Five an hour, then sixty.
    const hourOfFive = () => [...every(5, 1), ...every(7, 0)];
    expect([...hourOfFive(), ...hourOfFive(), ...hourOfFive()]).toEqual(['opened The inbox poll failed']);
    expect(every(12, 5)).toEqual(['worse The inbox poll failed']);
    expect(every(48, 5)).toEqual([]);
  });

  it('clears a day after it was last seen on an earlier release, and stays open on the same one', () => {
    const watch = new Watch();
    watch.run({ [ONE]: { records: [logged(watch.at())] }, [TWO]: { records: [logged(watch.at())] } });
    watch.now += HOUR;
    expect(watch.run({ [ONE]: { release: 'bbbbbbbb' }, [TWO]: {} })).toEqual([]);
    watch.now += 23 * HOUR;
    expect(watch.run({ [ONE]: { release: 'bbbbbbbb' }, [TWO]: {} })).toEqual([]);
    watch.now += HOUR;
    expect(watch.run({ [ONE]: { release: 'bbbbbbbb' }, [TWO]: {} })).toEqual(['cleared The inbox poll failed']);
    expect(watch.open).toBe(1);
    watch.now += 6 * 24 * HOUR;
    expect(watch.run({ [ONE]: { release: 'bbbbbbbb' }, [TWO]: {} })).toEqual(['cleared The inbox poll failed']);
  });

  it('never clears because the assistant was turned off', () => {
    const watch = new Watch();
    watch.run({ [ONE]: { records: [logged(watch.at())] } });
    const off = { [ONE]: { release: undefined, health: { state: 'off' } as const } };
    watch.run(off);
    watch.now += 30 * 24 * HOUR;
    expect(watch.run(off)).toEqual([]);
    expect(watch.run({ [ONE]: {} })).toEqual([]);
    expect(watch.open).toBe(1);
  });
});

describe('a refused or failed call', () => {
  it('opens at the third within a day', () => {
    const watch = new Watch();
    const refused = () => ({ [ONE]: { records: [answered(watch.at(), { code: 'not_actionable' })] } });
    watch.run(refused());
    watch.now += 25 * HOUR;
    expect([...watch.run(refused()), ...watch.run(refused())]).toEqual([]);
    expect(watch.run(refused())).toEqual(['opened browser_batch not_actionable']);
  });

  it.each([
    ['codes the agent corrects itself', { code: 'invalid-args' }],
    ['refusals the design intends', { code: 'purchase_control' }],
    ['calls that simply went through', { ok: true, status: 'link_opened' }],
    ['a successful answer whose reason may not be shown', { ok: true, code: 'unlisted' }],
  ])('says nothing of %s', (_what, fields) => {
    const watch = new Watch();
    expect(watch.run({ [ONE]: { records: times(30, () => answered(watch.at(), fields)) } })).toEqual([]);
    expect(watch.remembered).toBe(0);
  });

  it('counts a status that means failure though the call was answered', () => {
    const watch = new Watch();
    const records = times(3, () => answered(watch.at(), { ok: true, action: 'pay', status: 'unconfirmed' }));
    expect(watch.run({ [ONE]: { records } })).toEqual(['opened pay unconfirmed']);
  });

  it("is one tool's alone: the same code on another still opens", () => {
    const watch = new Watch();
    const of = (action: string) => times(3, () => answered(watch.at(), { action, code: 'forbidden' }));
    expect(watch.run({ [ONE]: { records: of('book') } })).toEqual(['opened book forbidden']);
    expect(watch.run({ [ONE]: { records: of('email_send') } })).toEqual(['opened email_send forbidden']);
  });

  it.each([
    ['refused', (time: string) => answered(time, { action: 'tell_main', code: 'claimed_email_not_sent' })],
    [
      'found by the host',
      (time: string): DiagnosticRecord => ({ kind: 'outcome', time, area: 'email-handoff', code: 'handoff_unsettled' }),
    ],
  ])('opens a claim the record contradicts at once, when %s', (_how, entry) => {
    const watch = new Watch();
    const [announced] = watch.run({ [ONE]: { records: [entry(watch.at())] } });
    expect(announced).toMatch(/^opened (?:claimed_email_not_sent|handoff_unsettled)$/u);
  });
});

describe('a failing health check', () => {
  it('opens on the pass that confirms it, and needs two to clear', () => {
    const watch = new Watch();
    const bad = { [ONE]: { health: health({ whatsapp_signed_out: 'bad' }) } };
    const good = { [ONE]: { health: health({ whatsapp_signed_out: 'good' }) } };
    expect(watch.run(bad)).toEqual(['opened whatsapp_signed_out']);
    expect([...watch.run(good), ...watch.run(bad), ...watch.run(good)]).toEqual([]);
    expect(watch.run(good)).toEqual(['cleared whatsapp_signed_out']);
  });

  it('neither opens nor is remembered while only one look finds it, and that keeps it open', () => {
    const watch = new Watch();
    const seenOnce = { [ONE]: { health: health({ gateway_down: 'unconfirmed' }) } };
    const good = { [ONE]: { health: health({ gateway_down: 'good' }) } };
    watch.run(seenOnce);
    expect(watch.remembered).toBe(0);
    expect(watch.run({ [ONE]: { health: health({ gateway_down: 'bad' }) } })).toEqual(['opened gateway_down']);
    expect([...watch.run(good), ...watch.run(seenOnce), ...watch.run(good)]).toEqual([]);
    expect(watch.open).toBe(1);
  });

  it('keeps what it knew while the check gives no answer or the assistant is being updated', () => {
    const watch = new Watch();
    watch.run({ [ONE]: { health: health({ inbox_failing: 'bad' }) } });
    for (let pass = 0; pass < 5; pass += 1) {
      expect([...watch.run({ [ONE]: {} }), ...watch.run({ [ONE]: { health: { state: 'changing' } } })]).toEqual([]);
    }
    expect(watch.open).toBe(1);
  });

  it('is over for retried work after two passes without it, and not while the host says nothing', () => {
    const watch = new Watch();
    expect(watch.run({ [ONE]: { health: failing(false) } })).toEqual([]);
    expect(watch.run({ [ONE]: { health: failing(true) } })).toEqual(['opened Session mailbox work failed']);
    const steps = [failing(undefined), failing(false), failing(undefined), health({}), health({})];
    expect(steps.flatMap((step) => watch.run({ [ONE]: { health: step } }))).toEqual([]);
    expect(watch.run({ [ONE]: { health: failing(undefined) } })).toEqual(['cleared Session mailbox work failed']);
  });

  it('ends without a word when its assistant is turned off or removed', () => {
    const watch = new Watch();
    const bad = { health: health({ inbox_failing: 'bad' }) };
    expect(watch.run({ [ONE]: bad, [TWO]: bad })).toHaveLength(2);
    expect(watch.run({ [ONE]: { health: { state: 'off' } } })).toEqual([]);
    expect(watch.remembered).toBe(0);
  });
});
