import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forgetDelivered } from './state.js';

const SESSION = 'provider-a';
let root: string;
let file: string;

function publish(matters: Readonly<Record<string, string>>, text = Object.values(matters).join('\n')) {
  const entries = Object.entries(matters).map(([id, line]) => ({ id, text: line }));
  fs.writeFileSync(file, JSON.stringify({ schema: 1, text, matters: entries }));
}
function run(event: 'SessionStart' | 'UserPromptSubmit', source?: string): string {
  const answer = spawnSync(
    process.execPath,
    [path.join(import.meta.dir, 'matters-hook.ts'), file, path.join(root, 'state')],
    {
      input: JSON.stringify({ hook_event_name: event, source, session_id: SESSION }),
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(answer.status).toBe(0);
  return answer.stdout;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'matters-hook-'));
  file = path.join(root, 'open-matters.json');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const LODGE = 'm-1 "Lake lodge": Waiting on rates.';
const LUNCH = 'm-2 "Lunch with Remy": Offer Tuesday.';

describe('the open-matters hook', () => {
  it('gives the whole list to a new context and a compacted one, and nothing while it is unchanged', () => {
    publish({ 'm-1': LODGE, 'm-2': LUNCH });
    for (const source of ['startup', 'clear', 'compact']) {
      const started = run('SessionStart', source);
      expect(started).toContain(LODGE);
      expect(started).toContain(LUNCH);
      expect(run('UserPromptSubmit')).toBe('');
    }
    expect(run('SessionStart', 'resume')).toBe('');
  });

  it('gives a conversation that resumes from before the list existed the whole list', () => {
    publish({ 'm-1': LODGE });
    expect(run('SessionStart', 'resume')).toContain(LODGE);
  });

  it('then tells only what changed, naming a matter that left by its id alone', () => {
    publish({ 'm-1': LODGE, 'm-2': LUNCH });
    run('SessionStart', 'startup');
    publish({ 'm-1': 'm-1 "Lake lodge": Rates came.', 'm-3': 'm-3 "Visa": Book a slot.' });
    expect(run('UserPromptSubmit')).toBe(
      'Open matters changed:\nm-1 "Lake lodge": Rates came.\nm-3 "Visa": Book a slot.\nm-2: no longer open\n',
    );
    expect(run('UserPromptSubmit')).toBe('');
  });

  it('never reads a matter the list had no room for as closed', () => {
    publish({ 'm-1': LODGE, 'm-2': LUNCH }, `${LODGE}\n+1 more; ncl matters list`);
    expect(run('SessionStart', 'startup')).toContain('+1 more; ncl matters list');
    expect(run('UserPromptSubmit')).toBe('');
  });

  it('bounds a burst of changes, and gives the rest on the turns that follow', () => {
    publish({});
    expect(run('SessionStart', 'startup')).toBe('Open matters: none.\n');
    publish(Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`m-${n}`, `m-${n} ${'x'.repeat(200)}`])));
    const told: string[] = [];
    for (let turn = run('UserPromptSubmit'); turn; turn = run('UserPromptSubmit')) {
      expect(turn.length).toBeLessThan(4_200);
      told.push(...(turn.match(/^m-\d+/gmu) ?? []));
      if (told.length < 60) expect(turn).toEndWith(`+${60 - told.length} more changes; ncl matters list\n`);
    }
    expect(told).toEqual(Array.from({ length: 60 }, (_, n) => `m-${n}`));
  });

  it.each(['missing', 'corrupt'])('says a %s list is unavailable, and gives it whole once it is back', (kind) => {
    publish({ 'm-1': LODGE });
    run('SessionStart', 'startup');
    if (kind === 'missing') fs.rmSync(file);
    else fs.writeFileSync(file, '{');
    expect(run('UserPromptSubmit')).toBe('Open matters unavailable; use ncl matters list\n');
    publish({ 'm-1': LODGE });
    expect(run('UserPromptSubmit')).toContain(LODGE);
  });

  it('gives the list again after a rewind dropped the turns that carried it', () => {
    publish({ 'm-1': LODGE });
    run('SessionStart', 'startup');
    forgetDelivered(SESSION, path.join(root, 'state'));
    expect(run('SessionStart', 'resume')).toContain(LODGE);
  });
});
