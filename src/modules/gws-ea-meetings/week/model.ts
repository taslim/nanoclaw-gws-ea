import { createHash } from 'node:crypto';

import { log } from '../../../log.js';
import { untrustedLine } from '../../gws-ea-inbox/untrusted.js';
import type { Matter } from '../../gws-ea-matters/db.js';
import { resolveMatterDueAt } from '../../gws-ea-matters/planning.js';
import type { PersonSummary, PersonLevel } from '../../gws-ea-people/db.js';
import type { SchedulingPreferenceValues, Weekday } from '../../gws-ea-preferences/db.js';
import type { PrincipalRecognizer } from '../../gws-ea-profile/db.js';
import {
  boundary,
  dateString,
  nextDate,
  parseDate,
  wallClock,
  zonedInstant,
  zonedIso,
} from '../../gws-ea-whereabouts/clock.js';
import { whereaboutsAt, zoneAt, zoneForDay, type Timeline } from '../../gws-ea-whereabouts/timeline.js';
import { TAG_ROLE } from '../calendar-actions.js';
import type { DetailedEvent } from '../calendar-api.js';
import { blocksTime, eventSpan, isPrincipalAttendee, schedulingRules, type Span } from '../slots.js';
import { resolvePlace, travelBetween, type ResolvedPlace, type TravelFact } from './places.js';

/** Exact private-property names shared by readers and calendar writers. */
export const WEEK_TAGS = {
  parentEvent: 'gws_ea_parent_event',
  parentCalendar: 'gws_ea_parent_calendar',
  parentStart: 'gws_ea_parent_start',
  blockKind: 'gws_ea_block_kind',
  matter: 'gws_ea_matter_id',
  assistantWritten: 'gws_ea_assistant_written',
} as const;
export interface EventCopy {
  readonly calendarId: string;
  readonly event: DetailedEvent;
  readonly owner: 'principal' | 'assistant';
  readonly freeBusyOnly?: boolean;
}
export interface MatterInput {
  readonly matter: Matter;
  readonly checkInAt: string | null;
}
export interface MeetingHistory {
  readonly identity: string;
  readonly meetings: number;
  readonly last_meeting: string | null;
}
export interface WeekInput {
  /** Where the days shown start. */
  readonly now: number;
  /** When it was read, which tells a meeting still ahead from one that is over; the start when left out. */
  readonly readAt?: number;
  readonly timeline: Timeline;
  readonly events: readonly EventCopy[];
  readonly principal: PrincipalRecognizer;
  readonly principalNames: readonly string[];
  readonly preferences: SchedulingPreferenceValues;
  readonly matters: readonly MatterInput[];
  readonly people: readonly PersonSummary[];
  /** Loaded only for a shaping answer, never by the view refresher. A person absent from it is unknown, not zero meetings. */
  readonly history?: readonly MeetingHistory[];
  readonly privateValues?: Readonly<Record<string, string>>;
  readonly dayCount?: number;
}
export interface InvolvedPerson {
  readonly identity: string;
  readonly name: string | null;
  readonly personId: string | null;
  readonly hasPeopleRecord: boolean;
  readonly level: PersonLevel | 'unknown';
  readonly meetings: number | null;
  readonly lastMeeting: string | null;
  readonly response: string | null;
}
export interface Involvement {
  readonly guests: readonly InvolvedPerson[];
  readonly named: readonly InvolvedPerson[];
  readonly linked: readonly InvolvedPerson[];
}
/** Host-only facts. Use presentWeek/presentFinding before passing any part to a model. */
export interface WeekEvent extends Span {
  readonly key: string;
  readonly id: string;
  readonly calendarId: string;
  readonly event: DetailedEvent;
  readonly copies: readonly EventCopy[];
  readonly copiesDisagree: boolean;
  readonly day: string;
  readonly lastDay: string;
  readonly zone: string | null;
  readonly workingHoursZone: string | null;
  readonly allDay: boolean;
  readonly busy: boolean;
  readonly place: ResolvedPlace;
  readonly assistantWritten: boolean;
  readonly principalRole: 'organizer' | 'guest' | 'neither';
  readonly ownerOrganizes: boolean;
  readonly involvement: Involvement;
  readonly freeBusyOnly?: boolean;
  readonly linkedToOpenMatter?: boolean;
}
export interface WeekMatter {
  readonly id: string;
  readonly matter: Matter;
  readonly due: number | null;
  readonly day: string | null;
  readonly checkIn: number | null;
  readonly involvement: Involvement;
}
export interface Move extends TravelFact {
  readonly from: ResolvedPlace;
  readonly to: ResolvedPlace;
  readonly eventKey: string;
  readonly previousEventKey: string | null;
  readonly availableMinutes: number | null;
  readonly reserved: boolean;
}
export interface WeekDay {
  readonly date: string;
  readonly weekday: Weekday;
  readonly zone: string | null;
  readonly locality: string | null;
  readonly events: readonly WeekEvent[];
  readonly matters: readonly WeekMatter[];
  readonly moves: readonly Move[];
}
export interface Week {
  readonly cancelledEventKeys: readonly string[];
  readonly now: number;
  readonly readAt: number;
  readonly timeline: Timeline;
  readonly preferences: SchedulingPreferenceValues;
  readonly events: readonly WeekEvent[];
  /** The open matters on these days, and any that hold one of these events whenever they come up next. */
  readonly matters: readonly WeekMatter[];
  readonly days: readonly WeekDay[];
  readonly homeUnknown: boolean;
  readonly principalAddresses: readonly string[];
}
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const timeKey = (time: DetailedEvent['start']): string =>
  time?.date ?? String(time?.dateTime ? Date.parse(time.dateTime) : '');
