/**
 * An in-memory Google Calendar, as the assistant's host token sees it, for
 * the scheduling tools' tests. It keeps what Google keeps: a deleted event
 * stays under its id as `cancelled`, an id is never issued twice, and a
 * Meet link is created once per request id, as `meetCreation` says it goes:
 * a repeated id is ignored and a new one asks again.
 * A guest a write gives no answer awaits one, and the event's organizer is
 * flagged as such on its guest list, as the live Calendar showed
 * (2026-10-07). Every change to an event gives it a new etag, and a
 * guest-list write over an older one is refused, as Google refuses it with
 * 412; one on an event that is not there is `gone`.
 */
import { GoogleApiError } from '../../gws-ea-inbox/gmail-api.js';
import { isRecord } from '../../../gws-ea/validation.js';
import type {
  CalendarEntry,
  CalendarEvent,
  DetailedAttendee,
  DetailedConference,
  DetailedEvent,
  EventAttendee,
  EventTime,
  EventConference,
  EventGuests,
  EventWrite,
  GuestRecord,
  GuestWriteResult,
  MeetingsCalendarApi,
  LocatedEvent,
  NewEvent,
  SendUpdates,
} from '../calendar-api.js';

/** An event as Google stores it, text included, on one calendar. */
export interface StoredEvent extends Omit<CalendarEvent, 'organizer' | 'attendees' | 'conference'> {
  readonly calendarId: string;
  readonly conference?: Omit<DetailedConference, 'entryPoints'>;
  readonly organizer?: { readonly email?: string; readonly self?: boolean };
  readonly attendees?: readonly DetailedAttendee[];
  readonly attendeesOmitted?: boolean;
  readonly recurringEventId?: string;
  readonly originalStartTime?: EventTime;
  readonly creator?: DetailedEvent['creator'];
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  readonly visibility?: string;
  readonly reminders?: DetailedEvent['reminders'];
  readonly reminderOverrides?: DetailedEvent['reminderOverrides'];
  readonly conferenceData?: Readonly<Record<string, unknown>>;
  readonly guestsCanModify?: boolean;
  readonly guestsCanInviteOthers?: boolean;
  readonly guestsCanSeeOtherGuests?: boolean;
  readonly attachments?: readonly unknown[];
  readonly privateCopy?: boolean;
  readonly endTimeUnspecified?: boolean;
  readonly anyoneCanAddSelf?: boolean;
  readonly colorId?: string;
  readonly source?: DetailedEvent['source'];
  readonly sharedTags?: DetailedEvent['sharedTags'];
  readonly recurrence?: readonly string[];
  /** Each guest whole, as Google holds them, once a test or a guest-list write sets more than `attendees` keeps. */
  readonly guests?: readonly GuestRecord[];
  /** Its version: every change to it, a test's own `put` included, gives it a new one. */
  readonly etag?: string;
}

export interface CalendarWriteRecord {
  /** `own` writes only the calendar's own guest entry, the rest of the list left out. */
  readonly op: 'insert' | 'patch' | 'guests' | 'own' | 'delete';
  readonly calendarId: string;
  readonly eventId: string;
  readonly sendUpdates: SendUpdates;
  readonly fields?: EventWrite;
  /** A guest-list write's guests, as the host sent them. */
  readonly guests?: readonly GuestRecord[];
}

type WriteOp = CalendarWriteRecord['op'];

/** A write that fails once: before Google applies it, or after (the answer lost on the way back). */
export interface InjectedFailure {
  readonly op: WriteOp;
  readonly error: Error;
  readonly afterApplying?: boolean;
}

function overlapsInterval(event: CalendarEvent, min: number, max: number): boolean {
  const start = event.start?.dateTime ?? (event.start?.date ? `${event.start.date}T00:00:00Z` : undefined);
  const end = event.end?.dateTime ?? (event.end?.date ? `${event.end.date}T00:00:00Z` : undefined);
  if (start === undefined || end === undefined) return false;
  // All-day dates are read loosely, a day either side: the host works out their local span itself.
  const slack = event.start?.dateTime === undefined ? 86_400_000 : 0;
  return Date.parse(start) - slack < max && Date.parse(end) + slack > min;
}

