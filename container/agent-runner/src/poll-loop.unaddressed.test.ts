import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getPendingMessages } from './db/messages-in.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { extractRouting } from './formatter.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { ProviderEvent } from './providers/types.js';

const PERSON = { sender: 'Morgan Ellery', text: 'Is Friday free?' };
const HOST_NOTE = { sender: 'system', senderId: 'system', text: 'Google Calendar reports a change.' };

let seq = 0;

function arrive(
  id: string,
  content: Record<string, unknown>,
  options: { kind?: string; channel?: string; status?: string } = {},
): void {
  seq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, trigger, content)
       VALUES (?, ?, ?, ?, ?, 'dm', ?, 1, ?)`,
    )
    .run(
      id,
      seq,
      options.kind ?? 'chat-sdk',
      new Date().toISOString(),
      options.status ?? 'pending',
      options.channel ?? 'gchat',
      JSON.stringify(content),
    );
}

/** Runs one turn over what arrived, and returns what the loop pushed back to the agent. */
async function runTurn(turn: (pushes: readonly string[]) => AsyncGenerator<ProviderEvent>): Promise<string[]> {
  const pushes: string[] = [];
  const pending = getPendingMessages();
  const routing = extractRouting(pending);
  getInboundDb().exec("UPDATE messages_in SET status = 'completed'");
  await processQuery(
    { push: (message) => void pushes.push(message), end: () => {}, abort: () => {}, events: turn(pushes) },
    routing,
    pending.map((message) => message.id),
    'claude',
    undefined,
    'prompt',
    undefined,
    true,
  );
  return pushes;
}

/** A turn that does `work` and ends with nothing to say. */
function silentTurn(work: () => Promise<unknown> = async () => {}) {
  return async function* (): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'session-1' };
    await work();
    yield { type: 'result', text: '' };
  };
}

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('a turn that ends in silence', () => {
  it('is asked once for an answer when a person wrote', async () => {
    arrive('ask', PERSON);
    const pushes = await runTurn(silentTurn());
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('ended without a reply');
  });

  it('is asked when another agent wrote', async () => {
    arrive('errand', { sender: 'external-email', text: 'Remy Vance asked for the deck.' }, { channel: 'agent' });
    expect(await runTurn(silentTurn())).toHaveLength(1);
  });

  it('is asked when a person wrote beside a note from the host', async () => {
    arrive('note', HOST_NOTE, { kind: 'chat' });
    arrive('ask', PERSON);
    expect(await runTurn(silentTurn())).toHaveLength(1);
  });

  it.each([
    ['a note from the host', HOST_NOTE, 'chat'],
    ['a reaction', { sender: 'Morgan Ellery', reaction: { emoji: 'thumbs_up' } }, 'chat-sdk'],
    ['a task set to come back', { prompt: 'Look at the renewal.', inConversation: true }, 'task'],
  ])('is left alone when only %s woke it', async (_label, content, kind) => {
    arrive('wake', content, { kind });
    expect(await runTurn(silentTurn())).toEqual([]);
  });

  it('is left alone when a reaction was the answer', async () => {
    arrive('ask', PERSON);
    const pushes = await runTurn(
      silentTurn(() =>
        writeMessageOut({
          id: 'reaction',
          kind: 'chat',
          platform_id: 'dm',
          channel_type: 'gchat',
          content: JSON.stringify({ operation: 'reaction', emoji: 'heart' }),
        }),
      ),
    );
    expect(pushes).toEqual([]);
  });

  it.each([
    ['is left alone', true, 0],
    ['is still asked', false, 1],
  ])('%s when the host answered its email request ok: %p', async (_label, ok, nudges) => {
    arrive('ask', PERSON);
    const pushes = await runTurn(
      silentTurn(async () => {
        await writeMessageOut({
          id: 'mail-1',
          kind: 'system',
          content: JSON.stringify({ action: 'email_principal', requestId: 'mail-1', delivers: true }),
        });
        const frame = ok
          ? { id: 'mail-1', ok: true, data: {} }
          : { id: 'mail-1', ok: false, error: { code: 'refused', message: 'Not sent.' } };
        arrive('action-resp-mail-1', { type: 'action_response', requestId: 'mail-1', frame }, { kind: 'system' });
      }),
    );
    expect(pushes).toHaveLength(nudges);
  });
});

it('reports a failed turn once for its thread, naming a message folded into it', async () => {
  arrive('first', PERSON);
  await runTurn(async function* (pushes) {
    yield { type: 'init', continuation: 'session-1' };
    arrive('second', { ...PERSON, text: 'Or Thursday?' });
    while (pushes.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    yield { type: 'result', text: null, isError: true, failure: 'safeguard-refusal', answeredInputs: 2 };
  });
  const reports = getUndeliveredMessages().map((row) => JSON.parse(row.content));
  expect(reports).toEqual([
    expect.objectContaining({ action: 'turn_failed', batch: ['first', 'second'], failure: 'safeguard-refusal' }),
  ]);
});
