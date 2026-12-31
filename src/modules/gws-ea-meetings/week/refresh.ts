import { createHash } from 'node:crypto';

import { mapConcurrentOrThrow } from '../../../gws-ea/concurrency.js';
import { getDb } from '../../../db/connection.js';
import { log } from '../../../log.js';
import { getMainAgentGroupId, getGwsEaProfile, principalRecognizer } from '../../gws-ea-profile/db.js';
import { writeNoteForMain, type NotePiece } from '../../gws-ea-profile/main-note.js';
import {
  isPrincipalCalendar,
  isReadable,
  onOwnCalendarChange,
  type CalendarChange,
} from '../../gws-ea-inbox/calendar-notifications.js';
import { untrustedLine } from '../../gws-ea-inbox/untrusted.js';
import { onManualChange } from '../../gws-ea-manual/changes.js';
import { getManualSections } from '../../gws-ea-manual/db.js';
import { renderManualSections } from '../../gws-ea-manual/front-page.js';
import { onWhereaboutsChange } from '../../gws-ea-whereabouts/changes.js';
import { boundary, dateString, nextDate, parseDate, wallClock } from '../../gws-ea-whereabouts/clock.js';
import { syncDerivedStays, type DerivationWindow } from '../../gws-ea-whereabouts/db.js';
import { deriveLegs } from '../../gws-ea-whereabouts/derive.js';
import { loadTimeline, zoneAt, zoneForDay, type Timeline } from '../../gws-ea-whereabouts/timeline.js';
import type { CalendarEntry, MeetingsCalendarApi } from '../calendar-api.js';
import {
  boundedCalendarMessage,
  loadCalendarWeek,
  readCalendarCopies,
  readCalendarStores,
  withLookTasks,
  renderSingleEvent,
} from '../days.js';
import { checkWeek, presentFinding } from './checker.js';
import { calendarText, digest, inWindow, spanOf, type EventCopy, type Week } from './model.js';
import { settleCalendarChanges, settledCalendarChanges, type PendingCalendarChange } from './pending-changes.js';
import { appliedCalendarWrites, calendarWriteVersion } from './write-log.js';
import { renderWeekView, writeWeekView, type WeekView } from './view.js';

const CALENDAR_CONCURRENCY = 4;
const DAY = 86_400_000;
const INTERVAL = 5_000;
/** After a failed cycle, as long as the booking sweep waits between its runs. */
const RETRY_INTERVAL = 60_000;
const BUSY_REFRESH = 15 * 60_000;
const QUIET_REFRESH = 45 * 60_000;
function dayAfter(day: string, count: number): string {
  let date = parseDate(day);
  for (let i = 0; i < count; i++) date = nextDate(date);
  return dateString(date);
}
function windowFor(day: string, count: number, timeline: Timeline): DerivationWindow {
  const last = dayAfter(day, count - 1);
  return {
    start: boundary(day, zoneForDay(timeline, day) ?? 'UTC', 'start'),
    end: boundary(last, zoneForDay(timeline, last) ?? 'UTC', 'end'),
  };
}
function coalesced(windows: readonly DerivationWindow[]): DerivationWindow[] {
  const result: DerivationWindow[] = [];
  for (const window of [...windows].sort((a, b) => a.start - b.start)) {
    const previous = result[result.length - 1];
    if (previous && window.start <= previous.end)
      result[result.length - 1] = { start: previous.start, end: Math.max(previous.end, window.end) };
    else result.push(window);
  }
  return result;
}

export interface CalendarChangeContext {
  readonly week?: Week;
  readonly timeline?: Timeline;
  /** The copies held before the change, which place the days it left. */
  readonly previous?: readonly EventCopy[];
}

