/** What the operator reads about a problem, in the alerts space and from `gws-ea alerts`. */
import { UNLISTED } from '../../diagnostics/record.js';
import type { Announcement, HealthCondition, OpenProblem, ProblemSubject, Sightings } from './problems.js';

/** Google Chat refuses a longer text. */
const MAX_BYTES = 4096;

const HEALTH: Readonly<
  Record<
    HealthCondition,
    { readonly words: string; readonly over: string; readonly command: readonly [string, ...string[]] }
  >
> = {
  service_stopped: { words: 'Its service has stopped.', over: 'Its service is running again.', command: ['start'] },
  host_unreachable: {
    words: 'Its service runs, but its host does not answer.',
    over: 'Its host answers again.',
    command: ['restart'],
  },
  gateway_down: {
    words: 'It cannot start work: its credential gateway is down.',
    over: 'It can start work again: its credential gateway is back.',
    command: ['status', '--details'],
  },
  google_signed_out: {
    words: 'Its Google connection needs repair.',
    over: 'Its Google connection works again.',
    command: ['connect-google'],
  },
  chat_not_receiving: {
    words: 'It is not receiving Google Chat messages.',
    over: 'It receives Google Chat messages again.',
    command: ['status'],
  },
  whatsapp_signed_out: {
    words: 'WhatsApp is signed out.',
    over: 'WhatsApp is connected again.',
    command: ['whatsapp', 'link'],
  },
  inbox_failing: { words: 'It cannot read its inbox.', over: 'It can read its inbox again.', command: ['status'] },
  calendar_updates_failing: {
    words: 'It does not hear about calendar changes.',
    over: 'It hears about calendar changes again.',
    command: ['status'],
  },
  credentials_unavailable: {
    words: 'Its credential vault is not answering.',
    over: 'Its credential vault answers again.',
    command: ['status'],
  },
  replies_failing: {
    words: 'Its replies are not being delivered.',
    over: 'Its replies are being delivered again.',
    command: ['status'],
  },
};

const CLAIMS: ReadonlyMap<string, { readonly words: string; readonly over: string }> = new Map([
  [
    'claimed_email_not_sent',
    {
      words: 'It said it had emailed someone outside, and no such email was sent.',
      over: 'It has not again claimed an email that was never sent.',
    },
  ],
  [
    'handoff_unsettled',
    {
      words: 'It was asked to handle an email and ended without saying what it did.',
      over: 'It has not again left an email without saying what it did.',
    },
  ],
]);

const SEVERITY: Readonly<Record<ProblemSubject['signal'], number>> = {
  health: 0,
  failing: 1,
  error: 2,
  claim: 3,
  refusal: 4,
  warning: 5,
};

function times({ count, code }: Sightings): string {
  return ` (${count === 1 ? 'once' : `${count} times`}${code === null ? '' : `, ${code}`})`;
}

/** Only fixed words, and what the allow-list lets a record hold. `seen` is absent when several assistants share it. */
function words(subject: ProblemSubject, seen?: Sightings): string {
  const often = seen === undefined ? '' : times(seen);
  switch (subject.signal) {
    case 'health':
      return HEALTH[subject.condition].words;
    case 'failing': {
      const work = subject.text === UNLISTED ? 'its text not shown here' : `“${subject.text}”`;
      return `It keeps trying again, and failing: ${work}`;
    }
    case 'error':
    case 'warning': {
      const kind = subject.signal === 'error' ? 'Error' : 'Warning';
      if (subject.text !== UNLISTED) return `${kind}: “${subject.text}”${often}`;
      return `${kind}${subject.at === null ? '' : ` at ${subject.at}`}, its text not shown here${often}`;
    }
    case 'claim':
      return `${CLAIMS.get(subject.code)?.words ?? subject.code}${often}`;
    case 'refusal': {
      const code = subject.code === UNLISTED ? 'a code not shown here' : subject.code;
      if (subject.action === null) return `The host recorded ${code}${often}`;
      return `${subject.action === UNLISTED ? 'A tool' : subject.action} answered ${code}${often}`;
    }
  }
}

