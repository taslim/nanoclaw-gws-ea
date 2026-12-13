import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Matter } from '../../gws-ea-matters/db.js';
import { buildWeek } from './model.js';
import { event, input, timeline } from './testing/fixture.js';
import { renderWeekView } from './view.js';

function openMatter(id: string, links: Matter['links'], overrides: Partial<Matter> = {}): Matter {
  return {
    id,
    title: `Matter ${id}`,
    open_loop: 'Follow up',
    parent_id: null,
    open: true,
    outcome: null,
    look_task_id: null,
    due_at: null,
    needs_minutes: null,
    place: null,
    deferrals: 0,
    open_loop_changed_at: '2026-10-01T00:00:00.000Z',
    links,
    strands: [],
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    closed_at: null,
    ...overrides,
  };
}

describe('the session week view', () => {
  it('renders eight local days, working hours, kept time, moves and findings within its budget', () => {
    const week = buildWeek(
      input([event('call', '2026-10-05T16:00Z', '2026-10-05T17:00Z', { summary: 'Remy Vance', location: 'Office' })], {
        dayCount: 8,
      }),
    );
    const view = renderWeekView(week, '2026-10-05T07:00:00.000Z', ['Current Manual']);
    expect(view.days).toHaveLength(8);
    expect(view.text.length).toBeLessThanOrEqual(8_000);
    expect(view.text).toContain('America/Los_Angeles');
    expect(view.text).toContain('Working hours');
    expect(view.text).toContain('Remy Vance');
    expect(view.manual).toEqual(['Current Manual']);
  });
  it('versions an unchanged week identically, so the real hook sends an empty diff', () => {
    const week = buildWeek(
      input(
        [
          event('call', '2026-10-05T16:00Z', '2026-10-05T17:00Z', {
            summary: 'Remy Vance',
            location: 'Brussels office',
            attendees: [{ email: 'remy@vance.example' }],
          }),
        ],
        { dayCount: 8 },
      ),
    );
    const asOf = new Date().toISOString();
    const first = renderWeekView(week, asOf, ['Profile\nMorgan Ellery']);
    const second = renderWeekView(week, asOf, ['Profile\nMorgan Ellery']);
    expect(second.text).not.toBe(first.text);
    expect(second.version).toBe(first.version);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'week-view-diff-'));
    try {
      const file = path.join(root, 'week-view.json');
      const hook = (event: string, view: typeof first) => {
        fs.writeFileSync(file, JSON.stringify(view));
        return execFileSync(
          'bun',
          [
            path.resolve('container/agent-runner/src/week-view/hook.ts'),
            file,
            path.join(root, 'state'),
            path.join(root, 'CLAUDE.md'),
          ],
          {
            input: JSON.stringify({ hook_event_name: event, source: 'startup', session_id: 'provider-a' }),
            encoding: 'utf8',
          },
        );
      };
      expect(hook('SessionStart', first)).toContain('Remy Vance');
      expect(hook('UserPromptSubmit', second)).toMatch(/^Now: [^\n]+\n$/u);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('keeps view.text under 8 KB with +N more while bounding tracked view.days well under 1 MiB', () => {
    const week = buildWeek(
      input(
        Array.from({ length: 600 }, (_, index) => {
          const day = 5 + (index % 8);
          const hour = 8 + Math.floor(index / 60);
          const minute = index % 60;
          const start = `2026-10-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;
          const end = `2026-10-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:30Z`;
          return event(`calendar-${index}`, start, end, {
            summary: `Remy Vance ${index} ${'planning '.repeat(25)}`,
            location: `Office ${'Brussels '.repeat(25)}`,
            description: 'Detailed calendar notes '.repeat(500),
          });
        }),
        { dayCount: 8 },
      ),
    );
    const view = renderWeekView(week, '2026-10-05T07:00:00.000Z', ['Current Manual '.repeat(400)]);
    const bytes = JSON.stringify(view);
    expect(view.text.length).toBeLessThanOrEqual(8_000);
    expect(view.text).toMatch(/\+\d+ more; use days/u);
    expect(bytes.length).toBeLessThan(1_048_576);
    expect(JSON.stringify(view.days).length).toBeLessThanOrEqual(160_000);
    const { homeZone, base, places, rhythm, stays, legs } = timeline;
    expect(view.timeline).toEqual({ homeZone, base, places, rhythm, stays, legs });
    expect(view.days).toHaveLength(8);
    const entries = view.days.flatMap((day) => day.entries);
    expect(entries.length).toBeGreaterThan(20);
    expect(entries.some((entry) => entry.id === 'more' || /^\+\d+ more; use days$/u.test(entry.text))).toBe(false);
    expect(bytes.match(/<<<EXTERNAL_UNTRUSTED_CONTENT/gu)?.length).toBe(
      bytes.match(/<<<END_EXTERNAL_UNTRUSTED_CONTENT/gu)?.length,
    );
  });
  it('prioritizes matter-linked and readable events across the week ahead of freeBusyOnly blocks without demoting literal Busy titles', () => {
    const busyBlocks = Array.from({ length: 30 }, (_, index) => ({
      ...event(
        `busy-${index}`,
        `2026-10-05T${String(14 + Math.floor(index / 6)).padStart(2, '0')}:${String((index % 6) * 10).padStart(2, '0')}:00Z`,
        `2026-10-05T${String(14 + Math.floor(index / 6)).padStart(2, '0')}:${String((index % 6) * 10 + 5).padStart(2, '0')}:00Z`,
        { summary: 'Busy (details unavailable)' },
      ),
      freeBusyOnly: true,
    }));
    const literalBusy = event('literal-busy', '2026-10-05T15:00:00Z', '2026-10-05T15:30:00Z', {
      summary: 'Busy (details unavailable)',
    });
    const matterPrimary = event('matter-primary', '2026-10-05T23:00:00Z', '2026-10-05T23:30:00Z', {
      summary: 'Late matter dinner',
      iCalUID: 'matter-folded-uid',
    });
    const matterSecondary = {
      ...event('matter-secondary', '2026-10-05T23:00:00Z', '2026-10-05T23:30:00Z', {
        summary: 'Late matter dinner',
        iCalUID: 'matter-folded-uid',
      }),
      calendarId: 'Work@Ellery.Example',
    };
    const daySixReadable = event('day-six', '2026-10-11T17:00:00Z', '2026-10-11T18:00:00Z', {
      summary: 'Sunday readable lunch',
    });

    const week = buildWeek(
      input([...busyBlocks, literalBusy, matterPrimary, matterSecondary, daySixReadable], {
        dayCount: 8,
        matters: [
          {
            matter: openMatter('m-undated', [
              {
                kind: 'event',
                reference: 'work@ellery.example/matter-secondary',
                handler: null,
                linked_at: '2026-10-01T00:00:00.000Z',
              },
            ]),
            checkInAt: null,
          },
        ],
      }),
    );
    const view = renderWeekView(week, '2026-10-05T07:00:00.000Z', []);
    expect(view.text.length).toBeLessThanOrEqual(8_000);
    expect(view.text).toContain('Late matter dinner');
    expect(view.text).toContain('Sunday readable lunch');
    expect(view.text).toContain('event literal-busy on calendar');
    // Matter-linked event appears before non-matter readable event on the same day.
    expect(view.text.indexOf('Late matter dinner')).toBeLessThan(view.text.indexOf('event literal-busy on calendar'));
    // Busy blocks on day 0 are truncated before readable events on day 6.
    expect(view.text).toMatch(/\+\d+ more; use days/u);
  });
  it('tracks off-screen events in view.days so deletions and edits diff cleanly without false removals when events shift off-screen', () => {
    const asOf = new Date().toISOString();
    const baseEvents = Array.from({ length: 24 }, (_, index) => {
      const hour = 15 + Math.floor(index / 4);
      const minute = (index % 4) * 15;
      const start = `2026-10-05T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;
      const end = `2026-10-05T${String(hour).padStart(2, '0')}:${String(minute + 10).padStart(2, '0')}:00Z`;
      return event(`slot-${String(index).padStart(2, '0')}`, start, end, {
        summary: `Long meeting ${index} ${'agenda '.repeat(22)}`,
      });
    });

    const first = renderWeekView(buildWeek(input(baseEvents, { dayCount: 8 })), asOf, ['Profile\nMorgan Ellery']);
    expect(first.text).toMatch(/\+\d+ more; use days/u);
    expect(first.text).not.toContain('slot-23');
    expect(first.days[0].entries.some((e) => e.id.includes('slot-23'))).toBe(true);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'week-view-offscreen-'));
    try {
      const file = path.join(root, 'week-view.json');
      const hook = (eventName: string, view: typeof first) => {
        fs.writeFileSync(file, JSON.stringify(view));
        return execFileSync(
          'bun',
          [
            path.resolve('container/agent-runner/src/week-view/hook.ts'),
            file,
            path.join(root, 'state'),
            path.join(root, 'CLAUDE.md'),
          ],
          {
            input: JSON.stringify({ hook_event_name: eventName, source: 'startup', session_id: 'provider-b' }),
            encoding: 'utf8',
          },
        );
      };

      hook('SessionStart', first);

      // Add a new early event that pushes an untouched visible event off-screen in view.text.
      const addedEvents = [
        event('urgent-early', '2026-10-05T14:30:00Z', '2026-10-05T14:45:00Z', {
          summary: `Urgent early sync ${'details '.repeat(22)}`,
        }),
        ...baseEvents,
      ];
      const withAdded = renderWeekView(buildWeek(input(addedEvents, { dayCount: 8 })), asOf, [
        'Profile\nMorgan Ellery',
      ]);
      expect(withAdded.version).not.toBe(first.version);
      const addDiff = hook('UserPromptSubmit', withAdded);
      expect(addDiff).toContain('Urgent early sync');
      expect(addDiff).not.toContain('no longer shown:');

      // Edit off-screen slot-23.
      const editedEvents = addedEvents.map((item) =>
        item.event.id === 'slot-23'
          ? { ...item, event: { ...item.event, summary: 'Off-screen evening dinner updated' } }
          : item,
      );
      const withEdited = renderWeekView(buildWeek(input(editedEvents, { dayCount: 8 })), asOf, [
        'Profile\nMorgan Ellery',
      ]);
      expect(withEdited.version).not.toBe(withAdded.version);
      const editDiff = hook('UserPromptSubmit', withEdited);
      expect(editDiff).toContain('Off-screen evening dinner updated');
      expect(editDiff).not.toContain('no longer shown:');

      // Delete off-screen slot-23.
      const deletedEvents = editedEvents.filter((item) => item.event.id !== 'slot-23');
      const withDeleted = renderWeekView(buildWeek(input(deletedEvents, { dayCount: 8 })), asOf, [
        'Profile\nMorgan Ellery',
      ]);
      expect(withDeleted.version).not.toBe(withEdited.version);
      const deleteDiff = hook('UserPromptSubmit', withDeleted);
      expect(deleteDiff).toContain('2026-10-05: no longer shown:');
      expect(deleteDiff).toContain('Off-screen evening dinner updated');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('guarantees every entry shown in text is also tracked in days even when entries exhaust tracked budget', () => {
    const denseEvents = Array.from({ length: 160 }, (_, index) => {
      const day = 5 + (index % 8);
      const hour = 8 + Math.floor(index / 16);
      const summary =
        index < 150
          ? `Long event ${index} ${'details '.repeat(35)}with quotes "escaped"`.slice(0, 260)
          : `Tiny ${index}`;
      return {
        calendarId: 'morgan@ellery.example',
        owner: 'principal' as const,
        event: {
          id: `dense-${index}`,
          status: 'confirmed',
          summary,
          start: { dateTime: `2026-10-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00-07:00` },
          end: { dateTime: `2026-10-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:30:00-07:00` },
        },
      };
    });

    const view = renderWeekView(buildWeek(input(denseEvents, { dayCount: 8 })), '2026-10-05T15:00:00.000Z', []);
    const trackedJoined = view.days.flatMap((day) => day.entries.map((entry) => entry.text)).join('\n');
    const shownTitles = [...view.text.matchAll(/(?:Long event \d+|Tiny \d+)/gu)].map((match) => match[0]);
    expect(shownTitles.length).toBeGreaterThan(0);
    for (const title of shownTitles) {
      expect(trackedJoined).toContain(title);
    }
  });
});
