import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { ProviderEvent } from './providers/types.js';

// Newer Claude models return longer text between tool calls as a summary only.
// A message in it is lost while the model reports it sent, usually in an
// <internal> note that no other nudge sees.

const SUMMARY = 'The florist can do 2 PM; Morgan should say keep or move.';
const CLAIMED: ProviderEvent = { type: 'result', text: '<internal>I sent Morgan the florist update.</internal>' };
const DONE: ProviderEvent = { type: 'result', text: '<internal>done</internal>' };
const FULL = 'The florist can do 2 PM. Keep it, or move it to 5?';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('morgan', 'Morgan', 'channel', 'slack', 'channel-1')`,
  );
});
afterEach(() => closeSessionDb());

async function run(
  events: () => AsyncGenerator<ProviderEvent>,
  turn: { taskRun?: boolean; tasksOnly?: boolean } = {},
): Promise<string[]> {
  const pushes: string[] = [];
  await processQuery(
    { push: (message) => void pushes.push(message), end: () => {}, events: events(), abort: () => {} },
    { platformId: 'channel-1', channelType: 'slack', threadId: null, inReplyTo: 'm1', taskRun: false, ...turn },
    ['m1'],
    'claude',
    undefined,
    'prompt',
    undefined,
    true,
  );
  return pushes;
}

function sent(): string[] {
  return getUndeliveredMessages()
    .filter((row) => row.kind === 'chat')
    .map((row) => JSON.parse(row.content).text);
}

describe('text the API withheld between tool calls', () => {
  for (const turn of [{}, { tasksOnly: true }]) {
    it(`is reported to the model once, and its re-send is delivered (${JSON.stringify(turn)})`, async () => {
      const pushes = await run(async function* () {
        yield { type: 'withheld-text', summary: SUMMARY };
        yield CLAIMED;
        yield { type: 'withheld-text', summary: 'Sending it again.' };
        yield { type: 'text', text: `<message to="morgan">${FULL}</message>` };
        yield { type: 'result', text: `<message to="morgan">${FULL}</message>` };
      }, turn);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]).toContain(`<undelivered_text>${SUMMARY}</undelivered_text>`);
      expect(sent()).toEqual([FULL]);
    });
  }

  it('quotes what did go out, so a message already sent another way is not repeated', async () => {
    const pushes = await run(async function* () {
      yield { type: 'withheld-text', summary: SUMMARY };
      await writeMessageOut({
        id: 'tool-send',
        kind: 'chat',
        platform_id: 'channel-1',
        channel_type: 'slack',
        content: JSON.stringify({ text: FULL }),
      });
      yield CLAIMED;
      yield DONE;
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain(`<sent_message to="morgan">${FULL}</sent_message>`);
    expect(sent()).toEqual([FULL]);
  });

  it('quotes each withheld text, so a long working note never hides the message after it', async () => {
    const pushes = await run(async function* () {
      yield { type: 'withheld-text', summary: 'Checking the calendar. '.repeat(20) };
      yield { type: 'withheld-text', summary: SUMMARY };
      yield CLAIMED;
      yield DONE;
    });
    expect(pushes[0]).toContain(`<undelivered_text>${SUMMARY}</undelivered_text>`);
  });

  it('joins the correction of a refused per-thread block instead of adding a second one', async () => {
    getInboundDb().exec(
      `INSERT INTO destinations (name, display_name, type, agent_group_id, session_mode)
       VALUES ('browser', 'Browser', 'agent', 'ag-browser', 'per-thread')`,
    );
    const pushes = await run(async function* () {
      yield { type: 'withheld-text', summary: SUMMARY };
      yield { type: 'result', text: '<message to="browser">Find a florist open late.</message>' };
      yield DONE;
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('Your message blocks to browser were not delivered');
    expect(pushes[0]).toContain(`<undelivered_text>${SUMMARY}</undelivered_text>`);
  });

  it('is forgotten at the turn boundary', async () => {
    const pushes = await run(async function* () {
      yield { type: 'withheld-text', summary: SUMMARY };
      yield CLAIMED;
      yield DONE;
      yield DONE;
    });
    expect(pushes).toHaveLength(1);
  });

  it('leaves an isolated task run alone, where no message block is ever delivered', async () => {
    const pushes = await run(
      async function* () {
        yield { type: 'withheld-text', summary: SUMMARY };
        yield CLAIMED;
      },
      { taskRun: true },
    );
    expect(pushes).toEqual([]);
  });

  it('does not retry a failed turn', async () => {
    const pushes = await run(async function* () {
      yield { type: 'withheld-text', summary: SUMMARY };
      yield { type: 'result', text: null, isError: true, error: 'overloaded' };
    });
    expect(pushes).toEqual([]);
  });
});