export const originalKey = (copy: EventCopy): string => {
  const event = copy.event;
  const identity = event.iCalUID ?? `${copy.calendarId}/${event.id ?? digest(event)}`;
  const occurrence = event.originalStartTime ?? (event.recurringEventId ? event.start : undefined);
  return occurrence ? `${identity}|${timeKey(occurrence)}` : identity;
};
const weekdays: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const weekdayOf = (date: string): Weekday => weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()];
export const calendarText = (text: string, limit = 200): string => untrustedLine(text, limit, 'google_calendar');
const normalized = (text: string): string => text.normalize('NFKC').toLowerCase();
const HOME_NOT_SET = 'home not set';

/** The event's span on the timeline's clock, or undefined when Google gave no readable time. An instant ends at its start. */
export function spanOf(event: DetailedEvent, timeline: Timeline): Span | undefined {
  const start = Date.parse(event.start?.dateTime ?? '');
  const zone = event.start?.date
    ? zoneForDay(timeline, event.start.date)
    : Number.isFinite(start)
      ? zoneAt(timeline, start)
      : null;
  const span = eventSpan(event, zone ?? event.start?.timeZone ?? 'UTC');
  return span && Number.isFinite(span.start) && Number.isFinite(span.end) && span.end >= span.start ? span : undefined;
}
/** Whether the span holds any of the window; an instant belongs to the window holding its start. */
export function inWindow(span: Span, window: Span): boolean {
  return (
    span.start < window.end && (span.end > window.start || (span.end === span.start && span.start >= window.start))
  );
}

const letterOrNumber = /[\p{L}\p{N}]/u;
function mentions(text: string, key: string): boolean {
  for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
    const before = text[at - 1] ?? ' ';
    const after = text[at + key.length] ?? ' ';
    if (!letterOrNumber.test(before) && !letterOrNumber.test(after)) return true;
  }
  return false;
}

