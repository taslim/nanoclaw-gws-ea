import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { composeGroupProjectDoc } from '../../project-doc-compose.js';
import { getRequiredProjectDocSections } from '../../project-doc-sections.js';
import type { AgentGroup } from '../../types.js';
import '../gws-ea-profile/index.js';
import '../gws-ea-preferences/index.js';
import '../gws-ea-people/index.js';
import '../gws-ea-privacy/index.js';
import '../gws-ea-whereabouts/index.js';
import { addPerson } from '../gws-ea-people/db.js';
import { setSchedulingPreference } from '../gws-ea-preferences/db.js';
import { addPlace, setBase, setRhythm, setPlacePair } from '../gws-ea-whereabouts/db.js';
import {
  HOUSE_STYLE_MAX_CHARS,
  MANUAL_KEYS,
  PRINCIPLES_BUDGET_CHARS,
  manualSectionBudget,
  setManualSection,
} from './db.js';
import { loadManualFrontPage, MANUAL_FRONT_PAGE_BUDGET_CHARS } from './front-page.js';
import './index.js';

const group = (id: string): AgentGroup => ({
  id,
  name: id,
  folder: id,
  agent_provider: null,
  created_at: '2026-10-28T00:00:00Z',
});
const main = group('ag-main');
let base: string;
beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-doc-'));
  await runMigrations(await initTestDb());
  for (const id of ['ag-main', 'ag-other', 'ag-email', 'ag-browser', 'ag-chat']) await createAgentGroup(group(id));
  await getDb().run(
    "UPDATE gws_ea_profile SET assistant_first_name='Juno', principal_first_name='Morgan', principal_last_name='Ellery', main_agent_group_id='ag-main', external_email_agent_group_id='ag-email', browser_agent_group_id='ag-browser', external_chat_agent_group_id='ag-chat', principal_timezone='America/Los_Angeles' WHERE singleton=1",
  );
});
afterEach(async () => {
  await closeDb();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('Manual front page', () => {
  it('renders only for main, after the character, on every fresh composition without reading agent memory', async () => {
    await setManualSection('priorities', 'Protect a family evening.');
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      for (let spawn = 0; spawn < 2; spawn += 1) {
        const target = path.join(base, String(spawn));
        await composeGroupProjectDoc(main, target, { fileName: 'CLAUDE.md' });
        const document = fs.readFileSync(path.join(target, 'CLAUDE.md'), 'utf8');
        expect(document).toContain('Protect a family evening.');
        expect(document.indexOf('# Assistant Character')).toBeLessThan(document.indexOf('# Principal Manual'));
      }
      expect(reads.mock.calls.some(([file]) => String(file).includes('/memory/'))).toBe(false);
    } finally {
      reads.mockRestore();
    }
    for (const id of ['ag-other', 'ag-email', 'ag-browser', 'ag-chat'])
      expect((await getRequiredProjectDocSections(group(id))).map((section) => section.name)).not.toContain(
        'Principal Manual',
      );
  });

  it('gives the house style whole to main and to every agent that writes to people, and no other section to them', async () => {
    await createAgentGroup(group('ag-job'));
    await getDb().exec('CREATE TABLE gws_ea_job_agents (agent_group_id TEXT PRIMARY KEY, state TEXT NOT NULL)');
    await getDb().run('INSERT INTO gws_ea_job_agents VALUES (?, ?)', 'ag-job', 'active');
    const style = 'Title one-on-ones by first names: Remy / Mo - Lunch.'.padEnd(HOUSE_STYLE_MAX_CHARS, '.');
    await setManualSection('style', style);
    await setManualSection('principles', 'Evenings are for family.');
    expect(await loadManualFrontPage()).toContain(style);
    for (const id of ['ag-email', 'ag-chat', 'ag-job']) {
      const sections = await getRequiredProjectDocSections(group(id));
      expect(sections.find((section) => section.name === 'House Style')?.body, id).toContain(style);
      expect(JSON.stringify(sections), id).not.toContain('Evenings are for family.');
    }
    for (const id of ['ag-other', 'ag-browser', 'ag-main'])
      expect((await getRequiredProjectDocSections(group(id))).map((section) => section.name)).not.toContain(
        'House Style',
      );
  });

  it('shows the start of over-long principles, whole rules only, and says how much it leaves out', async () => {
    const rule = 'Protect the evenings and say why when you cannot. ';
    for (const text of [rule.repeat(100), `${rule.trim()}\n`.repeat(100)]) {
      await setManualSection('principles', text);
      const page = await loadManualFrontPage();
      const shown = page.split('Principles (')[1]!.split('\n[')[0]!.split('\n').slice(1).join('\n');
      expect(shown.length).toBeGreaterThan(PRINCIPLES_BUDGET_CHARS - rule.length - 1);
      expect(text.startsWith(shown)).toBe(true);
      expect(shown.endsWith('when you cannot.')).toBe(true);
      expect(page).toContain(
        `[${text.length - shown.length} more characters are not shown. Read them with \`ncl manual get --section principles\` before you save this section, or they are lost.]`,
      );
    }
    await setManualSection('principles', `Lunch is at noon.\nBook evenings ${'x'.repeat(PRINCIPLES_BUDGET_CHARS)}`);
    const page = await loadManualFrontPage();
    expect(page).toContain('Lunch is at noon.');
    expect(page).not.toContain('Book evenings');
    const calls = 'Take calls after 6 p.m. Friday only in an emergency. ';
    for (const cut of [20, 25, 30]) {
      await setManualSection('principles', `${'x'.repeat(PRINCIPLES_BUDGET_CHARS - cut - 1)}. ${calls.repeat(2)}`);
      expect(await loadManualFrontPage(), String(cut)).not.toContain('Take calls');
    }
  });

  it('never shows part of what the principal authorized', async () => {
    await setManualSection('authority', 'Book dinners up to $200. '.repeat(100));
    const page = await loadManualFrontPage();
    expect(page).toContain('Granted authority: read `ncl manual get --section authority`');
    expect(page).not.toContain('Book dinners');
  });

  it('shows one durable gap line until home, commute days and trip source have recorded answers', async () => {
    const empty = await loadManualFrontPage();
    expect(empty.match(/^Whereabouts gaps:/gmu)).toHaveLength(1);
    expect(empty).toContain('home base not set');
    expect(empty).toContain('commute days not set');
    expect(empty).toContain('Trips: no source yet');
    await addPlace({ id: 'home', label: 'Home', locality: 'Berkeley' });
    await setBase({ placeId: 'home', tripSource: 'none' });
    await setRhythm({ weekdays: [] });
    expect(await loadManualFrontPage()).not.toContain('Whereabouts gaps:');
    expect(await loadManualFrontPage()).toContain('Commute days: none');
  });

  it('reads each fact from its native store and bounds the result with 100 saved places', async () => {
    await addPlace({ id: 'home', label: 'Home', locality: 'Berkeley' });
    await addPlace({ id: 'office', label: 'Office', locality: 'Oakland', zone: 'America/Los_Angeles' });
    await setBase({ placeId: 'home', tripSource: 'forwarded confirmations' });
    await setRhythm({ weekdays: ['mon', 'wed'], placeId: 'office', start: '09:00', end: '17:00' });
    await setPlacePair({ fromPlaceId: 'home', toPlaceId: 'office', mode: 'rail', minutes: 25, source: 'learned' });
    for (let id = 0; id < 98; id += 1)
      await addPlace({ id: `saved-${id}`, label: `Saved ${id}`, locality: 'Berkeley', zone: 'America/Los_Angeles' });
    await setSchedulingPreference({
      kind: 'buffer',
      meetingKind: 'default',
      minutes: 15,
      source: 'principal',
      basis: 'Room to think.',
    });
    await addPerson({ name: 'Remy Vance', level: 'inner-circle', source: 'principal', basis: 'Sibling.' });
    await setManualSection('narrative', 'Morgan builds products.');
    let rendered = await loadManualFrontPage();
    for (const fact of [
      'Morgan Ellery',
      'Berkeley',
      'Office',
      'mon',
      'wed',
      '25 minutes',
      '15 minutes',
      'Remy Vance',
      'Morgan builds products.',
      '98 other saved places',
    ])
      expect(rendered, fact).toContain(fact);
    expect(rendered.length).toBeLessThanOrEqual(MANUAL_FRONT_PAGE_BUDGET_CHARS);
    await getDb().run(
      "UPDATE gws_ea_profile SET principal_timezone='Europe/London', principal_pronouns='she/her' WHERE singleton=1",
    );
    rendered = await loadManualFrontPage();
    expect(rendered).toContain('Pronouns: she/her');
    expect(rendered).toContain('Home time zone: Europe/London');
    expect(rendered).not.toContain('Home time zone: America/Los_Angeles');
    for (const key of MANUAL_KEYS) await setManualSection(key, 'x'.repeat(manualSectionBudget(key)));
    expect((await loadManualFrontPage()).length).toBeLessThanOrEqual(MANUAL_FRONT_PAGE_BUDGET_CHARS);
    await setManualSection('narrative', 'A complete life account. '.repeat(1000));
    expect((await loadManualFrontPage()).length).toBeLessThanOrEqual(MANUAL_FRONT_PAGE_BUDGET_CHARS);
  });
});

it('includes planning preferences from their native store instead of claiming none are recorded', async () => {
  const basis = { source: 'principal' as const, basis: 'Recorded correction.' };
  await setSchedulingPreference({
    kind: 'meal-window',
    meal: 'lunch',
    weekdays: ['mon'],
    start: '14:00',
    end: '15:00',
    minutes: 30,
    ...basis,
  });
  await setSchedulingPreference({ kind: 'back-to-back', minutes: 120, breakMinutes: 10, ...basis });
  await setSchedulingPreference({ kind: 'ignored-events', prefix: 'csdnshold', ...basis });
  const page = await loadManualFrontPage();
  expect(page).toContain('lunch');
  expect(page).toContain('14:00-15:00');
  expect(page).toContain('120 minutes');
  expect(page).toContain('csdnshold');
  expect(page).not.toContain('None recorded. Read `ncl preferences get`');
});
