import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { forgetDelivered, type ViewEntry } from './state.js';

let root: string;
let file: string;
let doc: string;
const now = Date.parse('2026-10-05T21:30:00Z');
const PROFILE = 'Profile\nMorgan Ellery';
const PRIORITIES = 'Priorities (Oct 5)\nFinish the board deck';
const entry = (id: string, text: string, version = text): ViewEntry => ({ id, text, version });
function view(
  version = 'first',
  entries: readonly ViewEntry[] = [entry('e', 'Remy Vance at 09:00')],
  manual: readonly string[] = [PROFILE, PRIORITIES],
) {
  return {
    schema: 1,
    version,
    asOf: new Date(now).toISOString(),
    text: 'Eight coming days',
    manual,
    days: [
      { date: '2026-10-05', header: 'Monday', version: 'monday', entries },
      {
        date: '2026-10-06',
        header: 'Tuesday',
        version: 'tuesday',
        entries: [entry('kept', 'Unchanged protected morning')],
      },
    ],
    timeline: {
      homeZone: 'America/Los_Angeles',
      base: { home_place_id: null },
      places: [],
      rhythm: [],
      legs: [],
      stays: [{ ids: ['new'], zone: 'Europe/Brussels', start: now - 2_000, end: null, certainty: 'certain' }],
    },
  };
}
function run(event: string, source?: string) {
  return spawnSync(
    process.execPath,
    [
      '--preload',
      path.join(root, 'clock.ts'),
      path.join(import.meta.dir, 'hook.ts'),
      file,
      path.join(root, 'state'),
      doc,
    ],
    {
      input: JSON.stringify({ hook_event_name: event, source, session_id: 'provider-a' }),
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'week-hook-'));
  file = path.join(root, 'view.json');
  doc = path.join(root, 'CLAUDE.md');
  fs.writeFileSync(doc, `# Character\n\nWarm.\n\n# Principal Manual\n\n${PROFILE}\n\n${PRIORITIES}\n`);
  fs.writeFileSync(path.join(root, 'clock.ts'), `Date.now = () => ${now};`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
describe('the native week hooks', () => {
  it('prints the full view at startup without the Manual its project document holds, suppressing an unchanged resume', () => {
    fs.writeFileSync(file, JSON.stringify(view()));
    const startup = run('SessionStart', 'startup').stdout;
    expect(startup).toContain('Eight coming days');
    expect(startup).not.toContain('Principal Manual');
    expect(startup).not.toContain('Finish the board deck');
    expect(run('SessionStart', 'resume').stdout).toBe('');
  });
  it('prints the view and edited Manual sections again when the resume dropped the turn that carried them', () => {
    const edited = 'Priorities (Oct 5)\nLook back edited these priorities';
    fs.writeFileSync(file, JSON.stringify(view('first', undefined, [PROFILE, edited])));
    run('SessionStart', 'startup');
    forgetDelivered('provider-a', path.join(root, 'state'));
    const resume = run('SessionStart', 'resume').stdout;
    expect(resume).toContain('Eight coming days');
    expect(resume).toContain(edited);
  });
  it('prints only Manual sections edited since composition, again after a compaction, and none twice in a turn', () => {
    const edited = 'Priorities (Oct 5)\nLook back edited these priorities';
    fs.writeFileSync(file, JSON.stringify(view('first', undefined, [PROFILE, edited])));
    const startup = run('SessionStart', 'startup').stdout;
    expect(startup).toContain(`Principal Manual sections changed (current text)\n${edited}`);
    expect(startup).not.toContain('Morgan Ellery');
    expect(run('UserPromptSubmit').stdout).not.toContain('Principal Manual');
    const compact = run('SessionStart', 'compact').stdout;
    expect(compact).toContain(edited);
    expect(compact).not.toContain('Morgan Ellery');
    const narrative = 'Who the principal is (Oct 5)\nMorgan builds furniture.';
    fs.writeFileSync(file, JSON.stringify(view('second', undefined, [PROFILE, edited, narrative])));
    const resume = run('SessionStart', 'resume').stdout;
    expect(resume).toContain(narrative);
    expect(resume).not.toContain('Look back edited');
  });
  it('prints nothing for entries whose text changed only in its untrusted wrapper ids', () => {
    const wrapped = (id: string) =>
      `<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>\nSource: google_calendar\n---\nRemy Vance\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`;
    fs.writeFileSync(file, JSON.stringify(view('first', [entry('e', wrapped('aaaa'), 'same')])));
    run('SessionStart', 'startup');
    fs.writeFileSync(file, JSON.stringify(view('second', [entry('e', wrapped('bbbb'), 'same')])));
    expect(run('UserPromptSubmit').stdout).toBe(
      'Now: 2026-10-05 23:30 (Europe/Brussels; night; default night 22:00–07:00)\n',
    );
  });
  it('carries the changed day on approval and browser-report turns and sees a seconds-old Brussels stay', () => {
    fs.writeFileSync(file, JSON.stringify(view()));
    run('SessionStart', 'startup');
    fs.writeFileSync(
      file,
      JSON.stringify(view('second', [entry('e', 'Juno Hale at 10:00'), entry('finding', 'Overlap: 10:00')])),
    );
    const approval = run('UserPromptSubmit');
    expect(approval.status).toBe(0);
    expect(approval.stdout).toContain('2026-10-05');
    expect(approval.stdout).toContain('Juno Hale at 10:00');
    expect(approval.stdout).toContain('Overlap: 10:00');
    expect(approval.stdout).not.toContain('Eight coming days');
    expect(approval.stdout).not.toContain('Unchanged protected morning');
    expect(approval.stdout).not.toContain('2026-10-06');
    expect(approval.stdout).toContain('23:30');
    expect(approval.stdout).toContain('Europe/Brussels');
    expect(approval.stdout).toContain('(Europe/Brussels; night; default night 22:00–07:00)');
    fs.writeFileSync(file, JSON.stringify(view('third', [entry('e', 'Browser report changed the next event')])));
    expect(run('UserPromptSubmit').stdout).toContain('Browser report changed the next event');
  });
  it('bounds a burst of thirty changes with an exact remaining count', () => {
    fs.writeFileSync(file, JSON.stringify(view()));
    run('SessionStart', 'startup');
    fs.writeFileSync(
      file,
      JSON.stringify(
        view(
          'burst',
          Array.from({ length: 30 }, (_, n) => entry(String(n), `${n}: ${'x'.repeat(250)}`)),
        ),
      ),
    );
    const text = run('UserPromptSubmit').stdout;
    expect(text.length).toBeLessThanOrEqual(4_500);
    expect(text).toMatch(/\+\d+ more\n$/u);
    const printed = text.split('\n').filter((line) => /^2026-10-05:/u.test(line)).length;
    expect(text).toEndWith(`+${31 - printed} more\n`);
  });
  it('says an entry that left the view is no longer shown, since a busy day can push it past the budget', () => {
    fs.writeFileSync(file, JSON.stringify(view()));
    run('SessionStart', 'startup');
    fs.writeFileSync(file, JSON.stringify(view('second', [entry('more', '+1 more; use days')])));
    const text = run('UserPromptSubmit').stdout;
    expect(text).toContain('2026-10-05: no longer shown: Remy Vance at 09:00');
    expect(text).toContain('2026-10-05: +1 more; use days');
  });
  it('names a matter that left by its id alone, as its title may name someone forgotten', () => {
    fs.writeFileSync(file, JSON.stringify(view('first', [entry('matter:m-1', 'Matter m-1: Remy flight')])));
    run('SessionStart', 'startup');
    fs.writeFileSync(file, JSON.stringify(view('second', [])));
    expect(run('UserPromptSubmit').stdout).toContain('2026-10-05: no longer shown: Matter m-1\n');
  });
  it.each([600, 6_000])('delivers a complete %i-character Manual update even during a calendar burst', (length) => {
    fs.writeFileSync(file, JSON.stringify(view()));
    run('SessionStart', 'startup');
    const manual = `New priorities: ${'m'.repeat(length)}\nThe final principle is present.`;
    fs.writeFileSync(
      file,
      JSON.stringify(
        view(
          'changed',
          Array.from({ length: 30 }, (_, n) => entry(String(n), `${n}: ${'x'.repeat(250)}`)),
          [PROFILE, manual],
        ),
      ),
    );
    const answer = run('UserPromptSubmit');
    expect(answer.status).toBe(0);
    expect(answer.stdout).toContain(`Principal Manual sections changed (current text)\n${manual}`);
    expect(answer.stdout).not.toContain('Morgan Ellery');
    expect(answer.stdout.length).toBeLessThanOrEqual(10_000);
    expect(run('UserPromptSubmit').stdout).not.toContain('New priorities:');
    expect(run('SessionStart', 'resume').stdout).toBe('');
  });
  it('keeps the Manual whole and the days short of the size Claude Code cuts, never inside an entry', () => {
    const wrapped = (n: number) => `<<<BLOCK ${n}>>> ${'x'.repeat(300)} <<<END ${n}>>>`;
    const full = view(
      'full',
      Array.from({ length: 24 }, (_, n) => entry(String(n), wrapped(n))),
      [PROFILE, `Priorities (Oct 5)\n${'m'.repeat(7_900)}`],
    );
    fs.writeFileSync(file, JSON.stringify({ ...full, text: 'd'.repeat(8_000) }));
    const { stdout } = run('SessionStart', 'startup');
    expect(stdout.length).toBeLessThanOrEqual(10_000);
    expect(stdout).toContain('m'.repeat(7_900));
    expect(stdout).toContain(wrapped(0));
    expect(stdout.match(/<<<BLOCK/gu)).toHaveLength(stdout.match(/<<<END/gu)?.length ?? 0);
    expect(stdout).toContain('More that day and after: use days');
  });
  it.each(['missing', 'corrupt'])('fails open in one line for a %s view', (kind) => {
    if (kind === 'corrupt') fs.writeFileSync(file, '{');
    const answer = run('UserPromptSubmit');
    expect(answer.status).toBe(0);
    expect(answer.stdout).toMatch(/^view as of .+ unavailable; use days\n$/u);
  });
  it('treats a view older than 2 hours as unavailable while preserving Now and one-shot Manual updates', () => {
    const edited = 'Priorities (Oct 5)\nUpdated while calendar refresh stalled';
    const staleAt = new Date(now - (2 * 60 + 1) * 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...view('stale', undefined, [PROFILE, edited]), asOf: staleAt }));

    const startup = run('SessionStart', 'startup');
    expect(startup.status).toBe(0);
    expect(startup.stdout).toContain('Now: 2026-10-05 23:30 (Europe/Brussels; night; default night 22:00–07:00)');
    expect(startup.stdout).toMatch(/view as of .+ unavailable; use days/u);
    expect(startup.stdout).toContain(`Principal Manual sections changed (current text)\n${edited}`);
    expect(startup.stdout).not.toContain('Eight coming days');

    // Next stale UserPromptSubmit repeats Now + stale warning, but does not repeat the already-delivered Manual edit.
    const nextPrompt = run('UserPromptSubmit');
    expect(nextPrompt.status).toBe(0);
    expect(nextPrompt.stdout).toContain('Now: 2026-10-05 23:30 (Europe/Brussels; night; default night 22:00–07:00)');
    expect(nextPrompt.stdout).toMatch(/view as of .+ unavailable; use days/u);
    expect(nextPrompt.stdout).not.toContain('Principal Manual');

    // SessionStart(resume) must not suppress the stale warning.
    const resume = run('SessionStart', 'resume');
    expect(resume.status).toBe(0);
    expect(resume.stdout).toContain('Now: 2026-10-05 23:30 (Europe/Brussels; night; default night 22:00–07:00)');
    expect(resume.stdout).toMatch(/view as of .+ unavailable; use days/u);

    // When a fresh view later arrives after a stale startup (previous.days empty), UserPromptSubmit emits the full view.
    const freshAt = new Date(now - 60_000).toISOString();
    const freshView = {
      ...view('fresh', [entry('e', 'Remy Vance at 09:00')], [PROFILE, edited]),
      asOf: freshAt,
      text: 'Full eight-day recovery view',
    };
    fs.writeFileSync(file, JSON.stringify(freshView));
    const recovered = run('UserPromptSubmit');
    expect(recovered.status).toBe(0);
    expect(recovered.stdout).toContain('Coming days (as of ');
    expect(recovered.stdout).toContain('Full eight-day recovery view');
    expect(recovered.stdout).not.toContain('unavailable; use days');
  });
  it('warns on SessionStart(resume) when a previously fresh delivered view becomes stale', () => {
    const freshAt = new Date(now - 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...view('first'), asOf: freshAt }));
    expect(run('SessionStart', 'startup').stdout).toContain('Eight coming days');
    expect(run('SessionStart', 'resume').stdout).toBe('');

    // Advance the view's asOf past 2 hours (simulating 2h+1m elapsed with the same snapshot content).
    const staleAt = new Date(now - (2 * 60 + 1) * 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...view('first'), asOf: staleAt }));
    const resumeStale = run('SessionStart', 'resume');
    expect(resumeStale.status).toBe(0);
    expect(resumeStale.stdout).toContain('Now: 2026-10-05 23:30 (Europe/Brussels; night; default night 22:00–07:00)');
    expect(resumeStale.stdout).toMatch(/view as of .+ unavailable; use days/u);

    const recoveredAt = new Date(now - 30_000).toISOString();
    fs.writeFileSync(
      file,
      JSON.stringify({ ...view('second', [entry('e', '10:00 Changed call')]), asOf: recoveredAt }),
    );
    const promptAfterRecovery = run('UserPromptSubmit');
    expect(promptAfterRecovery.status).toBe(0);
    expect(promptAfterRecovery.stdout).toContain('10:00 Changed call');
    expect(promptAfterRecovery.stdout).not.toContain('Coming days (as of ');
  });
  it('renders normally when asOf is 1 hour 59 minutes old', () => {
    const almostStale = new Date(now - (2 * 60 - 1) * 60_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...view('ok'), asOf: almostStale }));
    const startup = run('SessionStart', 'startup');
    expect(startup.status).toBe(0);
    expect(startup.stdout).toContain('Coming days (as of ');
    expect(startup.stdout).toContain('Eight coming days');
    expect(startup.stdout).not.toContain('unavailable; use days');
  });
});
