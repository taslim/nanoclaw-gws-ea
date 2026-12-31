/**
 * Each link of a matter as its source says it is now: read live through the
 * host's own Google clients whenever a matter is rendered, and never stored,
 * so "did that go out?" is answered by Gmail, not by a copy.
 *
 * - A thread: its latest message in Gmail, when it came, and whose turn it
 *   is. The latest is ours when the assistant sent it or it shows one of the
 *   principal's addresses, and theirs otherwise. A draft is not a message.
 * - An event: its time, whether it stands, and each guest's answer.
 * - A file: when it last changed and who changed it, and its open comments
 *   assigned to the assistant or mentioning it.
 * - A chat or a browser job: as the host's own records say it is now.
 * - A person by name, and a memory file as its path for `main` to read.
 *
 * A forget reads the same sources for who is on an event or a file
 * (`linksOn`), which only Google knows.
 *
 * Every link is read at once with the others, under its own five-second
 * deadline. One that fails or is late renders "couldn't read just now", or
 * that the Google connection is the operator's to restore when only a new
 * sign-in would help, and the rest render all the same.
 *
 * The host's own words name someone only from what Google and the people
 * store say of an address: the principal and the assistant as themselves,
 * anyone with a record by name, and anyone the principal had forgotten by
 * neither name nor address. What someone else wrote, another agent's account
 * included, reaches `main` framed as untrusted.
 */
import { getChannelAdapterExact } from '../../channels/channel-registry.js';
import { TIMEZONE } from '../../config.js';
import { zoneAt, type Timeline } from '../gws-ea-whereabouts/timeline.js';
import { log } from '../../log.js';
import { formatLocalTime } from '../../timezone.js';
import { GOOGLE_CONNECTION_DOWN_TEXT, isGoogleConnectionDown } from '../gws-ea-google/agent-boundary.js';
import { hostGoogleAccessToken } from '../gws-ea-google/index.js';
import { isReadable, ownerOf } from '../gws-ea-inbox/calendar-notifications.js';
import { createGmailApi, GoogleApiError, type GmailApi } from '../gws-ea-inbox/gmail-api.js';
import {
  decodeEncodedWords,
  headerValues,
  htmlToText,
  normalizeAddress,
  oneLine,
  parseAddressList,
  parseGmailMessage,
} from '../gws-ea-inbox/mime.js';
import { assistantAddressesOf } from '../gws-ea-inbox/runtime.js';
import { outsideSends, outsideSendsWords, type OutsideSends } from '../gws-ea-inbox/thread-handoffs.js';
import { getThread, THREAD_ACCOUNT_MAX, threadAccount, type ThreadAccount } from '../gws-ea-inbox/thread-map.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { readBrowserJob } from '../gws-ea-browser/cancel.js';
import {
  createMeetingsCalendarApi,
  type CalendarEntry,
  type DetailedEvent,
  type EventAttendee,
  type EventTime,
  type MeetingsCalendarApi,
} from '../gws-ea-meetings/calendar-api.js';
import { findPeople, getPerson, loadForgottenMatcher } from '../gws-ea-people/db.js';
import { getGwsEaProfile, principalRecognizer, type PrincipalRecognizer } from '../gws-ea-profile/db.js';
import { readWhatsAppLink, whatsappDirectory } from '../gws-ea-whatsapp/paths.js';
import {
  createDriveApi,
  FOLDER_MIME_TYPE,
  isDriveRateLimit,
  type DriveApi,
  type DriveComment,
  type DriveFile,
  type DrivePermission,
} from '../gws-ea-workspace/drive-api.js';
import { CHAT_ACCOUNT_MAX, type LinkRef, type MatterLink } from './db.js';
import { readChatLink } from './chat-links.js';

