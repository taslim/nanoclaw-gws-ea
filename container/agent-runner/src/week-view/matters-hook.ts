import { readWeekViewFile } from './clock.js';
import { readHookEvent, runContextHook, writeOutput } from './hook-io.js';
import { fingerprint, forgetHeldMatters, isRecord, readHeldMatters, recordHeldMatters } from './state.js';

export const OPEN_MATTERS_HOOK_COMMAND = 'bun /app/src/week-view/matters-hook.ts';
const OPEN_MATTERS_FILE = '/workspace/open-matters.json';
const CHANGE_CHARACTERS = 4_000;
const UNAVAILABLE = 'Open matters unavailable; use ncl matters list';

interface OpenMatters {
  readonly text: string;
  readonly matters: readonly { readonly id: string; readonly text: string }[];
}

function parseOpenMatters(value: Record<string, unknown> | null): OpenMatters | undefined {
  if (value?.schema !== 1 || typeof value.text !== 'string' || !Array.isArray(value.matters)) return undefined;
  const matters: { id: string; text: string }[] = [];
  for (const entry of value.matters as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.text !== 'string') return undefined;
    matters.push({ id: entry.id, text: entry.text });
  }
  return { text: value.text, matters };
}

/**
 * What changed since `held`, and what the session holds once it is told; changes past the limit wait for a later turn.
 * A matter that left is named by its id alone: the principal may have had the person in its title forgotten.
 */
function changes(held: ReadonlyMap<string, string>, open: OpenMatters, versions: ReadonlyMap<string, string>) {
  const pending = [
    ...open.matters.filter(({ id }) => held.get(id) !== versions.get(id)),
    ...[...held.keys()].filter((id) => !versions.has(id)).map((id) => ({ id, text: `${id}: no longer open` })),
  ];
  const now = new Map(held);
  const lines: string[] = [];
  let size = 0;
  for (const { id, text } of pending) {
    if (size + text.length > CHANGE_CHARACTERS) break;
    lines.push(text);
    size += text.length + 1;
    const version = versions.get(id);
    if (version === undefined) now.delete(id);
    else now.set(id, version);
  }
  const waiting = pending.length - lines.length;
  if (waiting > 0) lines.push(`+${waiting} more changes; ncl matters list`);
  return { output: lines.length ? `Open matters changed:\n${lines.join('\n')}` : '', now };
}

function whole(open: OpenMatters): string {
  return open.matters.length
    ? `Open matters, each with what it waits on (read one with ncl matters get before you act on it):\n${open.text}`
    : 'Open matters: none.';
}

function run(): void {
  const event = readHookEvent();
  if (!event) return;
  const stateDir = process.argv[3];
  const open = parseOpenMatters(readWeekViewFile(process.argv[2] ?? OPEN_MATTERS_FILE));
  if (!open) {
    if (event.sessionId) forgetHeldMatters(event.sessionId, stateDir);
    writeOutput(UNAVAILABLE);
    return;
  }
  const held = event.sessionId && !event.fresh ? readHeldMatters(event.sessionId, stateDir) : undefined;
  const versions = new Map(open.matters.map(({ id, text }) => [id, fingerprint(text)]));
  const { output, now } = held ? changes(held, open, versions) : { output: whole(open), now: versions };
  if (output) writeOutput(output);
  if (event.sessionId) recordHeldMatters(event.sessionId, now, stateDir);
}

if (import.meta.main) runContextHook(run);