/** A guest as Google stores one a write lists: awaiting an answer unless given one, the event's organizer flagged. */
function stored(event: StoredEvent, guest: GuestRecord): GuestRecord {
  const email = typeof guest.email === 'string' ? guest.email.toLowerCase() : undefined;
  return {
    ...guest,
    ...(email === undefined ? {} : { email }),
    ...(typeof guest.responseStatus === 'string' ? {} : { responseStatus: 'needsAction' }),
    ...(email !== undefined && email === event.organizer?.email?.toLowerCase() ? { organizer: true } : {}),
  };
}

/** A stored guest as an event read shows them. */
function attendee(guest: GuestRecord): EventAttendee {
  return {
    ...(typeof guest.email === 'string' ? { email: guest.email } : {}),
    ...(typeof guest.responseStatus === 'string' ? { responseStatus: guest.responseStatus } : {}),
    ...(guest.resource === true ? { resource: true } : {}),
    ...(guest.organizer === true ? { organizer: true } : {}),
  };
}

/** An event with these guests, stored as Google stores them. */
function withGuests(event: StoredEvent, guests: readonly GuestRecord[]): StoredEvent {
  const kept = guests.map((guest) => stored(event, guest));
  return { ...event, guests: kept, attendees: kept.map(attendee) };
}

function apply(written: StoredEvent, fields: EventWrite, meet: EventConference['status']): StoredEvent {
  const event =
    fields.attendees === undefined
      ? written
      : withGuests(
          written,
          fields.attendees.map((guest) => ({ ...guest })),
        );
  const copiedVideo = Array.isArray(fields.conferenceData?.entryPoints)
    ? fields.conferenceData.entryPoints.find(
        (entry: unknown): entry is Record<string, unknown> =>
          isRecord(entry) && entry.entryPointType === 'video' && typeof entry.uri === 'string',
      )
    : undefined;
  const requested = fields.conference;
  const conference: StoredEvent['conference'] = fields.conferenceData
    ? { status: 'success', ...(typeof copiedVideo?.uri === 'string' ? { uri: copiedVideo.uri } : {}) }
    : requested === undefined || event.conference?.requestId === requested.requestId
      ? event.conference
      : meet === 'success'
        ? {
            status: 'success',
            uri: `https://meet.google.com/${requested.requestId.slice(0, 10)}`,
            requestId: requested.requestId,
          }
        : { status: meet, requestId: requested.requestId };
  return {
    ...event,
    ...(fields.status === undefined ? {} : { status: fields.status }),
    ...(fields.summary === undefined ? {} : { summary: fields.summary }),
    ...(fields.description === undefined ? {} : { description: fields.description }),
    ...(fields.location === undefined ? {} : { location: fields.location }),
    ...(conference === undefined ? {} : { conference }),
    ...(fields.conferenceData === undefined ? {} : { conferenceData: structuredClone(fields.conferenceData) }),
    ...(fields.start === undefined
      ? {}
      : {
          start:
            fields.allDay === true
              ? { date: fields.start }
              : { dateTime: fields.start, ...(fields.timeZone === undefined ? {} : { timeZone: fields.timeZone }) },
        }),
    ...(fields.end === undefined
      ? {}
      : {
          end:
            fields.allDay === true
              ? { date: fields.end }
              : { dateTime: fields.end, ...(fields.timeZone === undefined ? {} : { timeZone: fields.timeZone }) },
        }),
    ...(fields.recurrence === undefined ? {} : { recurrence: [...fields.recurrence] }),
    ...(fields.visibility === undefined ? {} : { visibility: fields.visibility }),
    ...(fields.transparency === undefined ? {} : { transparency: fields.transparency }),
    ...(fields.reminders === undefined ? {} : { reminders: fields.reminders }),
    ...(fields.reminderOverrides === undefined ? {} : { reminderOverrides: [...fields.reminderOverrides] }),
    ...(fields.guestsCanModify === undefined ? {} : { guestsCanModify: fields.guestsCanModify }),
    ...(fields.guestsCanInviteOthers === undefined ? {} : { guestsCanInviteOthers: fields.guestsCanInviteOthers }),
    ...(fields.guestsCanSeeOtherGuests === undefined
      ? {}
      : { guestsCanSeeOtherGuests: fields.guestsCanSeeOtherGuests }),
    ...(fields.colorId === undefined ? {} : { colorId: fields.colorId }),
    ...(fields.source === undefined ? {} : { source: fields.source }),
    ...(fields.sharedTags === undefined ? {} : { sharedTags: fields.sharedTags }),
    ...(fields.tags === undefined ? {} : { tags: { ...fields.tags } }),
  };
}