/** How long one read may take before its link renders as unread. */
export const READ_DEADLINE_MS = 5_000;
const UNREAD = "couldn't read just now";
/** A read only the operator's new Google sign-in would let through, in main's terms. */
const NO_CONNECTION = `couldn't read: ${GOOGLE_CONNECTION_DOWN_TEXT}`;
const FORGOTTEN = 'someone forgotten';
const FRAME_LIMIT = 1_200;
/** The guests an answer names before it counts the rest. */
const GUESTS_NAMED = 8;
/** The open comments for the assistant a file shows the words of, newest first. */
const COMMENTS_SHOWN = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export type WhatsAppTransportState = 'connected' | 'disconnected' | 'linking' | 'needs relink';

export interface LiveSources {
  readonly gmail: Pick<GmailApi, 'getThread'>;
  readonly calendar: Pick<MeetingsCalendarApi, 'getCalendar' | 'getEvent' | 'getEventDetail'>;
  readonly drive: Pick<DriveApi, 'getFile' | 'listComments' | 'listPermissions'>;
  /**
   * The account the agent working a thread last left on it, or undefined
   * while it has left none. Without this reader, no account is shown.
   */
  readonly threadAccount?: (threadKey: string) => Promise<ThreadAccount | undefined>;
  /** What the host knows went out in a thread another agent works; shown beside that agent's account. */
  readonly outsideSends?: (threadKey: string) => Promise<OutsideSends>;
  /** Live WhatsApp transport state when WhatsApp is configured on the host; undefined when unconfigured. */
  readonly whatsappTransport?: () => Promise<WhatsAppTransportState | undefined>;
}

async function hostWhatsAppTransport(): Promise<WhatsAppTransportState | undefined> {
  const directory = whatsappDirectory();
  if (directory === undefined) return undefined;
  const link = await readWhatsAppLink(directory);
  if (link === undefined) return undefined;
  switch (link.state) {
    case 'linking':
      return 'linking';
    case 'needs-relink':
      return 'needs relink';
    case 'connected':
      return getChannelAdapterExact('whatsapp')?.isConnected() === true ? 'connected' : 'disconnected';
    default: {
      const unreachable: never = link.state;
      throw new Error(`Unknown WhatsApp link state: ${String(unreachable)}`);
    }
  }
}

let host: LiveSources | undefined;

export function hostSources(): LiveSources {
  host ??= {
    gmail: createGmailApi({ token: () => hostGoogleAccessToken('gmail') }),
    calendar: createMeetingsCalendarApi({ token: () => hostGoogleAccessToken('calendar-host') }),
    drive: createDriveApi({ token: () => hostGoogleAccessToken('drive-host') }),
    threadAccount,
    outsideSends,
    whatsappTransport: hostWhatsAppTransport,
  };
  return host;
}

/** Read once for a render. */
export interface Lens {
  readonly timezone: string;
  readonly timeline: Timeline;
  readonly principalName: string;
  readonly principal: PrincipalRecognizer;
  readonly assistant: ReadonlySet<string>;
  readonly isForgotten: (handle: string) => boolean;
}

export async function loadLens(timeline: Timeline): Promise<Lens> {
  const profile = await getGwsEaProfile();
  return {
    timeline,
    timezone: zoneAt(timeline, Date.now()) ?? TIMEZONE,
    principalName: profile.principal_display_name ?? 'the principal',
    principal: principalRecognizer(profile.principal_emails),
    assistant: assistantAddressesOf(profile),
    isForgotten: await loadForgottenMatcher(),
  };
}

export function lensZoneAt(lens: Lens, at: string): string {
  return zoneAt(lens.timeline, Date.parse(at)) ?? lens.timezone;
}