function indexPeople(input: WeekInput) {
  const firstNames = input.people.map((person) => normalized(person.name.split(/\s+/u)[0]));
  const counts = new Map<string, number>();
  for (const first of firstNames) counts.set(first, 1 + (counts.get(first) ?? 0));
  const principalNames = new Set(input.principalNames.map(normalized));
  const byId = new Map<string, PersonSummary>();
  const byIdentity = new Map<string, PersonSummary>();
  const candidates: { person: PersonSummary; keys: string[] }[] = [];
  for (const [index, person] of input.people.entries()) {
    byId.set(person.id, person);
    for (const identity of person.identities) {
      const key = normalized(identity);
      if (!byIdentity.has(key)) byIdentity.set(key, person);
    }
    const name = normalized(person.name);
    if (
      principalNames.has(name) ||
      person.identities.some((i) => i.startsWith('email:') && input.principal.has(i.slice(6)))
    )
      continue;
    const first = firstNames[index];
    const keys = [
      name,
      ...(counts.get(first) === 1 && first !== name ? [first] : []),
      ...person.identities.map((i) => normalized(i.slice(i.indexOf(':') + 1))),
    ];
    candidates.push({ person, keys: keys.filter(Boolean) });
  }
  function fact(identity: string, name: string | null, response: string | null = null): InvolvedPerson {
    const person = byId.get(identity) ?? byIdentity.get(normalized(identity));
    const keys = input.history ? new Set([identity, ...(person?.identities ?? [])].map(normalized)) : undefined;
    const stats = keys && input.history?.find((s) => keys.has(normalized(s.identity)));
    return {
      identity,
      name: name ?? person?.name ?? null,
      personId: person?.id ?? null,
      hasPeopleRecord: person !== undefined,
      level: person?.level ?? 'unknown',
      meetings: stats?.meetings ?? null,
      lastMeeting: stats?.last_meeting ?? null,
      response,
    };
  }
  function involvement(event: DetailedEvent): Involvement {
    const guests = (event.attendees ?? [])
      .filter(
        (a) =>
          !a.resource &&
          !a.email?.endsWith('@resource.calendar.google.com') &&
          !isPrincipalAttendee(a, input.principal),
      )
      .map((a) => fact(`email:${a.email ?? ''}`, a.displayName ?? null, a.responseStatus ?? null));
    if (
      event.organizer?.email &&
      event.organizer.self !== true &&
      !input.principal.has(event.organizer.email) &&
      !guests.some((g) => g.identity === `email:${event.organizer?.email}`)
    )
      guests.push(fact(`email:${event.organizer.email}`, null));
    const text = normalized(`${event.summary ?? ''}\n${event.description ?? ''}`);
    const attending = new Set(guests.map((guest) => guest.personId));
    const named: InvolvedPerson[] = [];
    for (const { person, keys } of candidates) {
      for (const key of keys) {
        if (!mentions(text, key)) continue;
        if (!attending.has(person.id)) named.push(fact(person.identities[0] ?? person.id, person.name));
        break;
      }
    }
    return { guests, named, linked: [] };
  }
  return { byId, fact, involvement };
}
function comparable(copy: EventCopy): string {
  const e = copy.event;
  return digest([
    timeKey(e.start),
    timeKey(e.end),
    e.summary,
    e.location,
    e.description,
    (e.attendees ?? []).map((a) => a.email).sort(),
  ]);
}
export function eventClock(event: DetailedEvent, span: Span, timeline: Timeline) {
  const where = whereaboutsAt(timeline, span.start);
  const zone = where.zone;
  const day = event.start?.date ?? dateString(wallClock(span.start, zone ?? 'UTC'));
  const lastDay =
    event.start?.date && event.end?.date && event.end.date > event.start.date
      ? dateString(wallClock(Date.parse(`${event.end.date}T00:00:00Z`) - 1, 'UTC'))
      : day;
  return { day, lastDay, zone, workingHoursZone: where.workingHoursZone, allDay: event.start?.date !== undefined };
}
function eventFrom(
  copies: readonly EventCopy[],
  input: WeekInput,
  openMatterEventRefs: ReadonlySet<string>,
  people: ReturnType<typeof indexPeople>,
  windows: readonly (Span & { readonly date: string })[],
): WeekEvent | undefined {
  const copy =
    copies.length === 1
      ? copies[0]
      : [...copies].sort(
          (a, b) =>
            Number(b.owner === 'principal') - Number(a.owner === 'principal') ||
            Number(Boolean(a.freeBusyOnly)) - Number(Boolean(b.freeBusyOnly)) ||
            a.calendarId.localeCompare(b.calendarId) ||
            (a.event.id ?? '').localeCompare(b.event.id ?? ''),
        )[0];
  const event = copy.event;
  const span = spanOf(event, input.timeline);
  if (!span) {
    log.warn('Calendar event left out: Google gave no readable time', {
      calendarId: copy.calendarId,
      eventId: event.id,
    });
    return undefined;
  }
  const clock = eventClock(event, span, input.timeline);
  const visible = clock.allDay
    ? clock.day <= windows[windows.length - 1].date && clock.lastDay >= windows[0].date
    : windows.some((window) => inWindow(span, window));
  if (!visible) return undefined;
  const id = event.id ?? digest([copy.calendarId, event]);
  const principalOrganizes =
    input.principal.has(event.organizer?.email) || (copy.owner === 'principal' && event.organizer?.self === true);
  return {
    ...span,
    key: `${copy.calendarId}/${id}`,
    id,
    calendarId: copy.calendarId,
    event,
    copies,
    copiesDisagree: copies.length > 1 && new Set(copies.map(comparable)).size > 1,
    ...clock,
    busy:
      span.end > span.start &&
      (copy.owner === 'principal' ||
        principalOrganizes ||
        (event.attendees ?? []).some((a) => isPrincipalAttendee(a, input.principal))) &&
      blocksTime(event, input.principal),
    place: resolvePlace(event.location, input.timeline, input.privateValues),
    assistantWritten:
      (copy.owner === 'assistant' && event.creator?.self === true) ||
      event.tags?.[WEEK_TAGS.assistantWritten] === 'true' ||
      event.tags?.[TAG_ROLE] === 'booking',
    principalRole: principalOrganizes
      ? 'organizer'
      : copy.owner === 'principal' || (event.attendees ?? []).some((a) => isPrincipalAttendee(a, input.principal))
        ? 'guest'
        : 'neither',
    ownerOrganizes:
      copy.owner === 'principal'
        ? principalOrganizes
        : event.organizer?.self === true || event.organizer?.email === copy.calendarId,
    involvement: people.involvement(event),
    freeBusyOnly: copies.every((c) => c.freeBusyOnly === true),
    linkedToOpenMatter: copies.some(
      (c) =>
        Boolean(c.event.tags?.[WEEK_TAGS.matter]) ||
        (c.event.id !== undefined && openMatterEventRefs.has(`${c.calendarId.toLowerCase()}/${c.event.id}`)),
    ),
  };
}
/** Any folded copy counts: a matter may hold the event on another of the principal's calendars. */
export function linksEvent(matter: Matter, e: WeekEvent): boolean {
  return e.copies.some(
    (copy) =>
      copy.event.tags?.[WEEK_TAGS.matter] === matter.id ||
      matter.links.some((l) => l.kind === 'event' && l.reference === `${copy.calendarId}/${copy.event.id}`),
  );
}
function linked(block: WeekEvent, parent: WeekEvent): boolean {
  const tags = block.event.tags;
  return (
    tags?.[WEEK_TAGS.parentEvent] === parent.id &&
    (!tags[WEEK_TAGS.parentCalendar] || tags[WEEK_TAGS.parentCalendar] === parent.calendarId)
  );
}
export function linkedBlocks(events: readonly WeekEvent[], parent: WeekEvent, kind?: string): WeekEvent[] {
  return events.filter(
    (e) => linked(e, parent) && (kind === undefined || e.event.tags?.[WEEK_TAGS.blockKind] === kind) && e.busy,
  );
}
/** An event already under way when the range starts gives an origin for the next move, never a move of its own. */
function movesFor(events: readonly WeekEvent[], firstDate: string, input: WeekInput): Move[] {
  const result: Move[] = [];
  let previous: WeekEvent | undefined;
  for (const event of events.filter(
    (e) =>
      e.busy &&
      !e.allDay &&
      (e.place.kind === 'known' || e.place.kind === 'unknown') &&
      !e.event.tags?.[WEEK_TAGS.blockKind],
  )) {
    const where = whereaboutsAt(input.timeline, event.start);
    const eventDate = wallClock(event.start, event.zone ?? 'UTC');
    const homeZone = input.timeline.homeZone;
    const rhythm =
      !where.stay && !where.leg && homeZone
        ? input.timeline.rhythm
            .filter(
              (r) =>
                r.weekday === weekdayOf(dateString(eventDate)) &&
                zonedInstant(eventDate, r.end_minute, homeZone) <= event.start,
            )
            .sort((a, b) => b.end_minute - a.end_minute)[0]
        : undefined;
    const rhythmEnd =
      rhythm && input.timeline.homeZone ? zonedInstant(eventDate, rhythm.end_minute, input.timeline.homeZone) : null;
    const saved = input.timeline.places.find((p) => p.id === (rhythm?.place_id ?? where.placeId));
    const from =
      previous && previous.end <= event.start
        ? previous.place
        : saved
          ? resolvePlace(saved.id, input.timeline, input.privateValues)
          : {
              kind: 'unknown' as const,
              id: null,
              label: where.locality ?? (where.stay ? where.zoneLabel : HOME_NOT_SET),
              locality: where.locality,
              home: where.stay === null,
            };
    if (event.day >= firstDate && (from.id === null || from.id !== event.place.id)) {
      const travel = travelBetween(from, event.place, event.id, input.timeline);
      const lower = previous?.end ?? rhythmEnd ?? Number.NEGATIVE_INFINITY;
      const minutes = travel.minutes;
      const reserved =
        minutes !== null &&
        linkedBlocks(events, event, 'travel').some(
          (b) => b.start >= lower && b.end <= event.start && b.end - b.start >= minutes * 60000,
        );
      result.push({
        from,
        to: event.place,
        eventKey: event.key,
        previousEventKey: previous?.key ?? null,
        availableMinutes: Number.isFinite(lower) ? Math.max(0, (event.start - lower) / 60000) : null,
        ...travel,
        reserved,
      });
    }
    previous = event;
  }
  return result;
}
/** One caller supplies one timeline and native store snapshots; no clock or IO is read here. */
export function buildWeek(input: WeekInput): Week {
  const count = input.dayCount ?? 8;
  if (!Number.isInteger(count) || count < 1) throw new Error('A week needs a positive whole day count');
  const first = dateString(wallClock(input.now, zoneAt(input.timeline, input.now) ?? 'UTC'));
  const dates: string[] = [];
  let cursor = parseDate(first);
  for (let i = 0; i < count; i++) {
    dates.push(dateString(cursor));
    cursor = nextDate(cursor);
  }
  const groups = new Map<string, EventCopy[]>();
  const prefixes = input.preferences.ignored_events.map((p) => p.prefix);
  for (const copy of input.events) {
    if (copy.event.status === 'cancelled' || prefixes.some((p) => copy.event.id?.startsWith(p))) continue;
    const key = originalKey(copy);
    groups.set(key, [...(groups.get(key) ?? []), copy]);
  }
  const windows = dates.map((date) => {
    const zone = zoneForDay(input.timeline, date) ?? 'UTC';
    return { date, start: boundary(date, zone, 'start'), end: boundary(date, zone, 'end') };
  });
  const firstDate = dates[0];
  const lastDate = dates[dates.length - 1];
  const openMatterEventRefs = new Set(
    input.matters
      .filter((m) => m.matter.open)
      .flatMap((m) => m.matter.links)
      .filter((l) => l.kind === 'event')
      .map((l) => {
        const slash = l.reference.indexOf('/');
        return slash > 0 ? `${l.reference.slice(0, slash).toLowerCase()}${l.reference.slice(slash)}` : l.reference;
      }),
  );
  const people = indexPeople(input);
  const events = [...groups.values()]
    .flatMap((c) => eventFrom(c, input, openMatterEventRefs, people, windows) ?? [])
    .sort((a, b) => a.start - b.start || a.key.localeCompare(b.key));
  const matters: WeekMatter[] = input.matters
    .filter((m) => m.matter.open)
    .map(({ matter, checkInAt }) => {
      const due = matter.due_at ? (resolveMatterDueAt(matter.due_at, input.timeline)?.instant ?? null) : null;
      const checkIn = checkInAt ? Date.parse(checkInAt) : null;
      const day =
        matter.due_at && /^\d{4}-\d{2}-\d{2}$/u.test(matter.due_at)
          ? matter.due_at
          : due === null
            ? checkIn === null
              ? null
              : dateString(wallClock(checkIn, zoneAt(input.timeline, checkIn) ?? 'UTC'))
            : dateString(wallClock(due, zoneAt(input.timeline, due) ?? 'UTC'));
      const linked = matter.links
        .filter((l) => l.kind === 'person')
        .map((l) => {
          const p = people.byId.get(l.reference);
          return people.fact(p?.identities[0] ?? l.reference, p?.name ?? null);
        });
      return {
        id: matter.id,
        matter,
        due,
        day,
        checkIn,
        involvement: { guests: [], named: [], linked },
      };
    });
  const days = dates.map((date) => {
    const zone = zoneForDay(input.timeline, date);
    const start = zonedInstant(parseDate(date), 0, zone ?? 'UTC');
    const where = whereaboutsAt(input.timeline, start);
    // A timed event already running when the range starts sits on its first day, so it shows exactly once.
    const onDay = events.filter((e) =>
      e.allDay
        ? e.day <= date && date <= e.lastDay
        : (e.day < firstDate ? firstDate : e.day > lastDate ? lastDate : e.day) === date,
    );
    return {
      date,
      weekday: weekdayOf(date),
      zone,
      locality: where.locality,
      events: onDay,
      matters: matters.filter(
        (m) =>
          m.day === date ||
          (m.checkIn !== null && dateString(wallClock(m.checkIn, zoneAt(input.timeline, m.checkIn) ?? 'UTC')) === date),
      ),
      moves: movesFor(onDay, firstDate, input),
    };
  });
  return {
    cancelledEventKeys: input.events
      .filter((copy) => copy.event.status === 'cancelled' && copy.event.id !== undefined)
      .map((copy) => `${copy.calendarId}/${copy.event.id}`),
    principalAddresses: input.principal.listed,
    now: input.now,
    readAt: input.readAt ?? input.now,
    timeline: input.timeline,
    preferences: input.preferences,
    events,
    matters: matters.filter(
      (m) => days.some((d) => d.matters.includes(m)) || events.some((e) => linksEvent(m.matter, e)),
    ),
    days,
    homeUnknown: input.timeline.base.home_place_id === null,
  };
}