export class FakeCalendar implements MeetingsCalendarApi {
  readonly calendars = new Map<string, CalendarEntry>();
  readonly events: StoredEvent[] = [];
  readonly writes: CalendarWriteRecord[] = [];
  calls = 0;
  failure: Error | undefined;
  /** How Google's creation of a Meet link a write asks for goes. */
  meetCreation: EventConference['status'] = 'success';
  private injected: InjectedFailure[] = [];
  private afterGuestReads: (() => void)[] = [];
  private revision = 0;

  private call(): void {
    this.calls += 1;
    if (this.failure) throw this.failure;
  }

  /** Fail the next write of `op` once. */
  failNext(failure: InjectedFailure): void {
    this.injected.push(failure);
  }

  private injectedFor(op: WriteOp): InjectedFailure | undefined {
    const index = this.injected.findIndex((failure) => failure.op === op);
    return index < 0 ? undefined : this.injected.splice(index, 1)[0];
  }

  /**
   * Run `change` once, right after the next guest-list read takes its copy:
   * someone else changing the event between that read and the write that
   * follows it.
   */
  changeAfterNextGuestRead(change: () => void): void {
    this.afterGuestReads.push(change);
  }

  /** The event at a new version. */
  private revised(event: StoredEvent): StoredEvent {
    this.revision += 1;
    return { ...event, etag: `"${this.revision}"` };
  }

  private find(calendarId: string, eventId: string): number {
    return this.events.findIndex((e) => e.calendarId === calendarId && e.id === eventId);
  }

  /** The stored event, text included. */
  event(calendarId: string, eventId: string): StoredEvent | undefined {
    return this.events.find((e) => e.calendarId === calendarId && e.id === eventId);
  }

  /** Every event on a calendar that is not deleted. */
  live(calendarId?: string): StoredEvent[] {
    return this.events.filter(
      (e) => e.status !== 'cancelled' && (calendarId === undefined || e.calendarId === calendarId),
    );
  }

  put(event: StoredEvent): void {
    const index = this.find(event.calendarId, event.id);
    if (index >= 0) this.events.splice(index, 1, this.revised(event));
    else this.events.push(this.revised(event));
  }

  remove(calendarId: string, eventId: string): void {
    const index = this.find(calendarId, eventId);
    if (index >= 0) this.events.splice(index, 1);
  }

  async getEventDetail(calendarId: string, eventId: string): Promise<DetailedEvent | undefined> {
    this.call();
    const value = this.event(calendarId, eventId);
    if (!value) return undefined;
    const conference = value.conference
      ? {
          ...value.conference,
          entryPoints: value.conference.uri ? [{ entryPointType: 'video', uri: value.conference.uri }] : [],
        }
      : undefined;
    return { ...value, ...(conference ? { conference } : { conference: undefined }) };
  }
  async freeBusy(ids: readonly string[], start: string, end: string) {
    this.call();
    return Object.fromEntries(
      ids.map((id) => [
        id,
        this.live(id)
          .filter((e) => overlapsInterval(e, Date.parse(start), Date.parse(end)))
          .flatMap((e) =>
            e.start?.dateTime && e.end?.dateTime ? [{ start: e.start.dateTime, end: e.end.dateTime }] : [],
          ),
      ]),
    );
  }

  async getCalendar(calendarId: string) {
    this.call();
    return this.calendars.get(calendarId.toLowerCase());
  }

  async listCalendars() {
    this.call();
    return [...this.calendars.values()];
  }

  async getEvent(calendarId: string, eventId: string) {
    this.call();
    return this.event(calendarId, eventId);
  }

  async listEvents(calendarId: string, timeMin: string, timeMax: string) {
    this.call();
    const min = Date.parse(timeMin);
    const max = Date.parse(timeMax);
    return this.live(calendarId).filter((e) => overlapsInterval(e, min, max));
  }

  async listLocatedEvents(calendarId: string, timeMin: string, timeMax: string): Promise<LocatedEvent[]> {
    this.call();
    return this.live(calendarId)
      .filter((event) => overlapsInterval(event, Date.parse(timeMin), Date.parse(timeMax)))
      .map((event) => ({
        id: event.id,
        etag: event.etag,
        iCalUID: event.iCalUID,
        status: event.status,
        transparency: event.transparency,
        organizer: event.organizer ? { email: event.organizer.email } : undefined,
        attendees: event.attendees?.map(({ email, responseStatus, resource, organizer, self }) => ({
          email,
          responseStatus,
          resource,
          organizer,
          self,
        })),
        start: event.start,
        end: event.end,
        tags: event.tags,
        conference: event.conference,
        location: event.location,
      }));
  }