/** Someone, by an address Google gave, in the host's own words. */
async function who(value: string, lens: Lens): Promise<string> {
  const address = normalizeAddress(value);
  if (address === undefined) return 'someone';
  if (lens.principal.has(address)) return lens.principalName;
  if (lens.assistant.has(address)) return 'the assistant';
  if (lens.isForgotten(`email:${address}`)) return FORGOTTEN;
  const [person] = (await findPeople(`email:${address}`)).people;
  return person?.name ?? address;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a failed read renders as: the operator's to fix, or worth reading again later. */
function unread(error: unknown): string {
  return isGoogleConnectionDown(error) ? NO_CONNECTION : UNREAD;
}

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** Never rejects: a read that fails or misses the deadline answers `ok: false`. */
async function within<T>(what: string, read: () => Promise<T>, deadlineMs = READ_DEADLINE_MS): Promise<Read<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_answer, fail) => {
    timer = setTimeout(() => fail(new Error(`No answer within ${deadlineMs} ms`)), deadlineMs);
  });
  /* eslint-disable no-catch-all/no-catch-all -- a source that fails or is late costs its own link's line, never the render */
  try {
    return { ok: true, value: await Promise.race([read(), late]) };
  } catch (error) {
    log.warn('A matter link could not be read', { link: what, reason: reasonOf(error) });
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Any link main can read, on a matter or not. */
type ReadableLink = Omit<MatterLink, 'linked_at'>;

/** A link as its source says it is: the host's own words, and what someone else wrote that comes with it, framed. */
interface LinkState {
  readonly line: string;
  readonly framed?: string;
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

async function threadState(threadKey: string, gmail: LiveSources['gmail'], lens: Lens): Promise<LinkState> {
  const thread = await getThread(threadKey);
  if (thread === undefined) return { line: 'no such thread' };
  if (thread.gmailThreadId === null) return { line: 'nothing sent yet' };
  const messages = await gmail.getThread(thread.gmailThreadId);
  if (messages === undefined) return { line: 'no longer in Gmail' };
  const latest = messages.filter((message) => !(message.labelIds ?? []).includes('DRAFT')).at(-1);
  if (latest === undefined) return { line: 'no messages yet' };

  const mail = parseGmailMessage(latest);
  const at = mail.receivedAt ?? new Date(headerValues(mail.headers, 'Date')[0] ?? '');
  const when = Number.isNaN(at.getTime())
    ? 'latest'
    : `latest ${formatLocalTime(at.toISOString(), lensZoneAt(lens, at.toISOString()))}`;
  const fromAsWritten = oneLine(decodeEncodedWords(headerValues(mail.headers, 'From').join(', ')));
  const written = parseAddressList(fromAsWritten) ?? [];
  if (written.some(({ address }) => lens.isForgotten(`email:${address}`))) {
    return { line: `${when}, from ${FORGOTTEN}: waiting on us` };
  }

  const excerpt = latest.snippet === undefined ? '' : oneLine(htmlToText(latest.snippet));
  const said = [
    ...(mail.subject === '' ? [] : [`Subject: ${mail.subject}`]),
    ...(fromAsWritten === '' ? [] : [`From: ${fromAsWritten}`]),
    ...(excerpt === '' ? [] : [`Excerpt: ${excerpt}`]),
  ];
  const framed = said.length === 0 ? {} : { framed: untrusted(said.join('\n'), FRAME_LIMIT) };
  if (mail.labelIds.includes('SENT')) return { line: `${when}, sent by the assistant: waiting on them`, ...framed };
  if (lens.principal.has(mail.from?.address)) {
    return { line: `${when}, from ${lens.principalName}'s address: waiting on them`, ...framed };
  }
  return { line: `${when}, from them: waiting on us`, ...framed };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** A date, `YYYY-MM-DD`, as the principal reads it. */
function day(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/** In the principal's zone: an end on the same day by its time alone; an all-day event by its days. */
function eventTime(start: EventTime | undefined, end: EventTime | undefined, lens: Lens): string | undefined {
  if (start?.dateTime !== undefined) {
    const timezone = lensZoneAt(lens, start.dateTime);
    const from = formatLocalTime(start.dateTime, timezone);
    if (end?.dateTime === undefined) return from;
    // "Oct 14, 2026, 4:00 PM": the day, then after its last comma the time.
    const endZone = lensZoneAt(lens, end.dateTime);
    const to = formatLocalTime(end.dateTime, endZone);
    if (endZone !== timezone) return `${from} (${timezone}) to ${to} (${endZone})`;
    const cut = to.lastIndexOf(', ');
    const sameDay = from.slice(0, from.lastIndexOf(', ')) === to.slice(0, cut);
    return `${from} to ${sameDay ? to.slice(cut + 2) : to}`;
  }
  if (start?.date === undefined) return undefined;
  // An all-day event ends the day after its last.
  const last =
    end?.date === undefined
      ? start.date
      : new Date(Date.parse(`${end.date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  return last > start.date ? `${day(start.date)} to ${day(last)}, all day` : `${day(start.date)}, all day`;
}

const ANSWERS = [
  ['declined', 'declined'],
  ['tentative', 'maybe'],
  ['accepted', 'accepted'],
  ['needsAction', 'no answer yet'],
] as const;

/** Each answer the guests gave, with who gave it; rooms are no one. */
async function answers(attendees: readonly EventAttendee[], lens: Lens): Promise<string[]> {
  const guests = await Promise.all(
    attendees.flatMap((attendee) =>
      attendee.resource === true || attendee.email === undefined
        ? []
        : [who(attendee.email, lens).then((name) => ({ name, answer: attendee.responseStatus }))],
    ),
  );
  return ANSWERS.flatMap(([answer, label]) => {
    const names = guests.filter((guest) => guest.answer === answer).map((guest) => guest.name);
    if (names.length === 0) return [];
    const rest = names.length - GUESTS_NAMED;
    return [`${label}: ${names.slice(0, GUESTS_NAMED).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`];
  });
}

function hasForgottenEventPerson(event: DetailedEvent, lens: Lens): boolean {
  const emails = [
    event.organizer?.email,
    event.creator?.email,
    ...(event.attendees ?? []).map((attendee) => attendee.email),
  ];
  return emails.some((email) => {
    if (email === undefined) return false;
    const address = normalizeAddress(email) ?? email.trim().toLowerCase();
    return address !== '' && lens.isForgotten(`email:${address}`);
  });
}

function eventFramed(event: DetailedEvent, lens: Lens): { readonly framed?: string } {
  if (event.attendeesOmitted === true || hasForgottenEventPerson(event, lens)) return {};
  const title = event.summary === undefined ? '' : oneLine(event.summary);
  const place = event.location === undefined ? '' : oneLine(event.location);
  const said = [...(title === '' ? [] : [`Title: ${title}`]), ...(place === '' ? [] : [`Place: ${place}`])];
  return said.length === 0 ? {} : { framed: untrusted(said.join('\n'), FRAME_LIMIT, 'google_calendar') };
}

async function eventState(reference: string, calendar: LiveSources['calendar'], lens: Lens): Promise<LinkState> {
  const slash = reference.indexOf('/');
  const calendarId = reference.slice(0, slash);
  const eventId = reference.slice(slash + 1);
  const entry = await calendar.getCalendar(calendarId);
  const owner = entry === undefined ? undefined : ownerOf(entry, lens.principal, lens.assistant);
  if (entry === undefined || owner === undefined) return { line: 'not on a principal or assistant calendar' };
  if (!isReadable(entry)) {
    return {
      line:
        entry.accessRole === 'freeBusyReader'
          ? 'calendar is free/busy only; event details unavailable'
          : 'calendar access is not readable',
    };
  }
  const event = await calendar.getEventDetail(calendarId, eventId);
  if (event === undefined) return { line: 'not on the calendar' };
  const time = eventTime(event.start, event.end, lens);
  const parts = time === undefined ? [] : [time];
  const framed = eventFramed(event, lens);
  if (event.status === 'cancelled') return { line: [...parts, 'cancelled'].join('; '), ...framed };
  if (event.status === 'confirmed' || event.status === 'tentative') parts.push(event.status);
  parts.push(...(await answers(event.attendees ?? [], lens)));
  return { line: parts.join('; '), ...framed };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Undefined when Drive's final word is that the assistant does not see them, as on a file it can only view. */
async function commentsOn(fileId: string, drive: LiveSources['drive']): Promise<DriveComment[] | undefined> {
  try {
    return await drive.listComments(fileId);
  } catch (error) {
    if (error instanceof GoogleApiError && !error.retryable && !isDriveRateLimit(error)) return undefined;
    throw error;
  }
}

function forAssistant(comments: readonly DriveComment[], assistant: ReadonlySet<string>): DriveComment[] {
  return comments
    .filter(
      (comment) =>
        comment.resolved !== true &&
        [comment.assigneeEmailAddress, ...(comment.mentionedEmailAddresses ?? [])].some(
          (address) => address !== undefined && assistant.has(address.toLowerCase()),
        ),
    )
    .sort((left, right) => (right.modifiedTime ?? '').localeCompare(left.modifiedTime ?? ''));
}

async function changed(file: DriveFile, lens: Lens): Promise<string[]> {
  if (file.modifiedTime === undefined) return [];
  const at = formatLocalTime(file.modifiedTime, lensZoneAt(lens, file.modifiedTime));
  const by = file.lastModifyingUser?.emailAddress;
  return [by === undefined ? `changed ${at}` : `changed ${at} by ${await who(by, lens)}`];
}

async function fileState(fileId: string, drive: LiveSources['drive'], lens: Lens): Promise<LinkState> {
  const [read, comments] = await Promise.all([
    within(`file ${fileId}`, () => drive.getFile(fileId)),
    within(`comments on file ${fileId}`, () => commentsOn(fileId, drive)),
  ]);
  if (!read.ok) return { line: unread(read.error) };
  const file = read.value;
  if (file === undefined) return { line: 'gone, or not shared with the assistant' };

  const parts = [...(file.trashed === true ? ['in the trash'] : []), ...(await changed(file, lens))];
  const open = comments.ok && comments.value !== undefined ? forAssistant(comments.value, lens.assistant) : [];
  if (!comments.ok) {
    parts.push(`comments: ${unread(comments.error)}`);
  } else if (comments.value !== undefined && file.mimeType !== FOLDER_MIME_TYPE) {
    const latest = open[0]?.modifiedTime;
    parts.push(
      open.length === 0
        ? 'no open comments for the assistant'
        : `${open.length} open comment${open.length === 1 ? '' : 's'} for the assistant` +
            (latest === undefined ? '' : `, the latest ${formatLocalTime(latest, lensZoneAt(lens, latest))}`),
    );
  }
  const said = [
    ...(file.name === undefined ? [] : [`Title: ${file.name}`]),
    ...open.slice(0, COMMENTS_SHOWN).map((comment) => `Comment: ${oneLine(comment.content ?? '')}`),
  ];
  return {
    line: parts.join('; '),
    ...(said.length === 0 ? {} : { framed: untrusted(said.join('\n'), FRAME_LIMIT, 'drive') }),
  };
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

async function personState(personId: string, lens: Lens): Promise<LinkState> {
  const person = await getPerson(personId);
  if (person === undefined) return { line: 'no record of them' };
  if (person.identities.some((identity) => lens.isForgotten(identity.handle))) return { line: FORGOTTEN };
  return { line: person.name };
}

// ---------------------------------------------------------------------------
// A link's lines
// ---------------------------------------------------------------------------

async function linkState(link: ReadableLink, sources: LiveSources, lens: Lens): Promise<LinkState> {
  const what = `${link.kind} ${link.reference}`;
  const settled = async (read: () => Promise<LinkState>): Promise<LinkState> => {
    const state = await within(what, read);
    return state.ok ? state.value : { line: unread(state.error) };
  };
  switch (link.kind) {
    case 'chat': {
      const started = Date.now();
      const chatRead = await within(what, () => readChatLink(link.reference));
      if (!chatRead.ok) return { line: unread(chatRead.error) };
      const chat = chatRead.value;
      if (chat === undefined) return { line: 'no such chat' };
      let transportSuffix = '';
      if (chat.channel_type === 'whatsapp' && sources.whatsappTransport !== undefined) {
        const remaining = Math.max(0, READ_DEADLINE_MS - (Date.now() - started));
        const transport = await within('whatsapp transport', sources.whatsappTransport, remaining);
        if (!transport.ok) transportSuffix = `; WhatsApp ${UNREAD}`;
        else if (transport.value !== undefined) transportSuffix = `; WhatsApp ${transport.value}`;
      }
      return {
        line: `${chat.state}; ${chat.member_count} member${chat.member_count === 1 ? '' : 's'}; served by ${chat.serving_agent_group_id}${transportSuffix}`,
        ...(chat.name === null ? {} : { framed: untrusted(`Name: ${chat.name}`, FRAME_LIMIT, 'chat') }),
      };
    }
    case 'job':
      return settled(async () => {
        const view = await readBrowserJob(link.reference);
        if (!view) return { line: 'no such browser job' };
        const held = view.held_sites.length === 0 ? '' : `; sites: ${view.held_sites.join(', ')}`;
        const payment = view.open_payment
          ? `; ${view.open_payment.state === 'requires_action' ? 'payment step-up' : 'payment'} awaiting the principal via ${view.open_payment.provider}: ${view.open_payment.site}${view.open_payment.total ? `, ${view.open_payment.total}` : ''}${view.open_payment.expires ? `, until ${view.open_payment.expires}` : ''}`
          : '';
        const takeover = view.open_takeover
          ? `; security check awaiting the principal: ${view.open_takeover.site}, until ${view.open_takeover.expires}`
          : '';
        const unconfirmed = (view.unconfirmed ?? [])
          .map(
            (attempt) =>
              `; unconfirmed ${attempt.what}${attempt.total ? ` for ${attempt.total}` : ''}, pressed ${attempt.pressed} (attempt ${attempt.attempt_id})`,
          )
          .join('');
        return {
          line: `${view.state}${held}${payment}${takeover}${unconfirmed}`,
          ...(view.last_report
            ? {
                framed: `  Last report ${formatLocalTime(view.last_report.at, lensZoneAt(lens, view.last_report.at))}:\n${untrusted(view.last_report.text, FRAME_LIMIT, 'browser')}`,
              }
            : {}),
        };
      });
    case 'thread':
      return settled(() => threadState(link.reference, sources.gmail, lens));
    case 'event':
      return settled(() => eventState(link.reference, sources.calendar, lens));
    case 'file':
      return fileState(link.reference, sources.drive, lens);
    case 'person':
      return settled(() => personState(link.reference, lens));
    case 'memory':
      return { line: '' };
    default: {
      const unreachable: never = link.kind;
      throw new Error(`Unknown link kind: ${String(unreachable)}`);
    }
  }
}

/** Who works the link besides `main`, and the account it last left on a thread or chat. */
async function handlerLines(link: ReadableLink, sources: LiveSources, lens: Lens): Promise<string[]> {
  if (link.handler === null) return [];
  const handled = `  handled by ${link.handler}`;
  if (link.kind === 'chat') {
    return link.account === undefined
      ? [handled]
      : [
          `${handled}; its account, ${formatLocalTime(link.account.at, lensZoneAt(lens, link.account.at))}:`,
          untrusted(link.account.text, CHAT_ACCOUNT_MAX, link.handler),
        ];
  }
  const accountOf = sources.threadAccount;
  if (link.kind !== 'thread' || accountOf === undefined) return [handled];
  const sendsOf = sources.outsideSends;
  const [account, sends] = await Promise.all([
    within(`account on ${link.reference}`, () => accountOf(link.reference)),
    sendsOf && within(`sends in ${link.reference}`, () => sendsOf(link.reference)),
  ]);
  const when = (at: string): string => formatLocalTime(at, lensZoneAt(lens, at));
  const sent = sends?.ok ? [`  ${outsideSendsWords(sends.value, when)}`] : [];
  if (!account.ok) return [`${handled}; its account: ${UNREAD}`, ...sent];
  if (account.value === undefined) return [handled, ...sent];
  return [
    `${handled}; its account, ${when(account.value.at)}:`,
    untrusted(account.value.text, THREAD_ACCOUNT_MAX, link.handler),
    ...sent,
  ];
}

export async function readLinks(links: readonly ReadableLink[], sources: LiveSources, lens: Lens): Promise<string[]> {
  const calendarCache = new Map<string, Promise<CalendarEntry | undefined>>();
  const readTransport = sources.whatsappTransport;
  let transportPromise: Promise<WhatsAppTransportState | undefined> | undefined;
  const cachedSources: LiveSources = {
    ...sources,
    calendar: {
      getCalendar: (calendarId: string) => {
        const cached = calendarCache.get(calendarId);
        if (cached !== undefined) return cached;
        const pending = sources.calendar.getCalendar(calendarId);
        calendarCache.set(calendarId, pending);
        return pending;
      },
      getEvent: (calendarId, eventId) => sources.calendar.getEvent(calendarId, eventId),
      getEventDetail: (calendarId, eventId) => sources.calendar.getEventDetail(calendarId, eventId),
    },
    ...(readTransport === undefined
      ? {}
      : {
          whatsappTransport: () => {
            transportPromise ??= readTransport();
            return transportPromise;
          },
        }),
  };
  return Promise.all(
    links.map(async (link) => {
      const [state, handled] = await Promise.all([
        linkState(link, cachedSources, lens),
        handlerLines(link, cachedSources, lens),
      ]);
      return [
        `- ${link.kind} ${link.reference}${state.line === '' ? '' : `: ${state.line}`}`,
        ...(state.framed === undefined ? [] : [state.framed]),
        ...handled,
      ].join('\n');
    }),
  );
}

// ---------------------------------------------------------------------------
// Who is on an event or a file, for a forget
// ---------------------------------------------------------------------------

/** An event or a file: the links whose people only Google knows. */
export type EventOrFile = LinkRef & { readonly kind: 'event' | 'file' };

export function isEventOrFile<T extends LinkRef>(link: T): link is T & EventOrFile {
  return link.kind === 'event' || link.kind === 'file';
}

function present(address: string | undefined): address is string {
  return address !== undefined;
}

async function eventAddresses(reference: string, calendar: LiveSources['calendar']): Promise<string[]> {
  const slash = reference.indexOf('/');
  const event = await calendar.getEvent(reference.slice(0, slash), reference.slice(slash + 1));
  if (event === undefined) return [];
  return [event.organizer?.email, ...(event.attendees ?? []).map((attendee) => attendee.email)].filter(present);
}

/** Empty when Drive's final word is that the assistant may not read the list, as on a file it cannot share. */
async function accessTo(fileId: string, drive: LiveSources['drive']): Promise<DrivePermission[]> {
  try {
    return await drive.listPermissions(fileId);
  } catch (error) {
    if (error instanceof GoogleApiError && !error.retryable && !isDriveRateLimit(error)) return [];
    throw error;
  }
}

async function fileAddresses(fileId: string, drive: LiveSources['drive']): Promise<string[]> {
  const [file, access] = await Promise.all([drive.getFile(fileId), accessTo(fileId, drive)]);
  if (file === undefined) return [];
  return [
    ...(file.owners ?? []).map((owner) => owner.emailAddress),
    file.sharingUser?.emailAddress,
    file.lastModifyingUser?.emailAddress,
    ...access.map((permission) => permission.emailAddress),
  ].filter(present);
}

/** One whose source fails or is late counts as theirs: only a read could say it is not. */
export async function linksOn(
  links: readonly EventOrFile[],
  isTheirs: (address: string) => boolean,
  sources: Pick<LiveSources, 'calendar' | 'drive'> = hostSources(),
): Promise<EventOrFile[]> {
  const on = await Promise.all(
    links.map(async (link) => {
      const addresses = await within(`${link.kind} ${link.reference}`, () =>
        link.kind === 'event'
          ? eventAddresses(link.reference, sources.calendar)
          : fileAddresses(link.reference, sources.drive),
      );
      return !addresses.ok || addresses.value.some(isTheirs);
    }),
  );
  return links.filter((_link, index) => on[index]);
}