async function changeFacts(
  calendar: MeetingsCalendarApi,
  changes: readonly PendingCalendarChange[],
  at: Date,
  context: CalendarChangeContext,
): Promise<{ readonly text: string; readonly pieces: readonly NotePiece[] }> {
  const changed = (calendarId: string, eventId: string | undefined) =>
    changes.some(({ notice }) => notice.calendarId === calendarId && notice.eventId === eventId);
  const timeline = context.timeline ?? (await loadTimeline());
  const left = (context.previous ?? []).flatMap((copy) =>
    changed(copy.calendarId, copy.event.id) ? (spanOf(copy.event, timeline) ?? []) : [],
  );
  let week = context.week;
  if (!week) {
    const details = await mapConcurrentOrThrow(changes, CALENDAR_CONCURRENCY, ({ notice }) =>
      calendar.getEventDetail(notice.calendarId, notice.eventId),
    );
    const spans = [...left, ...details.flatMap((event) => (event && spanOf(event, timeline)) ?? [])];
    const start = spans.length ? Math.min(...spans.map((span) => span.start)) : at.getTime();
    const end = spans.length ? Math.max(...spans.map((span) => span.end)) : start + DAY;
    week = await loadCalendarWeek(calendar, { start, end: Math.max(start + 1, end), timeline });
  }
  const affected = week.events.filter((e) => changed(e.calendarId, e.id));
  // The days the change left and the days it now holds.
  const touched = week.days
    .filter((day) => {
      const zone = day.zone ?? 'UTC';
      const window = { start: boundary(day.date, zone, 'start'), end: boundary(day.date, zone, 'end') };
      return [...left, ...affected].some((span) => inWindow(span, window));
    })
    .map((day) => day.date);
  const findings = checkWeek(week).filter((f) => f.day !== null && touched.includes(f.day));
  return {
    text: boundedCalendarMessage(
      'Calendar facts:',
      [
        ...affected.map((e) => renderSingleEvent(e, week.days.length)),
        ...(touched.length
          ? [
              `Findings for ${touched.join(', ')}:`,
              ...(findings.length ? findings.map((f) => presentFinding(f, week)) : ['No findings.']),
            ]
          : []),
      ],
      10_000,
    ),
    pieces: changes.map(({ notice }) => ({
      kind: 'event' as const,
      reference: `${notice.calendarId}/${notice.eventId}`,
      ...(notice.change === 'created'
        ? {
            arrival: {
              from: affected.find((e) => e.calendarId === notice.calendarId && e.id === notice.eventId)?.event.organizer
                ?.email,
            },
          }
        : {}),
    })),
  };
}

interface OwnChange {
  readonly calendarId: string;
  readonly eventId: string;
  readonly title?: string;
}

/** Google may send no notice when only a title changes, so a rename is found between two reads. */
async function tellRenames(
  week: Week,
  previous: readonly EventCopy[],
  own: readonly OwnChange[],
  at: Date,
): Promise<void> {
  const renames = new Map<string, { readonly event: Week['events'][number]; readonly text: string }>();
  for (const event of week.events) {
    const before = previous.find((copy) => copy.calendarId === event.calendarId && copy.event.id === event.id)?.event
      .summary;
    const { summary, recurringEventId } = event.event;
    if (!event.assistantWritten || !before || !summary || before === summary) continue;
    const series = recurringEventId ?? event.id;
    if (own.some(({ eventId, title }) => title === summary && (eventId === event.id || eventId === series))) continue;
    // Renaming a series changes each of its meetings.
    renames.set(JSON.stringify([series, before, summary]), {
      event,
      text: `Its title when last read: ${calendarText(before)}\nIts title now: ${calendarText(summary)}`,
    });
  }
  if (!renames.size) return;
  await writeNoteForMain({
    id: `calendar-renamed-${digest([...renames.keys()].sort())}`,
    timestamp: at.toISOString(),
    wake: true,
    text: boundedCalendarMessage(
      "Someone renamed what you put on the calendar, and Google doesn't say who. Unless you did, take it as how the principal wants titles: save the general pattern with `ncl manual set --section style`.",
      [...renames.values()].map(({ text }) => text),
    ),
    pieces: [...renames.values()].map(({ event }) => ({
      kind: 'event',
      reference: `${event.calendarId}/${event.id}`,
    })),
  });
}

