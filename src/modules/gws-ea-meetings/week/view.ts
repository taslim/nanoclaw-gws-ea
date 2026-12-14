import { AnchoredDir } from '../../../anchored-dir.js';
import { findConversationSessions, getActiveSessions } from '../../../db/sessions.js';
import { sessionDir } from '../../../session-manager.js';
import { getOpenCloseRun } from '../../gws-ea-matters/close-runs.js';
import { getMainAgentGroupId } from '../../gws-ea-profile/db.js';
import type { Timeline } from '../../gws-ea-whereabouts/timeline.js';
import { checkWeek, presentFinding } from './checker.js';
import { digest, presentWeek, type Week } from './model.js';

export const WEEK_VIEW_NAME = 'week-view.json';
const VIEW_CHARACTERS = 8_000;
const TRACKED_CHARACTERS = 160_000;
export interface ViewEntry {
  readonly id: string;
  readonly text: string;
  readonly version: string;
}
export interface ViewDay {
  readonly date: string;
  readonly header: string;
  readonly version: string;
  readonly entries: readonly ViewEntry[];
}
export interface WeekView {
  readonly schema: 1;
  readonly version: string;
  readonly asOf: string;
  readonly text: string;
  readonly days: readonly ViewDay[];
  /** The Manual's current sections; the hook prints only those its session does not already hold. */
  readonly manual: readonly string[];
  /** Only what the session's clock reads. */
  readonly timeline: Pick<Timeline, 'homeZone' | 'base' | 'places' | 'rhythm' | 'stays' | 'legs'>;
}

const WRAPPER_ID = /(<<<(?:END_)?EXTERNAL_UNTRUSTED_CONTENT) id="[0-9a-f]+">>>/gu;
/** Every render wraps untrusted text under fresh random ids, so a version digests the text without them. */
const versionOf = (text: string): string => digest(text.replace(WRAPPER_ID, '$1>>>'));

