import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseIsoTimestamp } from '../model.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './schema.js';
import { SqliteAgentMailbox, wrapSqliteInbound, wrapSqliteOutbound } from './index.js';
import fs from 'node:fs';
import { sessionMailboxPath } from './paths.js';
import { migrateMessagesInTable } from './session-db.js';

describe('SQLite mailbox canonical serialization', () => {
  const databases: Database.Database[] = [];

  afterEach(() => {
    for (const database of databases.splice(0)) database.close();
  });

  it('reads an immutable outbound request by id through the host mailbox', async () => {
    const db = new Database(':memory:');
    databases.push(db);
    db.exec(OUTBOUND_SCHEMA);
    const outbound = wrapSqliteOutbound(db);
    await outbound.writeDirect({
      id: 'code-request',
      kind: 'system',
      channelType: null,
      platformId: null,
      threadId: null,
      content: '{"action":"relay_code","code":"123456"}',
    });
    expect(outbound.getOutboundMessage('code-request')).toMatchObject({
      id: 'code-request',
      content: '{"action":"relay_code","code":"123456"}',
    });
    expect(outbound.getOutboundMessage('missing')).toBeUndefined();
  });

  it('reopens a settled mailbox at its delivery boundary without reloading either history', async () => {
    const mailbox = new SqliteAgentMailbox();
    const key = { agentGroupId: 'mailbox-settled-test', sessionId: 'job' };
    mailbox.prepare(key);
    try {
      await mailbox.session(key, async (session) => {
        await session.writeDirect({
          id: 'sent',
          kind: 'chat',
          channelType: 'test',
          platformId: 'room',
          threadId: null,
          content: '{}',
        });
        session.markDelivered('sent', null);
        expect(session.getPendingDeliveries()).toEqual({ pending: [], firstDelivery: false });
      });
      const prepared = vi.spyOn(Database.prototype, 'prepare');
      try {
        await mailbox.session(key, (session) => {
          expect(session.getPendingDeliveries()).toEqual({ pending: [], firstDelivery: false });
        });
        const queries = prepared.mock.calls.map(([sql]) => sql);
        expect(queries).toContainEqual(expect.stringMatching(/FROM messages_out WHERE seq > \?/));
        expect(queries).not.toContainEqual(expect.stringMatching(/SELECT message_out_id FROM delivered\s*$/));
      } finally {
        prepared.mockRestore();
      }
    } finally {
      await mailbox.destroy(key);
    }
  });

  it('reads the latest delivered chat to the requested agent', async () => {
    const mailbox = new SqliteAgentMailbox();
    const key = { agentGroupId: 'mailbox-browser-report-test', sessionId: 'job' };
    mailbox.prepare(key);
    try {
      await mailbox.session(key, async (session) => {
        for (const [id, target, kind] of [
          ['delivered', 'main', 'chat'],
          ['failed', 'main', 'chat'],
          ['pending', 'main', 'chat'],
          ['foreign', 'other', 'chat'],
          ['non-chat', 'main', 'chat-sdk'],
        ] as const) {
          await session.writeDirect({
            id,
            kind,
            channelType: 'agent',
            platformId: target,
            threadId: 'system:a2a:main:test',
            content: JSON.stringify({ text: id }),
          });
        }
        session.markDelivered('delivered', 'a2a-delivered');
        session.markDelivered('delivered', null);
        session.markDeliveryFailed('failed');
        session.markDelivered('failed', 'a2a-failed');
        session.markDelivered('foreign', 'a2a-foreign');
        session.markDelivered('non-chat', 'a2a-non-chat');
        expect(session.getLatestDeliveredAgentReport('main')).toMatchObject({ content: '{"text":"delivered"}' });
      });
    } finally {
      await mailbox.destroy(key);
      fs.rmSync(sessionMailboxPath(key, 'inbound').replace(/\/job\/inbound\.db$/, ''), {
        recursive: true,
        force: true,
      });
    }
  });

  it('round-trips full lifecycle records through the SQLite adapter', async () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    let sequence = 0;
    const nextSequence = () => (sequence += 2);
    const inbound = wrapSqliteInbound(inboundDb, nextSequence);
    const outbound = wrapSqliteOutbound(
      () => outboundDb,
      () => outboundDb,
      nextSequence,
    );

    await inbound.insertMessage({
      id: 'in-1',
      kind: 'chat',
      timestamp: '2026-01-01T00:00:00.000Z',
      platformId: 'room',
      channelType: 'test',
      threadId: 'thread',
      content: '{"text":"hello"}',
      processAfter: '2026-01-01T00:00:01.000Z',
      recurrence: '0 * * * *',
      trigger: false,
      sourceSessionId: 'source-session',
      onWake: true,
    });
    expect(inboundDb.prepare('SELECT * FROM messages_in WHERE id = ?').get('in-1')).toMatchObject({
      id: 'in-1',
      seq: 2,
      kind: 'chat',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'pending',
      process_after: '2026-01-01T00:00:01.000Z',
      recurrence: '0 * * * *',
      series_id: 'in-1',
      tries: 0,
      trigger: 0,
      platform_id: 'room',
      channel_type: 'test',
      thread_id: 'thread',
      content: '{"text":"hello"}',
      source_session_id: 'source-session',
      on_wake: 1,
    });

    await inbound.insertTask({
      id: 'task-1',
      seriesId: 'series-1',
      processAfter: '2999-01-01T00:00:00.000Z',
      recurrence: null,
      content: '{"prompt":"later"}',
      status: 'paused',
    });
    inboundDb
      .prepare('UPDATE messages_in SET timestamp = ?, process_after = ? WHERE id = ?')
      .run('2026-01-01 00:00:00', '2999-01-01 00:00:00', 'task-1');
    expect(inbound.getTask('task-1')).toMatchObject({
      id: 'task-1',
      seriesId: 'series-1',
      status: 'paused',
      processAfter: '2999-01-01T00:00:00.000Z',
      recurrence: null,
      content: '{"prompt":"later"}',
      timestamp: '2026-01-01T00:00:00.000Z',
      tries: 0,
      sequence: 4,
    });

    outboundDb
      .prepare('INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, ?)')
      .run('in-1', 'completed', '2026-01-01 00:00:00');
    expect(outbound.getTerminalProcessingAcks()).toEqual([
      {
        messageId: 'in-1',
        status: 'completed',
        statusChanged: '2026-01-01T00:00:00.000Z',
      },
    ]);

    outboundDb
      .prepare(
        `INSERT INTO container_state
           (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
         VALUES (1, ?, ?, ?, ?)`,
      )
      .run('Bash', 30_000, '2026-01-01 00:00:00', '2026-01-01 00:00:01');
    expect(outbound.getContainerState()).toEqual({
      currentTool: 'Bash',
      toolDeclaredTimeoutMs: 30_000,
      toolStartedAt: '2026-01-01T00:00:00.000Z',
    });

    await outbound.writeDirect({
      id: 'out-1',
      kind: 'chat',
      platformId: 'room',
      channelType: 'test',
      threadId: 'thread',
      content: '{"text":"reply"}',
    });
    outboundDb.prepare('UPDATE messages_out SET timestamp = ? WHERE id = ?').run('2026-01-01 00:00:02', 'out-1');
    expect(outbound.getDueMessages()).toEqual([
      {
        id: 'out-1',
        timestamp: '2026-01-01T00:00:02.000Z',
        kind: 'chat',
        platformId: 'room',
        channelType: 'test',
        threadId: 'thread',
        content: '{"text":"reply"}',
        inReplyTo: null,
      },
    ]);
  });

  it('reports wake evidence: none, then chatter, then woken; echoes, agent rows and silent replies do not count', () => {
    const inboundDb = new Database(':memory:');
    databases.push(inboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    const insert = inboundDb.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z', ?, ?, '{}', ?)`,
    );
    const inbound = wrapSqliteInbound(inboundDb);

    expect(inbound.wakeEvidence()).toBe('none');
    insert.run('echo', 2, 'chat', 'session-echo', 1);
    insert.run('cli-reply', 3, 'system', null, 0);
    insert.run('member-note', 7, 'chat', 'agent', 0);
    expect(inbound.wakeEvidence()).toBe('none');

    insert.run('ambient', 4, 'chat', 'slack', 0);
    expect(inbound.wakeEvidence()).toBe('chatter');
    insert.run('a2a', 5, 'chat', 'agent', 1);
    expect(inbound.wakeEvidence()).toBe('chatter');

    insert.run('answer', 6, 'system', null, 1);
    expect(inbound.wakeEvidence()).toBe('woken');

    // A silent chat row with no channel is chatter too, as for the wake probe.
    const bare = new Database(':memory:');
    databases.push(bare);
    bare.exec(INBOUND_SCHEMA);
    bare
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES ('bare', 1, '2026-01-01T00:00:00.000Z', 'chat', NULL, '{}', 0)`,
      )
      .run();
    expect(wrapSqliteInbound(bare).wakeEvidence()).toBe('chatter');
  });

  it('answers the wake check and the conversation root from an index, also on inboxes made before it', () => {
    const legacy = new Database(':memory:');
    databases.push(legacy);
    legacy.exec(INBOUND_SCHEMA.replace(/^CREATE INDEX IF NOT EXISTS idx_messages_in_trigger_seq .*$/m, ''));
    expect(
      legacy.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_messages_in_trigger_seq'").get(),
    ).toBeUndefined();
    migrateMessagesInTable(legacy);

    const channelRow = "(channel_type IS NULL OR channel_type NOT IN ('session-echo', 'agent'))";
    for (const sql of [
      `SELECT 1 FROM messages_in WHERE trigger = 1 AND ${channelRow} LIMIT 1`,
      `SELECT 1 FROM messages_in WHERE trigger = 0 AND kind IN ('chat', 'chat-sdk') AND ${channelRow} LIMIT 1`,
      `SELECT timestamp, content FROM messages_in WHERE kind IN ('chat','chat-sdk') AND trigger = 1 AND ${channelRow}
       ORDER BY seq ASC LIMIT 1`,
    ]) {
      const plan = (legacy.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join('\n');
      expect(plan).toContain('idx_messages_in_trigger_seq');
      expect(plan).not.toContain('TEMP B-TREE');
    }
  });

  it('returns only the conversation root and top-level outbound timeline', () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES (?, ?, ?, 'chat', ?, ?, 1)`,
      )
      .run('echo', 2, '2026-01-01T00:00:00.000Z', 'session-echo', '{"text":"ambient"}');
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES (?, ?, ?, 'chat', ?, ?, 1)`,
      )
      .run('root', 4, '2026-01-01T00:00:01.000Z', 'slack', '{"text":"root"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, ?, 'slack', ?, ?)`,
      )
      .run('system', 1, '2026-01-01T00:00:02.000Z', 'system', null, '{"text":"hidden"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, 'chat', 'slack', ?, ?)`,
      )
      .run('reply', 3, '2026-01-01T00:00:03.000Z', 'thread:reply', '{"text":"thread reply"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, 'chat', 'slack', NULL, ?)`,
      )
      .run('top', 5, '2026-01-01T00:00:04.000Z', '{"text":"top level"}');

    expect(wrapSqliteInbound(inboundDb).getConversationRoot()).toEqual({
      timestamp: '2026-01-01T00:00:01.000Z',
      content: '{"text":"root"}',
    });
    expect(wrapSqliteOutbound(outboundDb).getTopLevelOutbound(10)).toEqual([
      { timestamp: '2026-01-01T00:00:04.000Z', content: '{"text":"top level"}' },
    ]);
  });

  it('lists the pending messages still waiting for their time, soonest first, with their tries', async () => {
    const inboundDb = new Database(':memory:');
    databases.push(inboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    const inbound = wrapSqliteInbound(inboundDb);
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const write = (id: string, processAfter: string | null = null) =>
      inbound.insertMessage({
        id,
        kind: 'chat',
        timestamp: at(0),
        platformId: null,
        channelType: null,
        threadId: null,
        content: '{}',
        processAfter,
        recurrence: null,
      });
    const later = at(2 * 60 * 60 * 1000);
    const soon = at(5 * 60 * 1000);
    await write('now');
    await write('due', at(-1000));
    await write('later', later);
    await write('soon', soon);
    await write('handled', at(60 * 60 * 1000));
    inbound.applyProcessingAcks([
      { messageId: 'handled', status: 'completed', statusChanged: parseIsoTimestamp(at(0)) },
    ]);
    await write('retried');
    inbound.retryWithBackoff('retried', 30);

    expect(inbound.getWaitingMessages()).toEqual([
      { id: 'retried', tries: 1, processAfter: expect.any(String) },
      { id: 'soon', tries: 0, processAfter: soon },
      { id: 'later', tries: 0, processAfter: later },
    ]);
  });

  it('neither waits nor opens the conversation with a held message until it is released', async () => {
    const inboundDb = new Database(':memory:');
    databases.push(inboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    const inbound = wrapSqliteInbound(inboundDb);
    const write = (id: string, text: string, status?: 'held') =>
      inbound.insertMessage({
        id,
        kind: 'chat',
        timestamp: '2026-10-10T09:00:00.000Z',
        platformId: 'email:inbox',
        channelType: 'email',
        threadId: 'thread-juno-hale',
        content: JSON.stringify({ text }),
        processAfter: null,
        recurrence: null,
        ...(status ? { status } : {}),
      });
    await write('held', 'Juno Hale asked for the contract terms', 'held');
    await write('reply', 'Remy Vance answered');
    const later = new Date(Date.now() + 4 * 60_000).toISOString();

    expect(inbound.getConversationRoot()).toEqual({
      timestamp: '2026-10-10T09:00:00.000Z',
      content: '{"text":"Remy Vance answered"}',
    });
    expect(inbound.getWaitingMessages()).toEqual([]);

    expect(inbound.releaseHeldMessages(later)).toBe(1);

    expect(inbound.getConversationRoot()).toEqual({
      timestamp: '2026-10-10T09:00:00.000Z',
      content: '{"text":"Juno Hale asked for the contract terms"}',
    });
    expect(inbound.getWaitingMessages()).toEqual([{ id: 'held', tries: 0, processAfter: later }]);
  });

  it.each([
    { triggers: [false], due: 0 },
    { triggers: [false, true], due: 1 },
  ])('can release held context preserving its original engagement: $triggers', async ({ triggers, due }) => {
    const db = new Database(':memory:');
    databases.push(db);
    db.exec(INBOUND_SCHEMA);
    const inbound = wrapSqliteInbound(db);
    for (const [i, trigger] of triggers.entries()) {
      await inbound.insertMessage({
        id: `held-${i}`,
        kind: 'chat',
        timestamp: '2026-10-18T12:00:00.000Z',
        platformId: 'trip@g.us',
        channelType: 'whatsapp',
        threadId: null,
        content: JSON.stringify({ text: trigger ? 'Aya, can you help?' : 'See you Thursday' }),
        processAfter: null,
        recurrence: null,
        status: 'held',
        trigger,
      });
    }
    expect(inbound.countDueMessages()).toBe(0);
    expect(inbound.releaseHeldMessages(null, { preserveTriggers: true })).toBe(triggers.length);
    expect(inbound.countDueMessages()).toBe(due);
    expect(db.prepare('SELECT status, trigger, process_after FROM messages_in ORDER BY seq').all()).toEqual(
      triggers.map((trigger) => ({ status: 'pending', trigger: Number(trigger), process_after: null })),
    );
  });

  it('reads the inbound messages a failure names, whatever their status, in the order they arrived', async () => {
    const inboundDb = new Database(':memory:');
    databases.push(inboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    const inbound = wrapSqliteInbound(inboundDb);
    // The look arrives before the message, so arrival order differs from both id order and the order asked.
    await inbound.insertTask({
      id: 'look-m-0123456789ab-c3d4',
      seriesId: 'look-m-0123456789ab-c3d4',
      processAfter: '2026-10-10T08:00:00.000Z',
      recurrence: null,
      content: '{"prompt":"Look at matter m-0123456789ab"}',
    });
    await inbound.insertMessage({
      id: 'in-ask',
      kind: 'chat-sdk',
      timestamp: '2026-10-10T09:00:00.000Z',
      platformId: 'gchat:spaces/dm',
      channelType: 'gchat',
      threadId: 'spaces/dm/threads/t1',
      content: '{"senderId":"users/morgan","text":"Is Thursday still on?"}',
      processAfter: null,
      recurrence: null,
    });
    inbound.applyProcessingAcks([
      { messageId: 'in-ask', status: 'completed', statusChanged: parseIsoTimestamp('2026-10-10T09:01:00.000Z') },
    ]);

    expect(inbound.getInboundMessages(['in-ask', 'in-gone', 'look-m-0123456789ab-c3d4'])).toEqual([
      {
        id: 'look-m-0123456789ab-c3d4',
        kind: 'task',
        seriesId: 'look-m-0123456789ab-c3d4',
        channelType: null,
        platformId: null,
        threadId: null,
        content: '{"prompt":"Look at matter m-0123456789ab"}',
      },
      {
        id: 'in-ask',
        kind: 'chat-sdk',
        seriesId: 'in-ask',
        channelType: 'gchat',
        platformId: 'gchat:spaces/dm',
        threadId: 'spaces/dm/threads/t1',
        content: '{"senderId":"users/morgan","text":"Is Thursday still on?"}',
      },
    ]);
    expect(inbound.getInboundMessages([])).toEqual([]);
  });

  it("gives an outbound post the platform's message id from the delivered table", () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    const post = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'chat', 'slack', NULL, ?)`,
    );
    post.run('delivered-post', 1, '2026-01-01T00:00:01.000Z', '{"text":"delivered"}');
    post.run('pending-post', 3, '2026-01-01T00:00:02.000Z', '{"text":"not delivered yet"}');
    inboundDb
      .prepare(
        "INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, ?, 'delivered', ?)",
      )
      .run('delivered-post', '1767225601.000100', '2026-01-01T00:00:01.500Z');

    expect(wrapSqliteOutbound(outboundDb, undefined, undefined, inboundDb).getTopLevelOutbound(10)).toEqual([
      { timestamp: '2026-01-01T00:00:02.000Z', content: '{"text":"not delivered yet"}' },
      {
        timestamp: '2026-01-01T00:00:01.000Z',
        content: '{"text":"delivered"}',
        platformMessageId: '1767225601.000100',
      },
    ]);
    const history = wrapSqliteOutbound(outboundDb, undefined, undefined, inboundDb).getOutboundHistory(10);
    expect(history.map((row) => row.platformMessageId)).toEqual([undefined, '1767225601.000100']);
  });

  it('allocates and inserts writeDirect rows atomically inside an immediate transaction', async () => {
    const outboundDb = new Database(':memory:');
    databases.push(outboundDb);
    outboundDb.exec(OUTBOUND_SCHEMA);
    let inTransactionDuringSeq = false;
    const outbound = wrapSqliteOutbound(
      outboundDb,
      () => outboundDb,
      () => {
        inTransactionDuringSeq = outboundDb.inTransaction;
        const max = (outboundDb.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_out').get() as { m: number })
          .m;
        return max % 2 === 0 ? max + 2 : max + 1;
      },
    );
    await outbound.writeDirect({
      id: 'direct-1',
      kind: 'chat',
      platformId: 'room',
      channelType: 'test',
      threadId: null,
      content: '{"text":"atomic"}',
    });
    expect(inTransactionDuringSeq).toBe(true);
    expect(outboundDb.inTransaction).toBe(false);
    expect(outboundDb.prepare('SELECT id, seq FROM messages_out WHERE id = ?').get('direct-1')).toEqual({
      id: 'direct-1',
      seq: 2,
    });
  });
});