/** Text the host recorded (saved places, stays main recorded, zones) reads plainly; any other place text came from a calendar. */
export function placeText(text: string, timeline: Timeline): string {
  const recorded =
    text === HOME_NOT_SET ||
    text === timeline.homeZone ||
    timeline.places.some((p) => p.label === text || p.locality === text) ||
    timeline.stays.some((s) => s.sourceEventIds.length === 0 && s.locality === text) ||
    timeline.legs.some((l) => l.departureZone === text);
  return recorded ? text : calendarText(text);
}
export type DisplayEvent = Pick<
  WeekEvent,
  'event' | 'key' | 'id' | 'calendarId' | 'start' | 'end' | 'zone' | 'allDay' | 'day' | 'lastDay' | 'copies'
>;
/** The event's own conference, so its link is read from the event rather than recalled from another one. */
function conferenceLine(conference: DetailedEvent['conference']): string | null {
  if (conference === undefined) return null;
  switch (conference.status) {
    case 'pending':
      return 'Video call: Google is still creating its link';
    case 'failure':
      return 'Video call: Google could not create its link';
    case 'success': {
      if (conference.uri !== undefined) return `Video call: ${calendarText(conference.uri)}`;
      const entry = conference.entryPoints[0];
      return entry === undefined ? null : `Conference: ${entry.entryPointType} ${calendarText(entry.uri)}`;
    }
    default: {
      const unreachable: never = conference.status;
      throw new Error(`Unknown conference status ${String(unreachable)}`);
    }
  }
}
export function presentedEvent(e: DisplayEvent) {
  const event = e.event;
  return {
    key: e.key,
    id: e.id,
    calendarId: e.calendarId,
    start: e.zone ? zonedIso(e.start, e.zone) : new Date(e.start).toISOString(),
    end: e.zone ? zonedIso(e.end, e.zone) : new Date(e.end).toISOString(),
    title: calendarText(event.summary ?? '(untitled)'),
    description: event.description ? calendarText(event.description, 2000) : null,
    location: event.location ? calendarText(event.location) : null,
    conference: conferenceLine(event.conference),
    creator: event.creator
      ? {
          email: event.creator.email ? calendarText(event.creator.email) : null,
          name: event.creator.displayName ? calendarText(event.creator.displayName) : null,
        }
      : null,
    organizer: event.organizer?.email ? calendarText(event.organizer.email) : null,
  };
}
/** The only model-facing serialization of a Week; never spread its host-only event/copy objects. */
export function presentWeek(week: Week) {
  const matter = (m: WeekMatter) => ({
    id: m.id,
    title: m.matter.title,
    due: m.matter.due_at,
    needsMinutes: m.matter.needs_minutes,
  });
  const rules = schedulingRules(week.preferences);
  const clockRange = (weekday: Weekday) => {
    const range = rules.workingHours.get(weekday);
    return range ? { start: minuteClock(range.start), end: minuteClock(range.end) } : null;
  };
  const minuteClock = (value: number) =>
    `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  return {
    days: week.days.map((d) => ({
      date: d.date,
      zone: d.zone,
      locality: d.locality === null ? null : placeText(d.locality, week.timeline),
      workingHoursZone: d.zone
        ? whereaboutsAt(week.timeline, zonedInstant(parseDate(d.date), 0, d.zone)).workingHoursZone
        : null,
      workingHours: clockRange(d.weekday),
      workingHoursDefault: week.preferences.working_hours.length === 0,
      keptTime: week.preferences.protected_windows
        .filter((p) => p.weekdays.includes(d.weekday))
        .map((p) => ({ start: p.start, end: p.end })),
      events: d.events.map(presentedEvent),
      matters: d.matters.map(matter),
      moves: d.moves.map((m) => ({
        ...m,
        from: {
          ...m.from,
          label: placeText(m.from.label, week.timeline),
          locality: m.from.locality === null ? null : placeText(m.from.locality, week.timeline),
        },
        to: {
          ...m.to,
          label: placeText(m.to.label, week.timeline),
          locality: m.to.locality === null ? null : placeText(m.to.locality, week.timeline),
        },
      })),
    })),
  };
}
