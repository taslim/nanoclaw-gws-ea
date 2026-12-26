import { describe, expect, it } from 'vitest';

import { UNLISTED } from '../../diagnostics/record.js';
import { COMMAND_DEFINITIONS } from '../command-definitions.js';
import { parseInvocation } from '../command-parser.js';
import { alertMessage, problemCommand } from './message.js';
import { HEALTH_CONDITIONS, type Announcement, type OpenProblem, type ProblemSubject } from './problems.js';

const ONE = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';
const SESSION = 'sess-1797600000000-ab12cd';
const OPERATOR = 'users/5001';
const AT = '2026-11-02T09:00:00.000Z';
const nameOf = (id: string): string => (id === ONE ? 'Juno' : 'Remy');

function open(subject: ProblemSubject, instance = ONE, count = 4, session: string | null = SESSION): OpenProblem {
  if (subject.signal === 'health')
    return { instance_id: instance, state: 'open', subject, opened_at: AT, good_passes: 0 };
  if (subject.signal === 'failing')
    return { instance_id: instance, state: 'open', subject, opened_at: AT, good_passes: 0, session };
  return {
    instance_id: instance,
    state: 'open',
    subject,
    seen: { count, last_at: AT, last_release: null, session, code: null, minutes: [] },
    opened_at: AT,
    announced_at: AT,
    announced_rate: count,
  };
}

const news = (problem: OpenProblem, change: Announcement['change'] = 'opened'): Announcement => ({ change, problem });
const message = (...announcements: readonly Announcement[]): string => alertMessage(announcements, OPERATOR, nameOf);

const signedOut: ProblemSubject = { signal: 'health', condition: 'whatsapp_signed_out' };
const mailbox: ProblemSubject = { signal: 'failing', text: 'Session mailbox work failed' };
const pollError: ProblemSubject = { signal: 'error', text: 'The inbox poll could not finish', at: null };

describe('the alerts message', () => {
  it('mentions the operator and gives each new problem the command that repairs or shows it', () => {
    expect(message(news(open(pollError)), news(open(signedOut)))).toBe(
      [
        `<${OPERATOR}> ❌ New`,
        '• *Juno*: WhatsApp is signed out.',
        `  \`gws-ea whatsapp link --id ${ONE}\``,
        '• *Juno*: Error: “The inbox poll could not finish” (4 times)',
        `  \`gws-ea logs --id ${ONE} --session ${SESSION}\``,
      ].join('\n'),
    );
  });

  it('does not notify the operator of something that is only over', () => {
    const text = message(news(open(signedOut), 'cleared'));
    expect(text).toBe('✅ Fixed\n• *Juno*: WhatsApp is connected again.');
  });

  it.each<[ProblemSubject, string]>([
    [mailbox, '“Session mailbox work failed” is no longer failing.'],
    [{ signal: 'failing', text: UNLISTED }, 'Work whose text is not shown here is no longer failing.'],
    [pollError, '“The inbox poll could not finish” has not come up again.'],
    [
      { signal: 'warning', text: UNLISTED, at: 'src/delivery.ts:41' },
      'The warning at src/delivery.ts:41, its text not shown here, has not come up again.',
    ],
    [{ signal: 'claim', code: 'claimed_email_not_sent' }, 'It has not again claimed an email that was never sent.'],
    [{ signal: 'refusal', action: 'browser_batch', code: 'failed' }, 'browser_batch has not answered failed again.'],
    [{ signal: 'refusal', action: null, code: 'failed' }, 'The host has not recorded failed again.'],
  ])('says of %o that it is over, not what was wrong', (subject, expected) => {
    expect(message(news(open(subject), 'cleared'), news(open(subject, TWO), 'cleared'))).toBe(
      `✅ Fixed\n• *Juno*, *Remy*: ${expected}`,
    );
  });

  it('keeps what is over apart from what is new', () => {
    expect(message(news(open(mailbox), 'cleared'), news(open(signedOut)))).toBe(
      [
        `<${OPERATOR}> ❌ New`,
        '• *Juno*: WhatsApp is signed out.',
        `  \`gws-ea whatsapp link --id ${ONE}\``,
        '',
        '✅ Fixed',
        '• *Juno*: “Session mailbox work failed” is no longer failing.',
      ].join('\n'),
    );
  });

  it('puts assistants with the same problem on one line', () => {
    const text = message(news(open(pollError)), news(open(pollError, TWO, 9)));
    expect(text.match(/•/gu)).toHaveLength(1);
    expect(text).toContain('*Juno*, *Remy*: Error: “The inbox poll could not finish”\n');
  });

  it('says what keeps failing, once however many assistants it fails in', () => {
    expect(message(news(open(mailbox)))).toBe(
      [
        `<${OPERATOR}> ❌ New`,
        '• *Juno*: It keeps trying again, and failing: “Session mailbox work failed”',
        `  \`gws-ea logs --session ${SESSION} --id ${ONE}\``,
      ].join('\n'),
    );
    const text = message(news(open(mailbox)), news(open(mailbox, TWO)));
    expect(text.match(/•/gu)).toHaveLength(1);
    expect(text).toContain('*Juno*, *Remy*');
  });

  it('says where an error came from when its text may not be shown', () => {
    const text = message(news(open({ signal: 'error', text: UNLISTED, at: 'src/delivery.ts:41' })));
    expect(text).toContain('Error at src/delivery.ts:41, its text not shown here (4 times)');
  });

  it('keeps the most severe when it would be too long, and counts the rest', () => {
    const warnings = Array.from({ length: 120 }, (_, index) =>
      news(open({ signal: 'warning', text: `A background step was slow ${index}`, at: null })),
    );
    const text = message(...warnings, news(open(signedOut)));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
    expect(text).toContain('WhatsApp is signed out.');
    const kept = text.match(/•/gu)?.length ?? 0;
    expect(text).toContain(`${warnings.length + 1 - kept} more: \`gws-ea alerts\``);
  });

  it('names a time that takes in the last entry, however long ago it was', () => {
    expect(problemCommand(open(pollError, ONE, 1, null))).toEqual([
      'gws-ea',
      'logs',
      '--id',
      ONE,
      '--errors',
      '--since',
      '2026-11-01',
    ]);
  });

  it('only ever names commands gws-ea accepts', () => {
    const problems = [
      ...HEALTH_CONDITIONS.map((condition) => open({ signal: 'health', condition })),
      open(mailbox),
      open(mailbox, ONE, 1, null),
      open(pollError),
      open(pollError, ONE, 1, null),
    ];
    for (const problem of problems) {
      const { definition, options } = parseInvocation(problemCommand(problem).slice(1));
      expect(COMMAND_DEFINITIONS).toContain(definition);
      expect(options.id).toBe(ONE);
    }
  });
});
