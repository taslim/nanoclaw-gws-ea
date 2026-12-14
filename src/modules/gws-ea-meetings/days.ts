import { log } from '../../log.js';
import { createHash } from 'node:crypto';
import { forbidden, invalidArgs, type ActionAnswer } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { mapConcurrentOrThrow } from '../../gws-ea/concurrency.js';
import { stageInboxFile } from '../../session-manager.js';
import { listOpenMatterDetails } from '../gws-ea-matters/db.js';
import { findTasks } from '../gws-ea-matters/looks.js';
import { listPeople } from '../gws-ea-people/db.js';
import { listPrivateValues } from '../gws-ea-privacy/db.js';
import { getSchedulingPreferenceValues, ignoredEventPrefixes } from '../gws-ea-preferences/db.js';
import { getGwsEaProfile, principalRecognizer } from '../gws-ea-profile/db.js';
import { assistantAddresses } from '../gws-ea-inbox/runtime.js';
import { isPrincipalCalendar, isReadable } from '../gws-ea-inbox/calendar-notifications.js';
import { normalizeAddress } from '../gws-ea-inbox/mime.js';
import { boundary, dateString, isDate, nextDate, parseDate, wallClock, zonedIso } from '../gws-ea-whereabouts/clock.js';
import { loadTimeline, zoneAt, zoneForDay, type Timeline } from '../gws-ea-whereabouts/timeline.js';
import type { CalendarEntry, DetailedEvent, MeetingsCalendarApi } from './calendar-api.js';
import { createCalendarFactTools, MAX_PEOPLE_ASKED } from './calendar-facts.js';
import { addressesOf, flagOf, instantOf, lineOf } from './fields.js';
import { ownerOf } from './principal-events.js';
import { checkWeek, presentFinding } from './week/checker.js';
import {
  buildWeek,
  calendarText,
  digest,
  eventClock,
  originalKey,
  presentedEvent,
  type DisplayEvent,
  type EventCopy,
  type InvolvedPerson,
  type Week,
  type WeekEvent,
  type WeekInput,
} from './week/model.js';

const DAY = 86_400_000;
export const CALENDAR_ANSWER_LIMIT = 12_000;
export function boundedCalendarMessage(
  head: string,
  entries: readonly string[],
  limit = CALENDAR_ANSWER_LIMIT,
): string {
  const lines = [head];
  let size = head.length;
  for (const entry of entries) {
    if (size + entry.length + 42 > limit) break;
    lines.push(entry);
    size += 1 + entry.length;
  }
  const more = entries.length - lines.length + 1;
  if (more > 0) lines.push(`${more} more.`);
  return lines.join('\n');
}
export interface CalendarWeekOptions {
  readonly start: number;
  readonly end: number;
  readonly timeline?: Timeline;
  readonly shaping?: boolean | ReturnType<typeof createCalendarFactTools>['peopleStats'];
  readonly listedCalendars?: readonly CalendarEntry[];
  readonly snapshot?: CalendarSnapshot;
  readonly eventSnapshot?: readonly EventCopy[];
  readonly additionalEvents?: readonly EventCopy[];
  readonly replaceEvent?: { readonly calendarId: string; readonly eventId: string };
}
export async function readCalendarStores() {
  return {
    profile: await getGwsEaProfile(),
    preferences: await getSchedulingPreferenceValues(),
    people: await listPeople(),
    matters: await listOpenMatterDetails(),
    privateValues: await listPrivateValues(),
  };
}

/** Session mailboxes have their own locks. Read them only after releasing the central transaction. */
export async function withLookTasks(stores: Awaited<ReturnType<typeof readCalendarStores>>) {
  const ids = stores.matters.flatMap((m) => (m.look_task_id ? [m.look_task_id] : []));
  const tasks = ids.length ? await findTasks(ids) : undefined;
  return {
    ...stores,
    matters: stores.matters.map((matter) => ({
      matter,
      checkInAt: matter.look_task_id ? (tasks?.get(matter.look_task_id)?.task.processAfter ?? null) : null,
    })),
  };
}
type CalendarSnapshot = Awaited<ReturnType<typeof withLookTasks>>;

