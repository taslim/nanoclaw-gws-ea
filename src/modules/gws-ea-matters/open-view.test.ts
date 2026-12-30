import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  root: `/tmp/gws-ea-open-matters-${process.pid}-${Math.random().toString(36).slice(2)}`,
}));

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: fixture.root,
  GROUPS_DIR: `${fixture.root}/groups`,
}));

import { closeDb, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { resolveSession, sessionDir } from '../../session-manager.js';
import '../gws-ea-inbox/index.js';
import '../gws-ea-profile/index.js';
import { addPerson, type Person } from '../gws-ea-people/db.js';
import '../gws-ea-people/index.js';
import { closeMatter, openMatter, type OpenMatterSummary } from './db.js';
import { forgetFromMatters } from './forget.js';
import './index.js';
import {
  createOpenMattersPublisher,
  keepOpenMattersPublished,
  OPEN_MATTERS_NAME,
  renderOpenMattersView,
  type OpenMattersView,
} from './open-view.js';
import { MAIN, mainSession, openClose, seedMain } from './testing/main-conversation.js';

const matter = (id: string, title: string, open_loop: string): OpenMatterSummary => ({
  id,
  title,
  open_loop,
  strands: [],
});

describe('the open-matters list', () => {
  it('names each matter with what it waits on, and a strand with its project', () => {
    const view = renderOpenMattersView([
      {
        ...matter('m-1', "Remy's garden party, May 2027", 'Wants the lake lodge.\nWaiting on rates.'),
        strands: [{ id: 'm-2', title: 'Gift', open_loop: 'Pick one by June.' }],
      },
    ]);
    expect(view.text).toBe(
      'm-1 "Remy\'s garden party, May 2027": Wants the lake lodge. Waiting on rates.\nm-2 "Gift", part of m-1: Pick one by June.',
    );
    expect(view.matters.map(({ id }) => id)).toEqual(['m-1', 'm-2']);
  });

  it('keeps every title before any open loop when they do not all fit', () => {
    const matters = Array.from({ length: 60 }, (_, n) => matter(`m-${n}`, `Title ${n}`, 'x'.repeat(600)));
    const { text } = renderOpenMattersView(matters);
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).toContain('m-59 "Title 59"');
    expect(text.split('\n')[0]).toContain('xxx');
    expect(text.split('\n').at(-1)).toBe('m-59 "Title 59"');
  });

  it('counts the matters it had no room to name, and still tracks them all', () => {
    const matters = Array.from({ length: 200 }, (_, n) => matter(`m-${n}`, `${n} ${'t'.repeat(110)}`, 'Loop.'));
    const view = renderOpenMattersView(matters);
    const lines = view.text.split('\n');
    expect(view.text.length).toBeLessThanOrEqual(8_000);
    expect(lines.at(-1)).toBe(`+${200 - (lines.length - 1)} more; ncl matters list`);
    expect(view.matters).toHaveLength(200);
  });
});

describe('publishing it to main', () => {
  let remy: Person;
  const fileIn = (sessionId: string): string => path.join(sessionDir(MAIN, sessionId), OPEN_MATTERS_NAME);
  const read = (sessionId: string): OpenMattersView => JSON.parse(fs.readFileSync(fileIn(sessionId), 'utf8'));

  beforeEach(async () => {
    fs.rmSync(fixture.root, { recursive: true, force: true });
    await runMigrations(await initTestDb());
    await seedMain('America/Los_Angeles');
    remy = await addPerson({ name: 'Remy Vance', level: 'known', source: 'principal', basis: 'Buyer.' });
  });
  afterEach(async () => {
    await closeDb();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  const open = async (title: string, links: Parameters<typeof openMatter>[0]['links'] = []): Promise<string> =>
    (await openMatter({ title, openLoop: 'Waiting on rates.', links })).matter.id;

  it('follows a matter as it opens, closes, or goes with a forgotten person', async () => {
    const { id: session } = await mainSession();
    const publish = createOpenMattersPublisher();
    // No due date and nothing on the calendar: the coming-days view never shows it.
    const lodge = await open('Lake lodge');
    const kept = await open('Lunch with Remy', [{ kind: 'person', reference: remy.id }]);
    await publish();
    expect(read(session).matters.map(({ id }) => id)).toEqual(expect.arrayContaining([lodge, kept]));

    await closeMatter({ id: lodge, outcome: 'Booked.' });
    await publish();
    expect(read(session).matters.map(({ id }) => id)).toEqual([kept]);

    await forgetFromMatters({ id: remy.id, name: remy.name, handles: [] } as Parameters<typeof forgetFromMatters>[0]);
    await publish();
    expect(read(session)).toEqual({ schema: 1, text: '', matters: [] });
  });

  it('keeps publishing in the background, where the hook in the container reads it', async () => {
    const { id: session } = await mainSession();
    const stop = new AbortController();
    const running = keepOpenMattersPublished(stop.signal);
    try {
      await vi.waitFor(() => expect(fs.existsSync(fileIn(session))).toBe(true));
    } finally {
      stop.abort();
      await running;
    }
    const hook = fs.readFileSync('container/agent-runner/src/week-view/matters-hook.ts', 'utf8');
    expect(hook).toContain(`'/workspace/${path.basename(fileIn(session))}'`);
  });

  it('rewrites nothing unchanged, and still reaches a conversation or an evening close that began since', async () => {
    const { id: first } = await mainSession();
    const publish = createOpenMattersPublisher();
    await open('Lake lodge');
    await publish();
    const written = fs.statSync(fileIn(first)).ino;

    await createMessagingGroup({
      id: 'mg-second',
      channel_type: 'gchat',
      platform_id: 'gchat:spaces/second',
      name: 'Second',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: new Date().toISOString(),
    });
    const second = (await resolveSession(MAIN, 'mg-second', null, 'shared')).session.id;
    const close = (await resolveSession(MAIN, null, 'system:close', 'per-thread')).session.id;
    await openClose('close-1', close);
    await publish();
    expect(fs.statSync(fileIn(first)).ino).toBe(written);
    expect(read(second)).toEqual(read(first));
    expect(read(close)).toEqual(read(first));
  });
});
