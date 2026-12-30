/**
 * What main sees before a new email thread starts with someone it already has one with: each earlier thread, read as
 * it stands now, so continuing it or starting apart from it is a choice and never an oversight. Whether an old
 * thread fits is main's to judge; the host only makes sure it looked.
 */
import type { RoutingContext } from '../gws-ea-inbox/route-mail.js';
import {
  recentThreadsWith,
  THREAD_HANDLER,
  threadAddresses,
  type Placement,
  type RecentThread,
} from '../gws-ea-inbox/thread-map.js';
import { latestMatterOfThread } from '../gws-ea-matters/db.js';
import { hostSources, loadLens, readLinks, type Lens } from '../gws-ea-matters/live.js';

/** Past this a thread is told of only while it sits in an open matter. */
const RECENT_MS = 60 * 24 * 60 * 60_000;
const THREADS_SHOWN = 3;

const SITS: Readonly<Record<Placement, string>> = {
  unplaced: 'not placed yet',
  matter: 'an open matter',
  nowhere: 'no open matter',
};

async function describe(thread: RecentThread, lens: Lens) {
  const { threadKey } = thread;
  const [addresses, matter, [now = '']] = await Promise.all([
    threadAddresses(threadKey),
    latestMatterOfThread(threadKey),
    readLinks(
      [{ kind: 'thread', reference: threadKey, handler: thread.handedOver ? THREAD_HANDLER : null }],
      hostSources(),
      lens,
    ),
  ]);
  const people = addresses.filter(
    ({ address, source }) =>
      source !== 'written' && !lens.assistant.has(address) && !lens.isForgotten(`email:${address}`),
  );
  return {
    thread_key: threadKey,
    people: [...new Set(people.map(({ address }) => address))],
    sits_in: SITS[thread.placement],
    ...(matter && { matter: `${matter.id} "${matter.title}", ${matter.open ? 'open' : 'closed'}` }),
    now,
  };
}

/** The latest threads with any of these people, or none once main has named every one of them in `apart`. */
export async function threadsToLookAt(
  people: readonly string[],
  apart: ReadonlySet<string>,
  at: Date,
): Promise<readonly RecentThread[]> {
  const since = new Date(at.getTime() - RECENT_MS).toISOString();
  const threads = await recentThreadsWith(people, since, THREADS_SHOWN);
  return threads.every(({ threadKey }) => apart.has(threadKey)) ? [] : threads;
}

/** Each thread as its sources say it is now, for main alone. */
export async function describeThreads(threads: readonly RecentThread[], context: RoutingContext) {
  const lens = await loadLens(context.timeline);
  return Promise.all(threads.map((thread) => describe(thread, lens)));
}