function localDayCount(start: number, end: number, timeline: Timeline): number {
  const first = dateString(wallClock(start, zoneAt(timeline, start) ?? 'UTC'));
  const last = dateString(wallClock(end - 1, zoneAt(timeline, end - 1) ?? 'UTC'));
  return Math.max(1, Math.round((Date.parse(last) - Date.parse(first)) / DAY) + 1);
}

export async function loadCalendarWeek(calendar: MeetingsCalendarApi, options: CalendarWeekOptions): Promise<Week> {
  const [timeline, { profile, preferences, people, matters, privateValues }, listed] = await Promise.all([
    options.timeline ?? loadTimeline(),
    options.snapshot ?? getDb().transaction(readCalendarStores).then(withLookTasks),
    options.eventSnapshot ? [] : (options.listedCalendars ?? calendar.listCalendars()),
  ]);
  const principal = principalRecognizer(profile.principal_emails);
  const calendars = listed.filter((entry) => isPrincipalCalendar(entry, principal));
  if (!options.eventSnapshot && !calendars.length)
    throw forbidden("None of the principal's calendars is in your list yet.");
  const copies =
    options.eventSnapshot ??
    (
      await Promise.all(
        calendars.map(async (entry) =>
          (
            await calendar.listEventDetails(
              entry.id,
              new Date(options.start - DAY).toISOString(),
              new Date(options.end + DAY).toISOString(),
            )
          ).map((event): EventCopy => ({ calendarId: entry.id, owner: 'principal', event })),
        ),
      )
    ).flat();
  const input: WeekInput = {
    now: options.start,
    timeline,
    principal,
    principalNames: [
      profile.principal_first_name,
      profile.principal_display_name,
      [profile.principal_first_name, profile.principal_last_name].filter(Boolean).join(' '),
    ].filter((n): n is string => Boolean(n)),
    events:
      options.replaceEvent || options.additionalEvents
        ? [
            ...copies.filter(
              (c) =>
                !options.replaceEvent ||
                c.calendarId !== options.replaceEvent.calendarId ||
                c.event.id !== options.replaceEvent.eventId,
            ),
            ...(options.additionalEvents ?? []),
          ]
        : copies,
    preferences,
    people,
    matters,
    privateValues: Object.fromEntries(privateValues.map((v) => [v.id, v.value])),
    dayCount: localDayCount(options.start, options.end, timeline),
  };
  const week = buildWeek(input);
  if (!options.shaping) return week;
  // The week names who each commitment involves; people_stats then counts exactly those people.
  const involved = [
    ...week.events.flatMap((e) => [...e.involvement.guests, ...e.involvement.named]),
    ...week.matters.flatMap((m) => m.involvement.linked),
  ];
  const peopleById = new Map(people.map((person) => [person.id, person]));
  const emails = [
    ...new Set(
      involved
        .flatMap((p) => [p.identity, ...(p.personId ? (peopleById.get(p.personId)?.identities ?? []) : [])])
        .flatMap((identity) => (identity.startsWith('email:') ? (normalizeAddress(identity.slice(6)) ?? []) : [])),
    ),
  ].slice(0, MAX_PEOPLE_ASKED);
  if (emails.length === 0) return week;
  /* eslint-disable no-catch-all/no-catch-all -- an unavailable history is unknown, never zero meetings or a failed write */
  try {
    const peopleStats =
      typeof options.shaping === 'function'
        ? options.shaping
        : createCalendarFactTools({ calendar: () => calendar, timeline }).peopleStats;
    const stats = await peopleStats({ people: emails });
    return buildWeek({
      ...input,
      history: stats.people.map((p) => ({ identity: p.identity, meetings: p.meetings, last_meeting: p.last_meeting })),
    });
  } catch (error) {
    log.warn('Calendar shaping history unavailable', { error });
    return week;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}
const responseWords = (status: string | null | undefined): string =>
  status && ['accepted', 'tentative', 'declined', 'needsAction'].includes(status) ? status : 'not recorded';
const who = (person: InvolvedPerson): string => calendarText(person.name ?? person.identity);
function personFacts(person: InvolvedPerson): string {
  return [
    `people record: ${person.hasPeopleRecord ? 'yes' : 'no'}`,
    `relationship: ${person.level}`,
    person.meetings === null
      ? 'meeting history not read'
      : `${person.meetings} meetings together in six months${person.lastMeeting ? `; last met ${person.lastMeeting}` : ''}`,
  ].join('; ');
}
export function affectedPeople(event: WeekEvent, week: Week): string {
  const creator = event.event.creator;
  const principalCreated = creator?.email && principalRecognizer(week.principalAddresses).has(creator.email);
  const organizer =
    event.principalRole === 'organizer'
      ? 'The principal organizes it.'
      : event.ownerOrganizes
        ? 'The assistant organizes it on its own calendar.'
        : event.event.organizer?.email
          ? `Organizer: ${calendarText(event.event.organizer.email)}.`
          : 'Organizer not shown.';
  const matters = week.matters.filter((m) =>
    m.matter.links.some((l) => l.kind === 'event' && l.reference === event.key),
  );
  const people = [
    ...event.involvement.guests.map(
      (p) => `Guest: ${who(p)}; response: ${responseWords(p.response)}; ${personFacts(p)}.`,
    ),
    ...event.involvement.named.map(
      (p) =>
        `Names ${who(p)}; not on the invite${principalCreated ? ' of an event the principal created' : creator?.email ? `; creator: ${calendarText(creator.email)}` : '; creator not shown'}; ${personFacts(p)}.`,
    ),
    ...matters.flatMap((m) =>
      m.involvement.linked.map((p) => `${who(p)}: linked to matter ${m.matter.title}; ${personFacts(p)}.`),
    ),
  ];
  return boundedCalendarMessage(
    people.length === 0 ? 'No one else is affected; only the principal is involved.' : 'People this affects:',
    [
      organizer,
      ...(event.principalRole === 'guest'
        ? [
            event.event.guestsCanModify === true
              ? 'Google permits guests to edit; moving this event is a change.'
              : 'The principal is a guest; a move is a request to the organizer unless Google permits the edit.',
          ]
        : []),
      ...matters.filter((m) => m.involvement.linked.length === 0).map((m) => `Linked to matter ${m.matter.title}.`),
      ...people,
    ],
    8_000,
  );
}
function filterEvents(events: readonly WeekEvent[], filter?: string): WeekEvent[] {
  return events.filter(
    (e) =>
      !filter ||
      `${e.event.summary ?? ''}\n${e.event.description ?? ''}\n${e.event.location ?? ''}`
        .toLowerCase()
        .includes(filter.toLowerCase()),
  );
}
function eventLine(e: DisplayEvent): string {
  const p = presentedEvent(e);
  return [
    e.allDay
      ? `${e.day}${e.day === e.lastDay ? '' : ` to ${e.lastDay}`}, all day`
      : `${p.start} to ${p.end} (${e.zone ?? 'zone unknown'})`,
    `event ${e.id} on calendar ${e.calendarId}`,
    ...e.copies.flatMap((copy) =>
      copy.owner === 'principal' && copy.calendarId !== e.calendarId && copy.event.id
        ? [`Copy: event ${copy.event.id} on calendar ${copy.calendarId}`]
        : [],
    ),
    p.title,
    ...(p.location ? [`Place: ${p.location}`] : []),
    ...(p.description ? [`Notes: ${p.description}`] : []),
    ...(p.creator ? [`Creator: ${p.creator.name ?? ''} ${p.creator.email ?? ''}`] : []),
    `Organizer: ${p.organizer ?? 'not shown'}`,
    ...(e.event.attendees ?? []).map(
      (a) =>
        `Attendee: ${calendarText(a.displayName ?? a.email ?? 'unknown')}${a.displayName && a.email ? ` ${calendarText(a.email)}` : ''}; ${responseWords(a.responseStatus)}${a.self ? ' (this calendar’s own response)' : ''}`,
    ),
  ].join('\n');
}
export function renderSingleEvent(e: DisplayEvent, days: number): string {
  return boundedCalendarMessage(`1 events across ${days} local days.`, [eventLine(e)]);
}

/** Renders the week's events, each once, in the order and on the day the presented days place it. */
export function renderDays(week: Week, filter?: string): string {
  const selected = new Set(filterEvents(week.events, filter).map((e) => e.key));
  const lines = week.days.flatMap((day) => day.events.flatMap((e) => (selected.delete(e.key) ? [eventLine(e)] : [])));
  return boundedCalendarMessage(`${lines.length} events across ${week.days.length} local days.`, lines);
}
// Async for its callers, which await it beside reads.
export async function calendarFindings(week: Week): Promise<string> {
  const findings = checkWeek(week);
  return boundedCalendarMessage(
    `Findings for ${week.days.map((d) => d.date).join(', ')}:`,
    findings.length ? findings.map((f) => presentFinding(f, week)) : ['No findings.'],
  );
}
export function meetingLengthFacts(week: Week, kind?: string): string {
  const lengths = week.preferences.meeting_lengths.filter((p) => kind === undefined || p.meeting_kind === kind);
  return lengths.length
    ? `Recorded meeting lengths:\n${lengths.map((p) => `${calendarText(p.meeting_kind)}: ${p.minutes} minutes`).join('\n')}`
    : `No meeting length recorded${kind ? ` for ${calendarText(kind)}` : ''}.`;
}
function dayBoundary(value: unknown, label: string, timeline: Timeline, end: boolean): number {
  if (typeof value === 'string' && isDate(value)) {
    parseDate(value);
    return boundary(value, zoneForDay(timeline, value) ?? 'UTC', end ? 'end' : 'start');
  }
  return instantOf(value, label);
}
export async function readCalendarCopies(
  calendar: MeetingsCalendarApi,
  entry: CalendarEntry,
  owner: EventCopy['owner'],
  startIso: string,
  endIso: string,
): Promise<EventCopy[] | undefined> {
  if (isReadable(entry)) {
    return (await calendar.listEventDetails(entry.id, startIso, endIso)).map((event): EventCopy => ({
      calendarId: entry.id,
      owner,
      event,
    }));
  }
  if (entry.accessRole === 'freeBusyReader') {
    const busy = await calendar.freeBusy([entry.id], startIso, endIso);
    return (busy[entry.id] ?? []).map((block): EventCopy => ({
      calendarId: entry.id,
      owner,
      freeBusyOnly: true,
      event: {
        id: `busy-${digest(block)}`,
        summary: 'Busy (details unavailable)',
        start: { dateTime: block.start },
        end: { dateTime: block.end },
      },
    }));
  }
  return undefined;
}
export function createDaysTools(deps: { readonly calendar: () => MeetingsCalendarApi }) {
  const days: ActionAnswer = async (content, session, requestId) => {
    const timeline = await loadTimeline();
    const now = Date.now();
    const today = dateString(wallClock(now, zoneAt(timeline, now) ?? 'UTC'));
    const start =
      content.start === undefined
        ? boundary(today, zoneForDay(timeline, today) ?? 'UTC', 'start')
        : dayBoundary(content.start, 'start', timeline, false);
    let lastDay = parseDate(dateString(wallClock(start, zoneAt(timeline, start) ?? 'UTC')));
    for (let day = 1; day < 8; day++) lastDay = nextDate(lastDay);
    const lastDate = dateString(lastDay);
    const end =
      content.end === undefined
        ? boundary(lastDate, zoneForDay(timeline, lastDate) ?? 'UTC', 'end')
        : dayBoundary(content.end, 'end', timeline, true);
    if (end <= start) throw invalidArgs('end must come after start');
    const eventId = lineOf(content.event, 'event', 1024);
    if (eventId) {
      const calendarId = lineOf(content.calendar, 'calendar', 254);
      if (!calendarId) throw invalidArgs('calendar is required with event');
      const [entry, profile, assistant, detail] = await Promise.all([
        deps.calendar().getCalendar(calendarId),
        getGwsEaProfile(),
        assistantAddresses(),
        deps.calendar().getEventDetail(calendarId, eventId),
      ]);
      const owner = entry && ownerOf(entry, principalRecognizer(profile.principal_emails), assistant);
      if (!entry || !owner) throw forbidden('Read an event on a principal calendar or your own calendar.');
      if (!detail || detail.status === 'cancelled') return { message: 'That event is no longer on this calendar.' };
      const detailStart = dayBoundary(detail.start?.date ?? detail.start?.dateTime, 'event start', timeline, false);
      const detailEnd = detail.end?.date
        ? boundary(detail.end.date, zoneForDay(timeline, detail.end.date) ?? 'UTC', 'start')
        : instantOf(detail.end?.dateTime, 'event end');
      const dayCount = localDayCount(detailStart, detailEnd, timeline);
      const prefixes = await ignoredEventPrefixes();
      const ignored = (id?: string) => prefixes.some((prefix) => id?.startsWith(prefix));
      if (ignored(eventId) || detailEnd < detailStart) return { message: `0 events across ${dayCount} local days.` };
      const target: EventCopy = { calendarId, event: detail, owner };
      const copies: EventCopy[] = [target];
      if (detail.iCalUID) {
        const principal = principalRecognizer(profile.principal_emails);
        const siblings = (await deps.calendar().listCalendars()).filter(
          (c) => c.id !== calendarId && isPrincipalCalendar(c, principal) && isReadable(c),
        );
        const occurrence = originalKey(target);
        const results = await mapConcurrentOrThrow(siblings, 4, async (sibling) => {
          const events = await deps
            .calendar()
            .listEventDetails(
              sibling.id,
              new Date(detailStart).toISOString(),
              new Date(Math.max(detailStart + 1, detailEnd)).toISOString(),
            );
          return events.flatMap((event) => {
            if (event.iCalUID !== detail.iCalUID || event.status === 'cancelled' || ignored(event.id)) return [];
            const copy: EventCopy = { calendarId: sibling.id, owner: 'principal', event };
            return originalKey(copy) === occurrence ? [copy] : [];
          });
        });
        for (const result of results) copies.push(...result);
      }
      const span = { start: detailStart, end: detailEnd };
      return {
        message: renderSingleEvent(
          {
            ...span,
            ...eventClock(detail, span, timeline),
            key: `${calendarId}/${eventId}`,
            id: eventId,
            calendarId,
            event: detail,
            copies,
          },
          dayCount,
        ),
      };
    }
    const calendarId = lineOf(content.calendar, 'calendar', 254);
    let eventSnapshot: readonly EventCopy[] | undefined;
    if (calendarId) {
      const [entry, profile, assistant] = await Promise.all([
        deps.calendar().getCalendar(calendarId),
        getGwsEaProfile(),
        assistantAddresses(),
      ]);
      const owner = entry && ownerOf(entry, principalRecognizer(profile.principal_emails), assistant);
      if (!entry || !owner) throw forbidden('Read days on a principal calendar or your own calendar.');
      const copies = await readCalendarCopies(
        deps.calendar(),
        entry,
        owner,
        new Date(start - DAY).toISOString(),
        new Date(end + DAY).toISOString(),
      );
      if (copies === undefined) {
        throw forbidden('Read days on a readable calendar or one with busy-window access.');
      }
      eventSnapshot = copies;
    }
    const week = await loadCalendarWeek(deps.calendar(), {
      start,
      end,
      timeline,
      ...(eventSnapshot ? { eventSnapshot } : {}),
    });
    const filter = lineOf(content.filter, 'filter', 200);
    if (flagOf(content.export, 'export')) {
      const selected = filterEvents(week.events, filter);
      const rendered = selected.map((e) => renderSingleEvent(e, week.days.length)).join('\n\n');
      const key = createHash('sha256').update(requestId).digest('hex').slice(0, 24);
      const path = stageInboxFile(
        session.agent_group_id,
        session.id,
        `calendar-${key}`,
        'days.txt',
        Buffer.from(rendered),
      );
      return { path, count: selected.length, message: `Exported ${selected.length} events to ${path}.` };
    }
    return { message: renderDays(week, filter) };
  };
  const check: ActionAnswer = async (content) => {
    const timeline = await loadTimeline();
    const start = dayBoundary(content.start, 'start', timeline, false);
    const end = dayBoundary(content.end, 'end', timeline, false);
    if (end <= start) throw invalidArgs('end must come after start');
    const colleagues = addressesOf(content.calendars, 'calendars', 50);
    if (colleagues) {
      const busy = await deps
        .calendar()
        .freeBusy(colleagues, new Date(start).toISOString(), new Date(end).toISOString());
      return {
        message: boundedCalendarMessage(
          'People this affects: the calendar owners below. Busy windows only; nothing booked.',
          Object.entries(busy).map(
            ([id, windows]) =>
              `${calendarText(id)}:\n${windows.length ? windows.map((w) => `${zonedIso(Date.parse(w.start), zoneAt(timeline, Date.parse(w.start)) ?? 'UTC')} to ${zonedIso(Date.parse(w.end), zoneAt(timeline, Date.parse(w.start)) ?? 'UTC')}`).join('\n') : 'No busy windows.'}`,
          ),
        ),
      };
    }
    const eventId = lineOf(content.event, 'event', 1024);
    const profile = await getGwsEaProfile();
    const calendarId = lineOf(content.calendar, 'calendar', 254) ?? profile.principal_emails[0];
    if (!calendarId) throw forbidden('No principal calendar is known.');
    const [entry, assistant] = await Promise.all([deps.calendar().getCalendar(calendarId), assistantAddresses()]);
    const owner = entry && ownerOf(entry, principalRecognizer(profile.principal_emails), assistant);
    if (!entry || !owner)
      throw forbidden(
        'Event details are available on principal calendars and your own; use calendars for colleagues’ busy windows.',
      );
    const existing = eventId ? await deps.calendar().getEventDetail(calendarId, eventId) : undefined;
    if (eventId && (!existing || existing.status === 'cancelled'))
      throw forbidden('That event is no longer on this calendar.');
    const detail: DetailedEvent = {
      ...existing,
      ...(existing ? {} : { organizer: { email: calendarId } }),
      id: eventId ?? 'proposed',
      summary: lineOf(content.title, 'title', 200) ?? existing?.summary ?? 'Proposed time',
      ...(content.location === undefined ? {} : { location: lineOf(content.location, 'location', 500) }),
      ...(content.guests === undefined
        ? {}
        : { attendees: (addressesOf(content.guests, 'guests', 50) ?? []).map((email) => ({ email })) }),
      start: { dateTime: new Date(start).toISOString() },
      end: { dateTime: new Date(end).toISOString() },
    };
    const oldStart = existing?.start?.dateTime ? Date.parse(existing.start.dateTime) : start;
    const oldEnd = existing?.end?.dateTime ? Date.parse(existing.end.dateTime) : end;
    const week = await loadCalendarWeek(deps.calendar(), {
      start: Math.min(start, oldStart),
      end: Math.max(end, oldEnd),
      timeline,
      shaping: true,
      ...(eventId ? { replaceEvent: { calendarId, eventId } } : {}),
      additionalEvents: [{ calendarId, owner, event: detail }],
    });
    const changed = week.events.find((e) => e.id === detail.id && e.calendarId === calendarId);
    if (!changed) throw new Error('Proposed event missing from checked week');
    return {
      message: boundedCalendarMessage(affectedPeople(changed, week), [
        'Nothing booked or changed.',
        meetingLengthFacts(week, lineOf(content.kind, 'kind', 100)),
        await calendarFindings(week),
      ]),
    };
  };
  return { days, check };
}