  /** As Google lists them with titles and names: everything stored but the assistant's tags and the calendar. */
  async listEventDetails(calendarId: string, timeMin: string, timeMax: string): Promise<DetailedEvent[]> {
    const listed = await this.listEvents(calendarId, timeMin, timeMax);
    return Promise.all(
      listed.map(async (event) => {
        const detail = await this.getEventDetail(calendarId, event.id);
        if (!detail) throw new Error('Listed calendar event disappeared');
        return detail;
      }),
    );
  }

  listHistoryEvents(calendarId: string, timeMin: string, timeMax: string): Promise<DetailedEvent[]> {
    return this.listEventDetails(calendarId, timeMin, timeMax);
  }

  async insertEvent(calendarId: string, eventId: string, event: NewEvent, sendUpdates: SendUpdates) {
    this.call();
    const failure = this.injectedFor('insert');
    if (failure && !failure.afterApplying) throw failure.error;
    if (this.find(calendarId, eventId) >= 0) {
      if (failure) throw failure.error;
      return 'exists' as const;
    }
    this.events.push(
      this.revised(
        apply(
          {
            calendarId,
            id: eventId,
            iCalUID: `${eventId}@google.com`,
            status: 'confirmed',
            organizer: { email: calendarId },
          },
          event,
          this.meetCreation,
        ),
      ),
    );
    this.writes.push({ op: 'insert', calendarId, eventId, sendUpdates, fields: event });
    if (failure) throw failure.error;
    return 'created' as const;
  }

  async patchEvent(calendarId: string, eventId: string, event: EventWrite, sendUpdates: SendUpdates, etag?: string) {
    this.call();
    const failure = this.injectedFor('patch');
    if (failure && !failure.afterApplying) throw failure.error;
    const index = this.find(calendarId, eventId);
    if (index < 0)
      throw new GoogleApiError(404, `Google refused /calendars/${calendarId}/events/${eventId}: Not Found`);
    if (etag !== undefined && etag !== this.events[index].etag)
      throw new GoogleApiError(412, 'The event changed since it was read.');
    this.events.splice(index, 1, this.revised(apply(this.events[index], event, this.meetCreation)));
    this.writes.push({ op: 'patch', calendarId, eventId, sendUpdates, fields: event });
    if (failure) throw failure.error;
  }

  async getGuests(calendarId: string, eventId: string): Promise<EventGuests | undefined> {
    this.call();
    const event = this.event(calendarId, eventId);
    if (!event) return undefined;
    const read: EventGuests = {
      ...(event.etag === undefined ? {} : { etag: event.etag }),
      ...(event.status === undefined ? {} : { status: event.status }),
      ...(event.organizer?.email === undefined ? {} : { organizer: event.organizer.email.toLowerCase() }),
      guests: this.guestsOf(event),
      ...(event.attendeesOmitted === true ? { attendeesOmitted: true } : {}),
      ...(event.recurringEventId === undefined ? {} : { recurringEventId: event.recurringEventId }),
      ...(event.recurrence === undefined ? {} : { recurrence: event.recurrence }),
      ...(event.summary === undefined ? {} : { summary: event.summary }),
      ...(event.description === undefined ? {} : { description: event.description }),
      ...(event.location === undefined ? {} : { location: event.location }),
    };
    this.afterGuestReads.shift()?.();
    return read;
  }

  /** Each guest of a stored event whole, as a guest read returns them. */
  private guestsOf(event: StoredEvent): GuestRecord[] {
    return [...(event.guests ?? (event.attendees ?? []).map((guest) => ({ ...guest })))];
  }

  /** One guest-list write: refused as Google refuses it, else the event at its new guests. */
  private writeGuests(
    record: Omit<CalendarWriteRecord, 'guests'> & {
      readonly op: 'guests' | 'own';
      readonly guests: readonly GuestRecord[];
    },
    etag: string | undefined,
    next: (event: StoredEvent) => readonly GuestRecord[],
  ): GuestWriteResult {
    this.call();
    const failure = this.injectedFor(record.op);
    if (failure && !failure.afterApplying) throw failure.error;
    const index = this.find(record.calendarId, record.eventId);
    const result = index < 0 ? 'gone' : etag !== undefined && etag !== this.events[index].etag ? 'changed' : 'set';
    if (result === 'set') {
      this.events.splice(index, 1, this.revised(withGuests(this.events[index], next(this.events[index]))));
      this.writes.push(record);
    }
    if (failure) throw failure.error;
    return result;
  }

