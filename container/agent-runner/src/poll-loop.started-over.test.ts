import { afterEach, beforeEach, expect, it } from 'bun:test';

import { getUndeliveredMessages } from './db/messages-out.js';
import { clearContinuation, continuationDropped, getContinuation, setContinuation } from './db/session-state.js';
import type { RoutingContext } from './formatter.js';
import { closeSessionDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { ProviderEvent } from './providers/types.js';

const ROUTING: RoutingContext = {
  platformId: 'chan-1',
  channelType: 'whatsapp',
  threadId: null,
  inReplyTo: 'm1',
  batch: ['m1'],
} as RoutingContext;

beforeEach(() => {
  initTestSessionDb();
});
afterEach(() => closeSessionDb());

/** One query that starts, or resumes, `continuation` and answers `turns` turns. */
async function query(given: string | undefined, continuation: string, fresh: boolean, turns = 1): Promise<void> {
  async function* events(): AsyncGenerator<ProviderEvent> {
    for (let turn = 0; turn < turns; turn++) {
      yield { type: 'init', continuation, ...(fresh ? { fresh: true } : {}) };
      yield { type: 'result', text: '<internal>done</internal>' };
    }
  }
  await processQuery(
    { events: events(), push: () => {}, end: () => {}, abort: () => {} },
    ROUTING,
    [],
    'claude',
    undefined,
    'hi',
    given,
  );
}

const reports = () =>
  getUndeliveredMessages()
    .map((row) => JSON.parse(row.content) as { action?: string; continuation?: string })
    .filter((content) => content.action === 'session_started_over')
    .map((content) => content.continuation);

it('says nothing of a first conversation, or of one resumed under another id', async () => {
  await query(undefined, 'first', true);
  await query('first', 'first', false);
  await query('first', 'renamed', false);
  expect(reports()).toEqual([]);
});

it('reports a conversation given to the provider and not resumed, once however many turns follow', async () => {
  setContinuation('claude', 'old');
  await query('old', 'new', true, 3);
  expect(reports()).toEqual(['new']);
  expect(getContinuation('claude')).toBe('new');
});

it('reports a conversation dropped before the query, even when a container stopped in between', async () => {
  setContinuation('claude', 'old');
  clearContinuation('claude');
  // The next container finds no continuation, only the mark.
  expect(getContinuation('claude')).toBeUndefined();
  await query(undefined, 'new', true);
  expect(reports()).toEqual(['new']);
  expect(continuationDropped('claude')).toBe(false);

  await query('new', 'new', false);
  expect(reports()).toEqual(['new']);
});

it('marks nothing dropped when there was no conversation, and keeps each provider’s mark its own', () => {
  clearContinuation('claude');
  expect(continuationDropped('claude')).toBe(false);
  setContinuation('codex', 'thread');
  clearContinuation('codex');
  expect(continuationDropped('codex')).toBe(true);
  expect(continuationDropped('claude')).toBe(false);
});