export function renderWeekView(week: Week, asOf: string, manual: readonly string[]): WeekView {
  const shown = presentWeek(week);
  const findings = checkWeek(week);
  const entry = (id: string, text: string): ViewEntry => ({ id, text, version: versionOf(text) });
  const daySlices = shown.days.slice(0, 8).map((day, dayIndex) => {
    const rawDay = week.days[dayIndex];
    const header = `${day.date} — ${day.locality ?? 'place unknown'} (${day.zone ?? 'zone unknown'})\nWorking hours: ${day.workingHours ? `${day.workingHours.start}-${day.workingHours.end}` : 'not working'} (${day.workingHoursZone ?? 'zone unknown'})${day.workingHoursDefault ? '; default hours' : ''}\nKept time: ${day.keptTime.length ? day.keptTime.map((time) => `${time.start}-${time.end}`).join(', ') : 'none recorded'}`;
    const matterLinkedEvents: ViewEntry[] = [];
    const readableEvents: ViewEntry[] = [];
    const freeBusyEvents: ViewEntry[] = [];
    for (let i = 0; i < day.events.length; i++) {
      const event = day.events[i];
      const rawEvent = rawDay.events[i];
      const item = entry(
        `event:${event.key}`,
        `${event.start} to ${event.end}: ${event.title}${event.location ? `; place: ${event.location}` : ''}; event ${event.id} on calendar ${event.calendarId}`,
      );
      if (rawEvent?.freeBusyOnly) freeBusyEvents.push(item);
      else if (rawEvent?.linkedToOpenMatter) matterLinkedEvents.push(item);
      else readableEvents.push(item);
    }
    const matterEntries = day.matters.map((matter) =>
      entry(
        `matter:${matter.id}`,
        `Matter ${matter.id}: ${matter.title}${matter.due ? `; due ${matter.due}` : ''}${matter.needsMinutes ? `; needs ${matter.needsMinutes} minutes` : ''}`,
      ),
    );
    const findingEntries = findings
      .filter((finding) => finding.day === day.date || (finding.day === null && day === shown.days[0]))
      .map((finding) => entry(`finding:${finding.key}`, `Finding: ${presentFinding(finding, week)}`));
    const moveEntries = day.moves.map((move) =>
      entry(
        `move:${move.previousEventKey ?? 'start'}:${move.eventKey}`,
        `Move: ${move.from.label} to ${move.to.label}; ${move.minutes ?? 'unknown'} minutes${move.reserved ? '; time reserved' : '; no reserved time'}`,
      ),
    );
    return {
      date: day.date,
      header,
      version: versionOf(header),
      nonFreeBusy: [...matterLinkedEvents, ...readableEvents, ...matterEntries, ...findingEntries, ...moveEntries],
      freeBusy: freeBusyEvents,
    };
  });

  const allIndices = daySlices.map((_, index) => index);
  const nearIndices = allIndices.slice(0, 2);
  const farIndices = allIndices.slice(2);
  const nonFreeBusyLists = daySlices.map((day) => day.nonFreeBusy);
  const freeBusyLists = daySlices.map((day) => day.freeBusy);

  const allocatePasses = (accept: (dayIndex: number, candidate: ViewEntry) => void): void => {
    const roundRobin = (dayIndices: readonly number[], lists: readonly (readonly ViewEntry[])[]): void => {
      const maxLen = Math.max(0, ...dayIndices.map((day) => lists[day]?.length ?? 0));
      for (let index = 0; index < maxLen; index++) {
        for (const day of dayIndices) {
          const candidate = lists[day]?.[index];
          if (candidate) accept(day, candidate);
        }
      }
    };
    roundRobin(nearIndices, nonFreeBusyLists);
    roundRobin(farIndices, nonFreeBusyLists);
    roundRobin(nearIndices, freeBusyLists);
    roundRobin(farIndices, freeBusyLists);
  };

  const trackedEntries = daySlices.map((): ViewEntry[] => []);
  const trackedSet = new Set<ViewEntry>();
  let trackedUsed =
    2 +
    daySlices.reduce(
      (sum, day, index) =>
        sum +
        JSON.stringify({ date: day.date, header: day.header, version: day.version, entries: [] }).length +
        (index > 0 ? 1 : 0),
      0,
    );
  allocatePasses((dayIndex, candidate) => {
    const cost = JSON.stringify(candidate).length + (trackedEntries[dayIndex].length > 0 ? 1 : 0);
    if (trackedUsed + cost <= TRACKED_CHARACTERS) {
      trackedEntries[dayIndex].push(candidate);
      trackedSet.add(candidate);
      trackedUsed += cost;
    }
  });

  const moreText = (count: number): string => `+${count} more; use days`;
  const totalCount = daySlices.map((day) => day.nonFreeBusy.length + day.freeBusy.length);
  const shownEntries = daySlices.map((): ViewEntry[] => []);
  let textUsed =
    daySlices.reduce(
      (sum, day, index) =>
        sum + day.header.length + (totalCount[index] > 0 ? 1 + moreText(totalCount[index]).length : 0),
      0,
    ) +
    Math.max(0, daySlices.length - 1) * 2;
  allocatePasses((dayIndex, candidate) => {
    if (!trackedSet.has(candidate)) return;
    const omittedBefore = totalCount[dayIndex] - shownEntries[dayIndex].length;
    const omittedAfter = omittedBefore - 1;
    const moreDelta =
      omittedAfter === 0
        ? -(1 + moreText(omittedBefore).length)
        : moreText(omittedAfter).length - moreText(omittedBefore).length;
    const delta = 1 + candidate.text.length + moreDelta;
    if (textUsed + delta <= VIEW_CHARACTERS) {
      shownEntries[dayIndex].push(candidate);
      textUsed += delta;
    }
  });

  const days = daySlices.map((day, index): ViewDay => ({
    date: day.date,
    header: day.header,
    version: day.version,
    entries: trackedEntries[index],
  }));
  const text = daySlices
    .map((day, index) => {
      const omitted = totalCount[index] - shownEntries[index].length;
      return [
        day.header,
        ...shownEntries[index].map((item) => item.text),
        ...(omitted > 0 ? [moreText(omitted)] : []),
      ].join('\n');
    })
    .join('\n\n');
  const { homeZone, base, places, rhythm, stays, legs } = week.timeline;
  return {
    schema: 1,
    asOf,
    version: digest([
      asOf,
      days.map((day) => [day.date, day.version, day.entries.map((item) => [item.id, item.version])]),
      manual,
      week.timeline.version,
    ]),
    text,
    days,
    manual,
    timeline: { homeZone, base, places, rhythm, stays, legs },
  };
}

/**
 * Publish every conversation, and the evening close while it runs, before the matching change note can wake any
 * of them. A view whose version is unchanged goes only to sessions that have none yet.
 */
export async function writeWeekView(view: WeekView, unchanged = false): Promise<void> {
  const main = await getMainAgentGroupId();
  if (!main) return;
  let bytes: string | undefined;
  const sessions = await findConversationSessions(main);
  for (const session of await getActiveSessions())
    if (session.agent_group_id === main && (await getOpenCloseRun(session.id))) sessions.push(session);
  for (const session of sessions) {
    const dir = AnchoredDir.open(sessionDir(main, session.id), [], true);
    if (!dir) throw new Error('The conversation directory is unavailable');
    try {
      if (!unchanged || !dir.entries().includes(WEEK_VIEW_NAME))
        dir.replaceFile(WEEK_VIEW_NAME, (bytes ??= JSON.stringify(view) + '\n'));
    } finally {
      dir.close();
    }
  }
}