  async setGuests(
    calendarId: string,
    eventId: string,
    guests: readonly GuestRecord[],
    sendUpdates: SendUpdates,
    etag?: string,
  ) {
    return this.writeGuests({ op: 'guests', calendarId, eventId, sendUpdates, guests }, etag, () => guests);
  }

  /** Google changes the entry with the address given and keeps every other guest as it holds them. */
  async setOwnEntry(calendarId: string, eventId: string, entry: GuestRecord, sendUpdates: SendUpdates, etag?: string) {
    const email = typeof entry.email === 'string' ? entry.email.toLowerCase() : undefined;
    const isEntry = (guest: GuestRecord): boolean =>
      typeof guest.email === 'string' && guest.email.toLowerCase() === email;
    return this.writeGuests({ op: 'own', calendarId, eventId, sendUpdates, guests: [entry] }, etag, (event) => {
      const guests = this.guestsOf(event);
      return guests.some(isEntry) ? guests.map((guest) => (isEntry(guest) ? entry : guest)) : [...guests, entry];
    });
  }

  async deleteEvent(calendarId: string, eventId: string, sendUpdates: SendUpdates, etag?: string) {
    this.call();
    const failure = this.injectedFor('delete');
    if (failure && !failure.afterApplying) throw failure.error;
    const index = this.find(calendarId, eventId);
    if (index < 0 || this.events[index].status === 'cancelled') {
      if (failure) throw failure.error;
      return 'gone' as const;
    }
    if (etag !== undefined && etag !== this.events[index].etag)
      throw new GoogleApiError(412, 'The event changed since it was read.');
    this.events.splice(index, 1, this.revised({ ...this.events[index], status: 'cancelled' }));
    this.writes.push({ op: 'delete', calendarId, eventId, sendUpdates });
    if (failure) throw failure.error;
    return 'deleted' as const;
  }
}

/** A client that forwards every call to whichever calendar `current` returns now. */
export function delegatingCalendarApi(current: () => MeetingsCalendarApi): MeetingsCalendarApi {
  return {
    getCalendar: (calendarId) => current().getCalendar(calendarId),
    listCalendars: () => current().listCalendars(),
    getEvent: (calendarId, eventId) => current().getEvent(calendarId, eventId),
    getEventDetail: (calendarId, eventId) => current().getEventDetail(calendarId, eventId),
    freeBusy: (ids, start, end) => current().freeBusy(ids, start, end),
    listEvents: (calendarId, timeMin, timeMax) => current().listEvents(calendarId, timeMin, timeMax),
    listLocatedEvents: (calendarId, timeMin, timeMax) => current().listLocatedEvents(calendarId, timeMin, timeMax),
    listEventDetails: (calendarId, timeMin, timeMax) => current().listEventDetails(calendarId, timeMin, timeMax),
    listHistoryEvents: (calendarId, timeMin, timeMax) => {
      const api = current();
      return api.listHistoryEvents
        ? api.listHistoryEvents(calendarId, timeMin, timeMax)
        : api.listEventDetails(calendarId, timeMin, timeMax);
    },
    insertEvent: (calendarId, eventId, event, sendUpdates) =>
      current().insertEvent(calendarId, eventId, event, sendUpdates),
    patchEvent: (calendarId, eventId, event, sendUpdates, etag) =>
      current().patchEvent(calendarId, eventId, event, sendUpdates, etag),
    getGuests: (calendarId, eventId) => current().getGuests(calendarId, eventId),
    setGuests: (calendarId, eventId, guests, sendUpdates, etag) =>
      current().setGuests(calendarId, eventId, guests, sendUpdates, etag),
    setOwnEntry: (calendarId, eventId, entry, sendUpdates, etag) =>
      current().setOwnEntry(calendarId, eventId, entry, sendUpdates, etag),
    deleteEvent: (calendarId, eventId, sendUpdates, etag) =>
      current().deleteEvent(calendarId, eventId, sendUpdates, etag),
  };
}