export async function flushPendingCalendarChanges(
  calendar: MeetingsCalendarApi,
  at: Date = new Date(),
  context: CalendarChangeContext = {},
): Promise<number> {
  const changes = await settledCalendarChanges(at);
  if (!changes.length) return 0;
  const words: Readonly<Record<CalendarChange, string>> = {
    created: 'created',
    changed: 'changed',
    cancelled: 'cancelled',
    response: 'guest response',
    unknown: 'changed',
  };
  const lines = changes.map(
    ({ notice }) =>
      `- Event ${notice.eventId} on calendar ${untrustedLine(notice.calendarId, 254, 'google_calendar')}: ${words[notice.change]}.`,
  );
  let facts: { readonly text: string; readonly pieces?: readonly NotePiece[] } = { text: 'findings unavailable' };
  /* eslint-disable no-catch-all/no-catch-all -- durable notices deliver even when their findings cannot render */
  try {
    facts = await changeFacts(calendar, changes, at, context);
  } catch (error) {
    log.warn('Calendar notice delivered without findings', { error });
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const head = `Google Calendar reports ${changes.length === 1 ? 'a change' : `${changes.length} changes`}:`;
  const body = [head];
  let length = head.length;
  const entries = [...lines, facts.text];
  for (const line of entries) {
    if (length + line.length + 42 > 12_000) break;
    body.push(line);
    length += 1 + line.length;
  }
  if (body.length - 1 < entries.length) body.push(`${entries.length - body.length + 1} more.`);
  const key = createHash('sha256')
    .update(
      changes
        .flatMap((c) => c.messageIds)
        .sort()
        .join('\n'),
    )
    .digest('hex');
  const result = await writeNoteForMain({
    id: `inbox-calendar-${key}`,
    timestamp: at.toISOString(),
    wake: true,
    text: body.join('\n'),
    pieces:
      facts.pieces ??
      changes.map(({ notice }) => ({ kind: 'event', reference: `${notice.calendarId}/${notice.eventId}` })),
  });
  if (result === 'no-main' || result === 'no-principal') return 0;
  await settleCalendarChanges(changes);
  return changes.length;
}

/** Its own timer and single flight keep a slow Google read outside the matters loop and every message path. */
export function createWeekRefresher(deps: { readonly calendar: () => MeetingsCalendarApi; readonly now?: () => Date }) {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let flight: Promise<void> | undefined;
  type RefreshReason = 'tick' | 'render' | 'placement';
  let pending: RefreshReason = 'tick';
  let forceFull = false;
  let copies: readonly EventCopy[] | undefined;
  let calendars: readonly CalendarEntry[] = [];
  let fullDay: string | undefined;
  let lastFullAt = 0;
  let writeVersion: string | undefined;
  let lastOwners: string | undefined;
  let published: { readonly fingerprint: string; readonly view: WeekView } | undefined;
  const knownWrites = new Set<string>();
  // The assistant's own writes, whose notices no longer arrive, kept until a cycle has read them.
  const ownChanges = new Map<string, OwnChange>();
  const unsubscribe: (() => void)[] = [];
  const now = deps.now ?? (() => new Date());

  async function publish(
    events: readonly EventCopy[],
    timeline: Timeline,
    {
      at,
      asOf,
      version,
      owners,
      idle,
    }: {
      at: Date;
      asOf: string;
      version: string;
      owners: string;
      idle: boolean;
    },
  ) {
    const zone = zoneAt(timeline, at.getTime());
    const today = dateString(wallClock(at.getTime(), zone ?? 'UTC'));
    const { stores, sections } = await getDb().transaction(async () => ({
      stores: await readCalendarStores(),
      sections: await getManualSections(),
    }));
    if (owners !== digest(stores.profile.principal_emails))
      throw new Error('Principal calendars changed during refresh');
    const snapshot = await withLookTasks(stores);
    const fingerprint = digest([snapshot, sections, timeline.version, today, zone, version]);
    if (idle && published?.fingerprint === fingerprint) {
      await writeWeekView(published.view, true);
      return undefined;
    }
    const week = await loadCalendarWeek(deps.calendar(), {
      ...windowFor(today, 8, timeline),
      timeline,
      snapshot,
      eventSnapshot: events,
    });
    const manual = renderManualSections({
      profile: snapshot.profile,
      preferences: snapshot.preferences,
      innerCircle: snapshot.people.filter((person) => person.level === 'inner-circle'),
      timeline,
      whereabouts: timeline,
      sections,
    });
    const view = renderWeekView(week, asOf, manual);
    await writeWeekView(view, view.version === published?.view.version);
    published = { fingerprint, view };
    return week;
  }

  async function readWindow(window: DerivationWindow): Promise<EventCopy[]> {
    const start = new Date(window.start).toISOString();
    const end = new Date(window.end).toISOString();
    const entries = await mapConcurrentOrThrow(calendars, CALENDAR_CONCURRENCY, (calendar) =>
      readCalendarCopies(deps.calendar(), calendar, 'principal', start, end),
    );
    return entries.flatMap((group) => group ?? []);
  }

  async function cycle(reason: RefreshReason): Promise<void> {
    if (!(await getMainAgentGroupId())) return;
    const at = now();
    const previous = copies;
    let current: CalendarChangeContext = {};
    try {
      current = await read(at, reason);
    } catch (error) {
      // The settled notices are told below even so, and only a full read still sees the days they touched.
      forceFull = true;
      throw error;
    } finally {
      await flushPendingCalendarChanges(deps.calendar(), at, { ...current, previous });
    }
  }

  async function read(at: Date, reason: RefreshReason): Promise<CalendarChangeContext> {
    let timeline = await loadTimeline();
    const profile = await getGwsEaProfile();
    const principal = principalRecognizer(profile.principal_emails);
    const owners = digest(profile.principal_emails);
    const today = dateString(wallClock(at.getTime(), zoneAt(timeline, at.getTime()) ?? 'UTC'));
    const full =
      forceFull ||
      copies === undefined ||
      owners !== lastOwners ||
      fullDay !== today ||
      at.getTime() - lastFullAt >= QUIET_REFRESH ||
      (calendars.some((calendar) => calendar.accessRole === 'freeBusyReader') &&
        at.getTime() - lastFullAt >= BUSY_REFRESH);
    const changes = await settledCalendarChanges(at);
    const version = await calendarWriteVersion();
    if (reason !== 'tick' && copies && published && owners === lastOwners) {
      await publish(copies, timeline, { at, asOf: published.view.asOf, version, owners, idle: false });
    }
    const writes = version !== writeVersion ? await appliedCalendarWrites() : [];
    const own = new Map(ownChanges);
    const windows: DerivationWindow[] = [];
    const affected = (bounds: DerivationWindow | undefined) => {
      if (!bounds || !Number.isFinite(bounds.start) || !Number.isFinite(bounds.end) || bounds.end < bounds.start)
        return;
      const lastInstant = Math.max(bounds.start, bounds.end - 1);
      const first = dateString(wallClock(bounds.start, zoneAt(timeline, bounds.start) ?? 'UTC'));
      const last = dateString(wallClock(lastInstant, zoneAt(timeline, lastInstant) ?? 'UTC'));
      windows.push(windowFor(first, Math.round((Date.parse(last) - Date.parse(first)) / DAY) + 1, timeline));
    };
    if (full) {
      calendars = (await deps.calendar().listCalendars()).filter((calendar) =>
        isPrincipalCalendar(calendar, principal),
      );
      if (!calendars.length) throw new Error('No principal calendars are available to refresh');
      windows.push(windowFor(today, 60, timeline));
    } else {
      const details = new Map<string, { calendarId: string; eventId: string }>();
      for (const { calendarId, eventId } of [...changes.map(({ notice }) => notice), ...own.values()]) {
        const calendar = calendars.find((entry) => entry.id === calendarId);
        if (!calendar || !isReadable(calendar)) continue;
        const held = copies?.find((copy) => copy.calendarId === calendarId && copy.event.id === eventId)?.event;
        affected(held && spanOf(held, timeline));
        for (const leg of timeline.legs.filter((leg) => leg.sourceEventId === eventId))
          affected({ start: leg.departure, end: leg.arrival });
        details.set(`${calendarId}\0${eventId}`, { calendarId, eventId });
      }
      for (const write of writes)
        if (!knownWrites.has(write.requestId)) {
          if (write.refreshScope === 'series') windows.push(windowFor(today, 60, timeline));
          affected(write.before ? spanOf(write.before, timeline) : undefined);
          affected({ start: Date.parse(write.affectedStart), end: Date.parse(write.affectedEnd) });
          if (calendars.some((calendar) => calendar.id === write.calendarId && isReadable(calendar))) {
            details.set(`${write.calendarId}\0${write.eventId}`, write);
          }
        }
      const current = await mapConcurrentOrThrow(
        [...details.values()],
        CALENDAR_CONCURRENCY,
        ({ calendarId, eventId }) => deps.calendar().getEventDetail(calendarId, eventId),
      );
      for (const event of current) affected(event && spanOf(event, timeline));
      if (reason === 'placement') windows.push(windowFor(today, 8, timeline));
    }
    let updated = copies ?? [];
    const reads = coalesced(windows);
    for (const window of reads) {
      const events = await readWindow(window);
      updated = [
        ...updated.filter((copy) => {
          const bounds = spanOf(copy.event, timeline);
          return bounds !== undefined && !inWindow(bounds, window);
        }),
        ...events,
      ];
    }
    if (full)
      updated = updated.filter((copy) => {
        const bounds = spanOf(copy.event, timeline);
        return bounds !== undefined && inWindow(bounds, windows[0]);
      });
    if (reads.length) {
      const sourceWeek = await loadCalendarWeek(deps.calendar(), {
        start: Math.min(...reads.map((window) => window.start)),
        end: Math.max(...reads.map((window) => window.end)),
        timeline,
        eventSnapshot: updated,
      });
      const legs = deriveLegs(
        sourceWeek.events.map((event) => ({
          ...event.event,
          id: event.id,
          principalDeclined: event.event.attendees?.some(
            (attendee) => principal.has(attendee.email) && attendee.responseStatus === 'declined',
          ),
        })),
      );
      for (const window of reads)
        await syncDerivedStays(
          profile.principal_emails,
          legs.filter((leg) => leg.departure < window.end && leg.arrival > window.start),
          window,
        );
      timeline = await loadTimeline();
    }
    const currentDay = dateString(wallClock(at.getTime(), zoneAt(timeline, at.getTime()) ?? 'UTC'));
    const asOf = full ? at.toISOString() : (published?.view.asOf ?? at.toISOString());
    const week = await publish(updated, timeline, {
      at,
      asOf,
      version,
      owners,
      idle: !full && !reads.length && !changes.length,
    });
    const noteWeek =
      reads.length && week
        ? await loadCalendarWeek(deps.calendar(), {
            start: Math.min(week.now, ...reads.map((window) => window.start)),
            end: Math.max(windowFor(currentDay, 8, timeline).end, ...reads.map((window) => window.end)),
            timeline,
            eventSnapshot: updated,
          })
        : week;
    // Before the old titles go, so a note that fails is written by the next cycle.
    if (noteWeek && copies) await tellRenames(noteWeek, copies, [...own.values(), ...ownChanges.values()], at);
    copies = updated;
    for (const [key, change] of own) if (ownChanges.get(key) === change) ownChanges.delete(key);
    if (full) {
      forceFull = false;
      lastOwners = owners;
      fullDay = currentDay;
      lastFullAt = at.getTime();
    }
    for (const write of writes) knownWrites.add(write.requestId);
    writeVersion = version;
    return { week: noteWeek, timeline };
  }

  function refresh(options: { readonly placementChanged?: boolean; readonly render?: boolean } = {}): Promise<void> {
    if (options.placementChanged) pending = 'placement';
    else if (options.render && pending === 'tick') pending = 'render';
    if (flight) return flight;
    function claim(): RefreshReason {
      const reason = pending;
      pending = 'tick';
      return reason;
    }
    flight = (async () => {
      try {
        do {
          await cycle(claim());
        } while (pending !== 'tick');
      } finally {
        flight = undefined;
      }
    })();
    return flight;
  }
  function schedule(delay = INTERVAL): void {
    if (!running) return;
    timer = setTimeout(() => {
      void refresh().then(
        () => schedule(),
        (error: unknown) => {
          log.warn('Coming-days refresh failed; the previous view remains', { error });
          schedule(RETRY_INTERVAL);
        },
      );
    }, delay);
    timer.unref();
  }
  return {
    refresh,
    async start(): Promise<void> {
      if (running) return;
      running = true;
      unsubscribe.push(
        onOwnCalendarChange((calendarId, eventId, title) => {
          const key = `${calendarId}\0${eventId}`;
          ownChanges.set(key, { calendarId, eventId, title: title ?? ownChanges.get(key)?.title });
        }),
        // A saved Manual or whereabouts edit answers at once; its view follows on its own.
        onManualChange(() => {
          void refresh({ render: true }).catch((error: unknown) =>
            log.warn('The Manual was saved; its calendar reread is unavailable', { error }),
          );
        }),
        onWhereaboutsChange((change) => {
          if (change.kind !== 'derived')
            void refresh({
              render: true,
              placementChanged:
                change.kind === 'stay' ||
                change.kind === 'base' ||
                change.kind === 'rhythm' ||
                change.kind === 'place' ||
                change.kind === 'dismissal',
            }).catch((error: unknown) =>
              log.warn('The whereabouts edit was saved; its calendar reread is unavailable', { error }),
            );
        }),
      );
      await refresh().then(
        () => schedule(),
        (error: unknown) => {
          schedule(RETRY_INTERVAL);
          throw error;
        },
      );
    },
    async stop(): Promise<void> {
      running = false;
      clearTimeout(timer);
      for (const remove of unsubscribe.splice(0)) remove();
      await flight;
    },
  };
}
