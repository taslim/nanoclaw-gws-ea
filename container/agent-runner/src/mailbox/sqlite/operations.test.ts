import { afterEach, expect, spyOn, test } from 'bun:test';

import { closeSessionDb, initTestSessionDb } from './connection.js';
import { SqliteAgentMailbox } from './index.js';

afterEach(closeSessionDb);

const stamp = '2026-01-01T00:00:00.000Z';

test('outbound sequence and windows agree with the due history including ties and scheduled sends', () => {
  const { outbound } = initTestSessionDb();
  const mailbox = new SqliteAgentMailbox();
  expect(mailbox.maxOutboundSeq()).toBe(0);
  const write = outbound.prepare(
    'INSERT INTO messages_out(id, seq, timestamp, kind, deliver_after, content) VALUES (?, ?, ?, ?, ?, ?)',
  );
  outbound.transaction(() => {
    for (let i = 1; i <= 3500; i++) write.run(String(i), i * 2 - 1, stamp, 'chat', null, '{}');
    write.run('legacy', null, stamp, 'chat', null, '{}');
    write.run('request', 7001, stamp, 'system', null, '{}');
    write.run('due', 7003, '2025-01-01T00:00:00.000Z', 'chat', stamp, '{}');
    write.run('delayed', 7005, stamp, 'chat', '2999-01-01T00:00:00.000Z', '{}');
  })();
  const all = mailbox.getUndeliveredMessages();
  expect(mailbox.maxOutboundSeq()).toBe(7003);
  const window = { after: 6997, upto: Infinity };
  expect(mailbox.getUndeliveredMessages(window).map((row) => row.id)).toEqual(['due', '3500', 'request']);
  expect(mailbox.getUndeliveredMessages({ ...window, kind: 'chat' }).map((row) => row.id)).toEqual(['due', '3500']);
  for (const upto of [6997, 6999, 7001, Infinity]) {
    const within = all.filter(({ sequence }) => (sequence ?? 0) > 6997 && (sequence ?? 0) <= upto);
    expect(mailbox.getUndeliveredMessages({ after: 6997, upto })).toEqual(within);
    expect(mailbox.getUndeliveredMessages({ after: 6997, upto, kind: 'chat' })).toEqual(
      within.filter(({ kind }) => kind === 'chat'),
    );
  }
});

test('a CLI reply comes only from the pending action response, even when an earlier row mentions the request', () => {
  const { inbound } = initTestSessionDb();
  const mailbox = new SqliteAgentMailbox();
  const insert = inbound.prepare(
    "INSERT INTO messages_in(id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'system', ?)",
  );
  const requestId = 'cli-123-abc';
  insert.run('other', 2, stamp, JSON.stringify({ requestId }));
  expect(mailbox.findCliResponse(requestId)).toBeUndefined();
  const id = `action-resp-${requestId}`;
  const content = JSON.stringify({ type: 'action_response', requestId, frame: { id: requestId, ok: true, data: [] } });
  insert.run(id, 4, stamp, content);
  expect(mailbox.findCliResponse(requestId)).toMatchObject({ id, content });
  inbound.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run(id);
  expect(mailbox.findCliResponse(requestId)).toBeUndefined();
});

test('bounds acknowledgement lookups by the newest context needed to fill a turn', () => {
  const { inbound, outbound } = initTestSessionDb();
  const mailbox = new SqliteAgentMailbox();
  const insert = inbound.prepare(
    "INSERT INTO messages_in(id, seq, timestamp, kind, trigger, content) VALUES (?, ?, ?, 'chat', ?, '{}')",
  );
  inbound.transaction(() => {
    for (let i = 1; i <= 1200; i++) insert.run(String(i), i * 2, stamp, 0);
  })();
  const probe = spyOn(outbound.query('SELECT 1 FROM processing_ack WHERE message_id = ?'), 'get');
  try {
    expect(mailbox.getPendingMessages(10, false).map(({ id }) => id)).toEqual(
      Array.from({ length: 10 }, (_, i) => String(1191 + i)),
    );
    expect(probe).toHaveBeenCalledTimes(10);
    probe.mockClear();
    insert.run('first', 3, stamp, 1);
    insert.run('second', 5, stamp, 1);
    expect(mailbox.getPendingMessages(1, false).map(({ id }) => id)).toEqual(['first']);
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {
    probe.mockRestore();
  }
});

test('excludes acknowledged pending rows before prioritizing wakes and the newest context', () => {
  const { inbound, outbound } = initTestSessionDb();
  const mailbox = new SqliteAgentMailbox();
  const insert = inbound.prepare(
    "INSERT INTO messages_in(id, seq, timestamp, kind, trigger, on_wake, content) VALUES (?, ?, ?, 'chat', ?, ?, '{}')",
  );
  inbound.transaction(() => {
    for (let i = 1; i <= 1200; i++) insert.run(String(i), i * 2, stamp, Number(i <= 1100), Number(i === 1));
  })();
  const mark = outbound.prepare('INSERT INTO processing_ack(message_id, status, status_changed) VALUES (?, ?, ?)');
  outbound.transaction(() => {
    for (let i = 2; i < 1100; i++) mark.run(String(i), i % 2 ? 'processing' : 'completed', stamp);
    mark.run('1200', 'failed', stamp);
  })();
  expect(mailbox.getPendingMessages(3, false).map((row) => row.id)).toEqual(['1100', '1198', '1199']);
  expect(mailbox.getPendingMessages(3, true).map((row) => row.id)).toEqual(['1', '1100', '1199']);
});
