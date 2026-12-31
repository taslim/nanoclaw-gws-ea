import fs from 'node:fs';
import { DateTime } from 'luxon';
import { parseClockTimeline, readWeekViewFile, timelineZoneAt, WEEK_VIEW_FILE } from './clock.js';
import { HOOK_OUTPUT_CHARACTERS, readHookEvent, runContextHook, writeOutput } from './hook-io.js';
import {
  fingerprint,
  readDelivered,
  recordDelivered,
  validDays,
  validSections,
  type DeliveredView,
  type ViewDay,
} from './state.js';

export const WEEK_VIEW_HOOK_COMMAND = 'bun /app/src/week-view/hook.ts';
const PROJECT_DOCUMENT = '/workspace/agent/CLAUDE.md';
/** Claude Code skips a larger project document, so it then holds no Manual at all. */
const PROJECT_DOCUMENT_MAX_BYTES = 4 * 1_048_576;
const STALE_AFTER_MS = 2 * 60 * 60_000;
const DIFF_CHARACTERS = 4_000;
/** The clock line, the coming-days heading and the breaks between parts. */
const FRAME_CHARACTERS = 250;
/** The host's MANUAL_FRONT_PAGE_BUDGET_CHARS. */
const MANUAL_CHARACTERS = 9_000;

/** The days as far as they fit, nearest first and each entry whole, for a turn whose Manual edits take the room. */
function daysWithin(days: readonly ViewDay[], limit: number): string {
  const lines: string[] = [];
  let room = limit - 45;
  const fits = (text: string): boolean => {
    if (text.length + 1 > room) return false;
    lines.push(text);
    room -= text.length + 1;
    return true;
  };
  for (const [index, day] of days.entries()) {
    if (!fits(`${index ? '\n' : ''}${day.header}`)) return [...lines, '\nLater days: use days'].join('\n');
    for (const entry of day.entries)
      if (!fits(entry.text)) return [...lines, 'More that day and after: use days'].join('\n');
  }
  return lines.join('\n');
}

/** A matter that left is named by its id alone: the principal may have had the person in its title forgotten. */
function goneName({ id, text }: ViewDay['entries'][number]): string {
  return id.startsWith('matter:') ? `Matter ${id.slice('matter:'.length)}` : text;
}

function dayChanges(previous: DeliveredView | undefined, days: readonly ViewDay[], limit: number): string {
  const changes: string[] = [];
  for (const day of days) {
    const held = previous?.days.find((entry) => entry.date === day.date);
    if (held?.version !== day.version) changes.push(day.header);
    const heldVersions = new Map(held?.entries.map((entry) => [entry.id, entry.version]));
    const currentIds = new Set(day.entries.map((entry) => entry.id));
    for (const entry of day.entries)
      if (heldVersions.get(entry.id) !== entry.version) changes.push(`${day.date}: ${entry.text}`);
    for (const old of held?.entries ?? [])
      if (!currentIds.has(old.id)) changes.push(`${day.date}: no longer shown: ${goneName(old)}`);
  }
  const lines: string[] = [];
  let size = 0;
  for (const change of changes) {
    if (size + change.length + 45 > limit) break;
    lines.push(change);
    size += change.length + 1;
  }
  if (lines.length < changes.length) lines.push(`+${changes.length - lines.length} more`);
  return lines.join('\n');
}

function projectDocument(file: string): string {
  try {
    return fs.statSync(file).size > PROJECT_DOCUMENT_MAX_BYTES ? '' : fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The Manual sections this session does not hold. A fresh context holds only its project document, composed
 * when the container started; otherwise the session holds what it last received.
 */
function manualChanges(sections: readonly string[], held: readonly string[] | undefined, file: string): string {
  const document = held === undefined ? `\n\n${projectDocument(file)}\n\n` : '';
  const changed = sections.filter((section) =>
    held === undefined ? !document.includes(`\n\n${section}\n\n`) : !held.includes(section),
  );
  return changed.length ? `Principal Manual sections changed (current text)\n${changed.join('\n\n')}` : '';
}

function run(): void {
  const event = readHookEvent();
  if (!event) return;
  const { sessionId: id, start, fresh } = event;
  const value = readWeekViewFile(process.argv[2] ?? WEEK_VIEW_FILE);
  const asOf = typeof value?.asOf === 'string' ? value.asOf : 'unknown';
  const clock = parseClockTimeline(value?.timeline);
  const now = Date.now();
  const parsedAsOf = Date.parse(asOf);
  if (
    !value ||
    value.schema !== 1 ||
    typeof value.version !== 'string' ||
    typeof value.text !== 'string' ||
    value.text.length > 8_000 ||
    !validSections(value.manual) ||
    value.manual.join('\n\n').length > MANUAL_CHARACTERS ||
    !validDays(value.days) ||
    !clock ||
    !Number.isFinite(parsedAsOf)
  ) {
    writeOutput(
      `view as of ${
        Number.isFinite(parsedAsOf)
          ? DateTime.fromISO(asOf)
              .setZone(process.env.TZ ?? 'UTC')
              .toFormat('yyyy-MM-dd HH:mm ZZZZ')
          : 'unknown'
      } unavailable; use days`,
    );
    return;
  }
  const stateDir = process.argv[3];
  const previous = id ? readDelivered(id, stateDir) : undefined;
  const zone = timelineZoneAt(clock, now) ?? process.env.TZ ?? 'UTC';
  const formatNow = (): string => {
    const local = DateTime.fromMillis(now, { zone });
    const night = local.hour >= 22 || local.hour < 7;
    return `Now: ${local.toFormat('yyyy-MM-dd HH:mm')} (${zone}; ${night ? 'night' : 'day'}; default night 22:00–07:00)`;
  };
  if (now - parsedAsOf > STALE_AFTER_MS) {
    const manual = manualChanges(
      value.manual,
      fresh ? undefined : previous?.manual,
      process.argv[4] ?? PROJECT_DOCUMENT,
    );
    const unavailable = `view as of ${DateTime.fromISO(asOf).setZone(zone).toFormat('yyyy-MM-dd HH:mm ZZZZ')} unavailable; use days`;
    writeOutput([formatNow(), [unavailable, manual].filter(Boolean).join('\n\n')].filter(Boolean).join('\n'));
    if (id)
      recordDelivered(
        id,
        { fingerprint: '', days: fresh ? [] : (previous?.days ?? []), manual: value.manual },
        stateDir,
      );
    return;
  }
  const snapshot: DeliveredView = {
    fingerprint: fingerprint([
      value.days.map((day) => [day.date, day.version, day.entries.map((entry) => [entry.id, entry.version])]),
      value.manual,
      clock,
    ]),
    days: value.days,
    manual: value.manual,
  };
  if (start && !fresh && snapshot.fingerprint === previous?.fingerprint) return;
  const manual = manualChanges(value.manual, fresh ? undefined : previous?.manual, process.argv[4] ?? PROJECT_DOCUMENT);
  const room = HOOK_OUTPUT_CHARACTERS - FRAME_CHARACTERS - manual.length;
  const days =
    start || !previous?.days.length
      ? `Coming days (as of ${DateTime.fromISO(asOf).setZone(zone).toFormat('yyyy-MM-dd HH:mm')})\n${
          value.text.length <= room ? value.text : daysWithin(value.days, room)
        }`
      : dayChanges(previous, value.days, Math.min(DIFF_CHARACTERS, room));
  writeOutput([formatNow(), [days, manual].filter(Boolean).join('\n\n')].filter(Boolean).join('\n'));
  if (id) recordDelivered(id, snapshot, stateDir);
}

if (import.meta.main) runContextHook(run);