/** What was only logged, answered or claimed is known to have stopped, and nothing more. */
function overWords(subject: ProblemSubject): string {
  switch (subject.signal) {
    case 'health':
      return HEALTH[subject.condition].over;
    case 'failing':
      return `${subject.text === UNLISTED ? 'Work whose text is not shown here' : `“${subject.text}”`} is no longer failing.`;
    case 'error':
    case 'warning': {
      if (subject.text !== UNLISTED) return `“${subject.text}” has not come up again.`;
      const where = subject.at === null ? '' : ` at ${subject.at}`;
      return `The ${subject.signal}${where}, its text not shown here, has not come up again.`;
    }
    case 'claim':
      return CLAIMS.get(subject.code)?.over ?? `${subject.code} has not come up again.`;
    case 'refusal': {
      const code = subject.code === UNLISTED ? 'a code not shown here' : subject.code;
      if (subject.action === null) return `The host has not recorded ${code} again.`;
      return `${subject.action === UNLISTED ? 'A tool' : subject.action} has not answered ${code} again.`;
    }
  }
}

function sightings(problem: OpenProblem): Sightings | undefined {
  return 'seen' in problem ? problem.seen : undefined;
}

/** Early enough to include `time` in every timezone, since `--since` reads a date as local. */
function dayBefore(time: string): string {
  return new Date(new Date(time).getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** The command that repairs it, or shows more. */
export function problemCommand(problem: OpenProblem): readonly string[] {
  const id = ['--id', problem.instance_id];
  if (!('seen' in problem)) {
    if (!('session' in problem)) return ['gws-ea', ...HEALTH[problem.subject.condition].command, ...id];
    const { session } = problem;
    return ['gws-ea', ...(session === null ? ['status', '--details'] : ['logs', '--session', session]), ...id];
  }
  const { session, last_at: lastAt } = problem.seen;
  return [
    'gws-ea',
    'logs',
    ...id,
    ...(session === null ? ['--errors', '--since', dayBefore(lastAt)] : ['--session', session]),
  ];
}

export function problemSummary(problem: OpenProblem): string {
  return words(problem.subject, sightings(problem));
}

export function bySeverity(left: OpenProblem, right: OpenProblem): number {
  return SEVERITY[left.subject.signal] - SEVERITY[right.subject.signal];
}

/** The same change to the same problem, in every assistant that has it. */
interface Entry {
  readonly change: Announcement['change'];
  readonly problems: readonly [OpenProblem, ...OpenProblem[]];
}

function grouped(announcements: readonly Announcement[]): Entry[] {
  const entries = new Map<string, Entry>();
  for (const { change, problem } of announcements) {
    const key = JSON.stringify([change, problem.subject]);
    const entry = entries.get(key);
    entries.set(key, { change, problems: entry ? [...entry.problems, problem] : [problem] });
  }
  return [...entries.values()].sort(
    (left, right) =>
      Number(left.change === 'cleared') - Number(right.change === 'cleared') ||
      bySeverity(left.problems[0], right.problems[0]),
  );
}

const HEADINGS: readonly (readonly [Announcement['change'], string])[] = [
  ['opened', '❌ New'],
  ['worse', '❌ Much worse'],
  ['cleared', '✅ Fixed'],
];

function bullet({ change, problems }: Entry, nameOf: (instanceId: string) => string): string {
  const [first, ...others] = problems;
  const names = problems
    .map(({ instance_id }) => `*${nameOf(instance_id)}*`)
    .sort()
    .join(', ');
  if (change === 'cleared') return `• ${names}: ${overWords(first.subject)}`;
  const what = words(first.subject, others.length === 0 ? sightings(first) : undefined);
  const command = others.length === 0 ? problemCommand(first) : ['gws-ea', 'alerts'];
  return `• ${names}: ${what}\n  \`${command.join(' ')}\``;
}

function render(
  entries: readonly Entry[],
  left: number,
  operatorUserId: string,
  nameOf: (instanceId: string) => string,
): string {
  const sections = HEADINGS.flatMap(([change, heading]) => {
    const own = entries.filter((entry) => entry.change === change);
    return own.length === 0 ? [] : [[heading, ...own.map((entry) => bullet(entry, nameOf))].join('\n')];
  });
  const text = [...sections, ...(left === 0 ? [] : [`${left} more: \`gws-ea alerts\``])].join('\n\n');
  // Something that is over is not worth a notification.
  if (entries.every(({ change }) => change === 'cleared')) return text;
  // At the end of the first line, so that every message begins with its status.
  return text.replace(/^.*/u, (first) => `${first} <${operatorUserId}>`);
}

/** One message for everything a pass found, cut to the most severe when it would be too long. */
export function alertMessage(
  announcements: readonly Announcement[],
  operatorUserId: string,
  nameOf: (instanceId: string) => string,
): string {
  const entries = grouped(announcements);
  for (let kept = entries.length; ; kept -= 1) {
    const text = render(entries.slice(0, kept), entries.length - kept, operatorUserId, nameOf);
    if (kept === 0 || Buffer.byteLength(text) <= MAX_BYTES) return text;
  }
}
