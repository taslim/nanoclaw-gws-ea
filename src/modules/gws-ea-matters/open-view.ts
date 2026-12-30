/**
 * What main's conversations hold of its open work, so it knows a matter exists before it answers about it or
 * opens another. `container/agent-runner/src/week-view/matters-hook.ts` prints it.
 *
 * It reads only the matters store, so a Google outage never hides it. State is compared on a timer rather than
 * signalled by each write, because a forget deletes matters without going through one.
 */
import { setTimeout as delay } from 'node:timers/promises';

import { retriedWork } from '../../retried-work.js';
import { cap } from '../gws-ea-inbox/untrusted.js';
import { listOpenMatters, type OpenMatterSummary } from './db.js';
import { writeMainSnapshot } from './main-snapshot.js';

export const OPEN_MATTERS_NAME = 'open-matters.json';
/** With the hook's heading, under the 10,000 characters Claude Code takes from one hook before it cuts to a preview. */
const TEXT_CHARACTERS = 8_000;
const LOOP_CHARACTERS = 160;
const INTERVAL_MS = 5_000;
const RETRY_MS = 60_000;
const publishing = retriedWork('Open matters could not be published');

export interface OpenMattersView {
  readonly schema: 1;
  readonly text: string;
  /** Every open matter, those `text` had no room for included, so none of them ever reads as closed. */
  readonly matters: readonly { readonly id: string; readonly text: string }[];
}

interface Entry {
  readonly id: string;
  readonly name: string;
  readonly loop: string;
}

function entriesOf(matters: readonly OpenMatterSummary[]): Entry[] {
  const loop = (text: string): string => `: ${cap(text.replace(/\s+/gu, ' '), LOOP_CHARACTERS)}`;
  return matters.flatMap((matter) => [
    { id: matter.id, name: `${matter.id} "${matter.title}"`, loop: loop(matter.open_loop) },
    ...matter.strands.map((strand) => ({
      id: strand.id,
      name: `${strand.id} "${strand.title}", part of ${matter.id}`,
      loop: loop(strand.open_loop),
    })),
  ]);
}

/** Titles before open loops: a quiet old matter is the one most easily forgotten, so it keeps its name in a full list. */
export function renderOpenMattersView(matters: readonly OpenMatterSummary[]): OpenMattersView {
  const entries = entriesOf(matters);
  const more = (count: number): string => `+${count} more; ncl matters list`;
  let room = TEXT_CHARACTERS - more(entries.length).length;
  const lines: string[] = [];
  for (const { name } of entries) {
    if (name.length + 1 > room) break;
    lines.push(name);
    room -= name.length + 1;
  }
  const omitted = entries.length - lines.length;
  for (const [index, { loop }] of entries.slice(0, lines.length).entries()) {
    if (loop.length > room) break;
    lines[index] += loop;
    room -= loop.length;
  }
  return {
    schema: 1,
    text: [...lines, ...(omitted > 0 ? [more(omitted)] : [])].join('\n'),
    matters: entries.map(({ id, name, loop }) => ({ id, text: `${name}${loop}` })),
  };
}

export function createOpenMattersPublisher(): () => Promise<void> {
  let published: string | undefined;
  return async () => {
    const contents = `${JSON.stringify(renderOpenMattersView(await listOpenMatters()))}\n`;
    await writeMainSnapshot(OPEN_MATTERS_NAME, () => contents, contents === published);
    published = contents;
  };
}

export async function keepOpenMattersPublished(signal: AbortSignal): Promise<void> {
  const publish = createOpenMattersPublisher();
  while (!signal.aborted) {
    let wait = INTERVAL_MS;
    /* eslint-disable no-catch-all/no-catch-all -- a background loop: the previous list remains and the next pass tries again */
    try {
      await publish();
      publishing.over();
    } catch (error) {
      wait = RETRY_MS;
      publishing.failed({ err: error });
    }
    /* eslint-enable no-catch-all/no-catch-all */
    await delay(wait, undefined, { signal }).catch(() => undefined);
  }
}
