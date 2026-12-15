/**
 * Delivery race tests.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages. A running session
 * sits in both result sets, so the two timer chains can race on the same
 * outbound row — read-undelivered → call channel API → markDelivered. The
 * INSERT OR IGNORE in markDelivered makes the DB write idempotent, but
 * the channel API has already fired twice → user sees the message twice.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-delivery', GROUPS_DIR: '/tmp/nanoclaw-test-delivery/groups' };
});

// Recording pass-through: the real cross-session copy runs; the guard tests read whether it was asked to.
vi.mock('./modules/cross-session-context/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modules/cross-session-context/index.js')>();
  return { ...actual, fanOutboundMessage: vi.fn(actual.fanOutboundMessage) };
});

const TEST_DIR = '/tmp/nanoclaw-test-delivery';

// The split-reply tests below run a real Chat SDK bridge, which imports the webhook server.
vi.mock('./webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));

import { initTestDb, closeDb, runMigrations, createAgentGroup, createMessagingGroup } from './db/index.js';
import { getDeliveryAttempt, recordDeliveryAttempt } from './db/coordination.js';
import { getDeliveredIds } from './mailbox/sqlite/session-db.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { resolveSession, resolveTaskSession, sessionDir, withMailboxSession } from './session-manager.js';
import {
  deliverSessionMessages,
  getDeliveryAdapter,
  notifySessionOutbound,
  OutboundRefusedError,
  registerDeliveryAction,
  registerDeliveryBatchPreview,
  registerDeliveryFailedHook,
  registerOutboundGuard,
  registerPostDeliveryHook,
  setDeliveryAdapter,
  startSessionWakeWatcher,
  stopDeliveryPolls,
  stopSessionWakeWatcher,
  type OutboundGuardDecision,
  type OutboundSend,
} from './delivery.js';
import { unguarded } from './guard/index.js';
import { wakeContainer } from './container-runner.js';
import { fanOutboundMessage } from './modules/cross-session-context/index.js';
import { startTypingRefresh, stopTypingRefresh } from './modules/typing/index.js';
import {
  createChannelDeliveryAdapter,
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from './channels/channel-registry.js';
import { createChatSdkBridge } from './channels/chat-sdk-bridge.js';
import { createDestination } from './modules/agent-to-agent/db/agent-destinations.js';
import { createPendingApproval, createPendingQuestion, createSession, getPendingQuestion } from './db/sessions.js';
import { resolveQuestionRender } from './channels/question-render-registry.js';
import type { PendingQuestion, Session } from './types.js';
import { getAgentMailbox } from './mailbox/index.js';
import { log } from './log.js';

function openInboundDb(agentGroupId: string, sessionId: string): Database.Database {
  return new Database(inboundDbPath(agentGroupId, sessionId));
}

function now(): string {
  return new Date().toISOString();
}

async function seedAgentAndChannel(): Promise<void> {
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Test Chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

function insertOutbound(agentGroupId: string, sessionId: string, msgId: string, text = 'hello'): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(msgId, JSON.stringify({ text }));
  db.close();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('deliverSessionMessages — concurrent invocations', () => {
  it('keeps older retries, scheduled sends, and unsequenced rows eligible when newer sends finish', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    const insert = db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, deliver_after, kind, platform_id, channel_type, content)
       VALUES (?, ?, ?, ?, 'chat', 'telegram:123', 'telegram', ?)`,
    );
    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        const { text } = JSON.parse(content) as { text: string };
        sent.push(text);
        if (text === 'retry' && sent.length === 3) throw new Error('offline');
        return text;
      },
    });
    try {
      const stamp = '2026-01-01T00:00:00.000Z';
      const queue = (id: string, seq: number | null, after: string | null = null) =>
        insert.run(id, seq, stamp, after, JSON.stringify({ text: id }));
      queue('before', 99);
      queue('delayed', 101, '2999-01-01T00:00:00.000Z');
      queue('retry', 103);
      queue('newer', 105);
      // A later sequence may sort before a retry. It must not advance the cursor past it.
      db.prepare("UPDATE messages_out SET timestamp = '2025-12-31' WHERE id = 'newer'").run();
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
      expect(sent).toEqual(['newer', 'before', 'retry', 'retry']);

      // All three query branches have the same timestamp. Preserve insertion order.
      db.prepare("UPDATE messages_out SET deliver_after = ? WHERE id = 'delayed'").run(stamp);
      queue('legacy', null);
      queue('last', 107);
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
      expect(sent.slice(4)).toEqual(['delayed', 'legacy', 'last']);

      db.exec('DELETE FROM messages_out');
      queue('replacement', 1);
      await deliverSessionMessages(session);
      expect(sent.slice(7)).toEqual(['replacement']);
    } finally {
      db.close();
    }
  });

  it('logs mailbox failures with session context and retries on the next poll', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const err = new Error('mailbox unavailable');
    const sessionSpy = vi.spyOn(getAgentMailbox(), 'session').mockRejectedValueOnce(err);
    const logSpy = vi.spyOn(log, 'error').mockImplementation(() => {});

    try {
      await deliverSessionMessages(session);
      expect(logSpy).toHaveBeenCalledWith('Session mailbox delivery failed', {
        agentGroupId: 'ag-1',
        sessionId: session.id,
        err,
      });

      await deliverSessionMessages(session);
      expect(sessionSpy).toHaveBeenCalledTimes(2);
    } finally {
      sessionSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('delivers a message exactly once when active and sweep polls overlap', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        // Hold long enough that the second concurrent caller can race the
        // read-undelivered → markDelivered window.
        await new Promise((r) => setTimeout(r, 100));
        return 'plat-msg-1';
      },
    });

    // Two concurrent calls — simulating active (1s) and sweep (60s) polls
    // hitting the same running session at the same moment.
    await Promise.all([deliverSessionMessages(session), deliverSessionMessages(session)]);

    expect(calls).toHaveLength(1);
  });

  it('still delivers on a subsequent call after the first finishes', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-first');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);

    // Insert a second outbound message and deliver again — the lock from
    // the first call must have been released.
    insertOutbound('ag-1', session.id, 'out-second');
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
  });

  it('does not re-deliver when retried after a successful send (cleanup-after-send safety)', async () => {
    // If something post-send throws (e.g. outbox cleanup), the message has
    // still landed on the user's screen — the catch path must not trigger
    // a re-send. We simulate by having the adapter succeed on the first
    // call and recording how many times it's invoked across two attempts.
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-once');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    // Re-invoke — should be idempotent because the message is now in the
    // delivered table; the channel adapter must not be called again.
    await deliverSessionMessages(session);

    expect(callCount).toBe(1);
  });
});

describe('deliverSessionMessages — malformed row containment', () => {
  it('does not send a legacy null id twice after recording its best-effort id', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    try {
      db.exec(`INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
        VALUES ('initial', 1, datetime('now'), 'chat', 'telegram:123', 'telegram', '{"text":"first"}')`);
      const sent: string[] = [];
      setDeliveryAdapter({
        async deliver(_ct, _pid, _tid, _kind, content) {
          sent.push(content);
          return 'sent';
        },
      });
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
      db.exec(`INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
        VALUES (NULL, NULL, datetime('now'), 'chat', 'telegram:123', 'telegram', '{"text":"legacy"}')`);
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
      expect(sent).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('a row that fails strict parsing does not block the rest of the queue', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // A non-integer seq fails parseOutboundRecord's strict integer check —
    // the adapter must fall back to a best-effort read instead of throwing
    // out of getDueMessages and starving every later message.
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-bad', 3.5, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify({ text: 'weird row' }));
    db.close();
    insertOutbound('ag-1', session.id, 'out-good');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-good')).toBe(true);
    expect(delivered.has('out-bad')).toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    await deliverSessionMessages(session);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('deliverSessionMessages — retry and permanent failure', () => {
  it('retries on adapter failure and marks failed after MAX_DELIVERY_ATTEMPTS (3)', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-flaky');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        throw new Error('network timeout');
      },
    });

    // Attempt 1
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — should mark as permanently failed
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Attempt 4 — message is now in delivered (as failed), adapter not called
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Verify the message is in the delivered table with 'failed' status
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-flaky')).toBe(true);
  });

  it('gives the adapter a delivery id of session and row id, the same on the retry, so a split reply can resume', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-split');

    const ids: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, _content, _files, _instance, deliveryId) {
        ids.push(deliveryId);
        if (ids.length === 1) throw new Error('part 3 failed');
        return 'plat-msg-1';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(ids).toEqual([`${session.id}:out-split`, `${session.id}:out-split`]);
  });

  it('does not acknowledge a message when no channel adapter is registered (#2995)', async () => {
    // Regression: the real bridge used to return undefined when the exact
    // adapter lookup missed, and drainSession marked the row delivered with
    // platform_message_id=NULL even though no send happened. The bridge must
    // throw so the row takes the normal retry → failed path. Uses the REAL
    // createChannelDeliveryAdapter with an empty registry — the state after
    // an adapter factory returns null (missing credentials) at startup.
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-offline');

    setDeliveryAdapter(createChannelDeliveryAdapter());

    // Attempt 1 — must NOT be acknowledged as delivered
    await deliverSessionMessages(session);
    expect(
      await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-offline')),
    ).toBe(false);

    // Attempts 2 and 3 — exhausts MAX_DELIVERY_ATTEMPTS
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    // The row must end as status='failed', never 'delivered'
    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-offline') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toBeDefined();
    expect(row!.status).toBe('failed');
    expect(row!.platform_message_id).toBeNull();
  });

  it('clears attempt counter on successful delivery', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-retry-ok');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        if (callCount === 1) throw new Error('transient');
        return 'plat-ok';
      },
    });

    // Attempt 1 — fails
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2 — succeeds
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — not called, message already delivered
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);
  });
});

describe('deliverSessionMessages — a split reply through the real bridge', () => {
  // Three parts under a limit of 12: each paragraph fits, no two fit together.
  const TEXT = 'first part\n\nsecond part\n\nthird part';

  /** Starts a real Chat SDK bridge as the telegram channel, over a fake platform that records each post. */
  async function startSplitChannel(): Promise<{ posts: string[] }> {
    const posts: string[] = [];
    const adapter = {
      name: 'telegram',
      initialize: async () => {},
      postMessage: async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
        posts.push((message as { markdown: string }).markdown);
        return { id: `plat-${posts.length}`, threadId, raw: {} };
      },
    } as unknown as Adapter;
    registerChannelAdapter('telegram', {
      factory: () => createChatSdkBridge({ adapter, supportsThreads: false, maxTextLength: 12 }),
    });
    await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    }));
    setDeliveryAdapter(createChannelDeliveryAdapter());
    return { posts };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownChannelAdapters();
  });

  it('two sessions whose outbound rows share an id each post their whole reply', async () => {
    // A row id is unique only within one session's mailbox.
    await seedAgentAndChannel();
    await createAgentGroup({
      id: 'ag-2',
      name: 'Second Agent',
      folder: 'second-agent',
      agent_provider: null,
      created_at: now(),
    });
    const { session: first } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const { session: second } = await resolveSession('ag-2', 'mg-1', null, 'shared');
    insertOutbound('ag-1', first.id, 'out-same', TEXT);
    insertOutbound('ag-2', second.id, 'out-same', TEXT);
    const { posts } = await startSplitChannel();

    await deliverSessionMessages(first);
    await deliverSessionMessages(second);

    const parts = ['first part', 'second part', 'third part'];
    expect(posts).toEqual([...parts, ...parts]);
  });

  it('a failed delivery ack after every part landed: the retry posts nothing more and acks with part 1 id', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-ack', TEXT);
    const { posts } = await startSplitChannel();

    // The host's own ack, markDelivered, fails once after the send succeeded.
    const store = getAgentMailbox();
    const openSession = store.session.bind(store);
    let ackFailures = 1;
    vi.spyOn(store, 'session').mockImplementation((key, action) =>
      openSession(key, (mailbox) =>
        action({
          ...mailbox,
          markDelivered: (id, platformId) => {
            if (ackFailures-- > 0) throw new Error('ack failed');
            return mailbox.markDelivered(id, platformId);
          },
        }),
      ),
    );

    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    expect(await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-ack'))).toBe(
      false,
    );

    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-ack') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toMatchObject({ status: 'delivered', platform_message_id: 'plat-1' });
  });
});

describe('deliverSessionMessages — instance resolution', () => {
  it('delivers via the origin session instance when sibling rows share (channel_type, platform_id)', async () => {
    await createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      agent_provider: null,
      created_at: now(),
    });
    // Two instances own the same chat address. The named row sorts before
    // 'slack', so a plain by-platform lookup (default-instance-first) would
    // pick mg-default — only origin-session preference selects mg-tester.
    await createMessagingGroup({
      id: 'mg-default',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      name: 'Default',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-tester',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      instance: 'alpha-tester',
      name: 'Tester',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = await resolveSession('ag-1', 'mg-tester', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-inst', datetime('now'), 'chat', 'slack:C1', 'slack', ?)`,
    ).run(JSON.stringify({ text: 'hi' }));
    db.close();

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, instance) {
        instances.push(instance);
        return 'plat-1';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['alpha-tester']);
  });

  it('default session passes the backfilled default instance (= channel_type)', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-default-inst');

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, instance) {
        instances.push(instance);
        return 'plat-2';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['telegram']);
  });
});

describe("deliverSessionMessages — an agent's question", () => {
  function insertQuestion(sessionId: string, content: Record<string, unknown>): void {
    const db = new Database(outboundDbPath('ag-1', sessionId));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-question', datetime('now'), 'chat-sdk', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify(content));
    db.close();
  }

  const QUESTION = {
    type: 'ask_question',
    questionId: 'q-time',
    title: 'Pick a time',
    question: 'When should I book the review with Juno?',
    options: ['Tuesday 3pm', 'Wednesday 10am'],
  };

  it("stores the question with its deadline, from the agent's timeout, before the channel sees it", async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertQuestion(session.id, { ...QUESTION, timeoutSeconds: 120 });
    let atSend: PendingQuestion | undefined;
    setDeliveryAdapter({
      async deliver() {
        atSend = await getPendingQuestion('q-time');
        return 'plat-question';
      },
    });

    const before = Date.now();
    await deliverSessionMessages(session);
    const after = Date.now();

    expect(atSend).toEqual(
      expect.objectContaining({
        question_id: 'q-time',
        session_id: session.id,
        title: 'Pick a time',
        question: 'When should I book the review with Juno?',
        options: [
          { label: 'Tuesday 3pm', selectedLabel: 'Tuesday 3pm', value: 'Tuesday 3pm' },
          { label: 'Wednesday 10am', selectedLabel: 'Wednesday 10am', value: 'Wednesday 10am' },
        ],
      }),
    );
    const deadline = Date.parse(atSend!.deadline!);
    expect(deadline).toBeGreaterThanOrEqual(before + 120_000);
    expect(deadline).toBeLessThanOrEqual(after + 120_000);
  });

  it('stores no question whose timeout is missing: nothing would know when it stops waiting', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertQuestion(session.id, QUESTION);
    setDeliveryAdapter({ deliver: async () => 'plat-question' });

    await deliverSessionMessages(session);

    expect(await getPendingQuestion('q-time')).toBeUndefined();
  });

  function recordSent(): string[] {
    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        sent.push(content);
        return 'plat-question';
      },
    });
    return sent;
  }

  /** Every attempt the row gets: a refused question never goes out, however often it is tried. */
  async function exhaustAttempts(session: Session): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) await deliverSessionMessages(session);
  }

  it("refuses a question carrying an approval's id: nothing is posted or stored, and the id still names the approval", async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    await createPendingApproval({
      approval_id: 'appr-install',
      session_id: session.id,
      request_id: 'appr-install',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install packages',
      question: 'Install ripgrep for Morgan Ellery?',
      options_json: JSON.stringify([
        { label: 'Approve', selectedLabel: 'Approved', value: 'approve' },
        { label: 'Reject', selectedLabel: 'Rejected', value: 'reject' },
      ]),
    });
    insertQuestion(session.id, {
      ...QUESTION,
      questionId: 'appr-install',
      options: ['approve', 'reject'],
      timeoutSeconds: 120,
    });
    const sent = recordSent();

    await exhaustAttempts(session);

    expect(sent).toEqual([]);
    expect(deliveryStatus('ag-1', session.id, 'out-question')).toBe('failed');
    expect(await getPendingQuestion('appr-install')).toBeUndefined();
    expect(await resolveQuestionRender('appr-install')).toEqual(
      expect.objectContaining({ kind: 'approval', title: 'Install packages' }),
    );
  });

  it.each([
    { held: "another session's question", sessionId: 'sess-other', messageOutId: 'out-question' },
    { held: 'an earlier message of its own session', sessionId: null, messageOutId: 'out-earlier' },
  ])('refuses a question carrying the id of $held, which keeps its answers', async ({ sessionId, messageOutId }) => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    if (sessionId) {
      await createSession({
        id: sessionId,
        agent_group_id: 'ag-1',
        messaging_group_id: 'mg-1',
        thread_id: 'thread-juno',
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: now(),
      });
    }
    const held: PendingQuestion = {
      question_id: 'q-time',
      session_id: sessionId ?? session.id,
      message_out_id: messageOutId,
      platform_id: 'telegram:123',
      channel_type: 'telegram',
      thread_id: null,
      title: 'Hold the Atlas room?',
      question: 'Shall I hold Atlas for the review with Juno Hale?',
      options: [{ label: 'Yes', selectedLabel: 'Yes', value: 'yes' }],
      deadline: '2026-10-11T17:05:00.000Z',
      created_at: now(),
    };
    await createPendingQuestion(held);
    insertQuestion(session.id, { ...QUESTION, timeoutSeconds: 120 });
    const sent = recordSent();

    await exhaustAttempts(session);

    expect(sent).toEqual([]);
    expect(deliveryStatus('ag-1', session.id, 'out-question')).toBe('failed');
    expect(await getPendingQuestion('q-time')).toEqual(held);
  });

  it('still posts a question whose earlier attempt stored it before the send failed', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertQuestion(session.id, { ...QUESTION, timeoutSeconds: 120 });
    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        sent.push(content);
        if (sent.length === 1) throw new Error('network timeout');
        return 'plat-question';
      },
    });

    await deliverSessionMessages(session);
    expect(await getPendingQuestion('q-time')).toEqual(
      expect.objectContaining({ session_id: session.id, message_out_id: 'out-question' }),
    );
    await deliverSessionMessages(session);

    expect(sent).toHaveLength(2);
    expect(deliveryStatus('ag-1', session.id, 'out-question')).toBe('delivered');
  });
});

describe('deliverSessionMessages — permission check', () => {
  it('rejects delivery to an unauthorized channel destination', async () => {
    await seedAgentAndChannel();

    // Create a second messaging group that the agent is NOT wired to
    await createMessagingGroup({
      id: 'mg-2',
      channel_type: 'discord',
      platform_id: 'discord:456',
      name: 'Unauthorized Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // Session is on mg-1 (telegram)
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // Insert an outbound message targeting mg-2 (discord) — not the origin chat
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:456', 'discord', ?)`,
      )
      .run('out-unauth', JSON.stringify({ text: 'sneaky' }));
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    // Deliver 3 times to exhaust retries
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    // Adapter never called — permission check throws before reaching it
    expect(calls).toHaveLength(0);

    // Message is marked as permanently failed
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-unauth')).toBe(true);
  });

  it("authorizes and delivers via the sender's own instance when sibling instances share a platform address", async () => {
    await seedAgentAndChannel();

    // Two sibling messaging groups share one physical channel address but
    // belong to different adapter instances (e.g. two bot identities in the
    // same multi-bot room). "alpha" sorts before "zulu" lexically, so a
    // plain by-platform lookup with no instance hint would pick "alpha" —
    // the wrong sibling for this sender.
    await createMessagingGroup({
      id: 'mg-sib-alpha',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'alpha',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-sib-zulu',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'zulu',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // The sender is only authorized against its own ("zulu") sibling.
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'room',
      target_type: 'channel',
      target_id: 'mg-sib-zulu',
      created_at: now(),
    });

    // Session origin is mg-1 (telegram) — not the shared room, so the
    // origin-session shortcut doesn't apply here.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:999', 'discord', ?)`,
      )
      .run('out-shared-room', JSON.stringify({ text: 'hello room' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, instance) {
        calls.push({ content, instance });
        return 'plat-room';
      },
    });

    await deliverSessionMessages(session);

    // Delivered exactly once, through the sender's own ("zulu") instance —
    // not the lexically-first ("alpha") sibling.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('zulu');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-shared-room')).toBe(true);
  });

  it('still authorizes and delivers an ordinary single-instance non-origin channel destination', async () => {
    await seedAgentAndChannel();

    // A second, single-instance channel the agent is legitimately wired to
    // (the common case: broadcasting from a DM session to a wired channel —
    // no sibling instances, no ambiguity, exactly one row for this address).
    await createMessagingGroup({
      id: 'mg-broadcast',
      channel_type: 'discord',
      platform_id: 'discord:789',
      name: 'Team Channel',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'team-channel',
      target_type: 'channel',
      target_id: 'mg-broadcast',
      created_at: now(),
    });

    // Session is on mg-1 (telegram) — not the origin of the broadcast target.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:789', 'discord', ?)`,
      )
      .run('out-broadcast', JSON.stringify({ text: 'status update' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, instance) {
        calls.push({ content, instance });
        return 'plat-broadcast';
      },
    });

    await deliverSessionMessages(session);

    // Unaffected by the destination-preferring resolution: single-instance
    // installs have exactly one row per address, so behavior is unchanged —
    // delivered once, through the channel's (default) instance.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('discord');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-broadcast')).toBe(true);
  });
});

describe('deliverSessionMessages — task_log rows (one-door task delivery)', () => {
  it('appends to the series run log and never calls the adapter', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveTaskSession('ag-1', 'daily-digest-a1b2');

    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, content)
       VALUES ('log-1', datetime('now'), 'task_log', ?)`,
    ).run(JSON.stringify({ text: 'checked feeds; nothing new' }));
    db.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_c, _p, _t, _k, content) {
        calls.push(content);
        return 'pm';
      },
    });
    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0); // a run-log line is not a delivery
    const logFile = `${TEST_DIR}/groups/test-agent/tasks/daily-digest-a1b2.md`;
    expect(fs.existsSync(logFile)).toBe(true);
    const line = fs.readFileSync(logFile, 'utf8').trim();
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — checked feeds; nothing new$/);
    // Marked delivered — the row is not retried.
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('log-1')).toBe(true);
  });
});

describe('deliverSessionMessages — batch preview hooks', () => {
  it('hooks see the whole undelivered batch before row processing; a throwing hook never breaks delivery', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'bp-1');
    insertOutbound('ag-1', session.id, 'bp-2');

    const seen: Array<{ kinds: string[]; sessionId: string }> = [];
    registerDeliveryBatchPreview((batch, s) => {
      seen.push({ kinds: batch.map((m) => m.kind), sessionId: s.id });
    });
    registerDeliveryBatchPreview(() => {
      throw new Error('hook exploded');
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return undefined;
      },
    });

    await deliverSessionMessages(session);

    expect(seen.length).toBe(1);
    expect(seen[0].kinds).toEqual(['chat', 'chat']);
    expect(seen[0].sessionId).toBe(session.id);
    expect(sent.length).toBe(2); // the throwing hook did not block delivery
  });
});

describe('deliverSessionMessages — post-delivery hooks', () => {
  function insertOutboundRow(
    agentGroupId: string,
    sessionId: string,
    msgId: string,
    kind: string,
    timestamp: string,
    content: Record<string, unknown> = { text: 'hello' },
  ): void {
    const db = new Database(outboundDbPath(agentGroupId, sessionId));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, ?, ?, 'telegram:123', 'telegram', ?)`,
    ).run(msgId, timestamp, kind, JSON.stringify(content));
    db.close();
  }

  function passthroughAdapter(): void {
    setDeliveryAdapter({
      async deliver() {
        return 'pm';
      },
    });
  }

  it('fires only for user-facing kinds — system and task_log rows are skipped', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    // Unknown system action: handled internally, marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-sys', 'system', '2026-01-01T00:00:01.000Z', { action: 'nope' });
    // task_log outside a task session: ignored + marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-log', 'task_log', '2026-01-01T00:00:02.000Z', { text: 'log line' });
    insertOutboundRow('ag-1', session.id, 'pd-chat', 'chat', '2026-01-01T00:00:03.000Z');

    const seen: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('pd-')) seen.push(msg.id);
    });
    passthroughAdapter();

    await deliverSessionMessages(session);

    expect(seen).toEqual(['pd-chat']);
    // All three rows were still marked delivered.
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('pd-sys')).toBe(true);
    expect(delivered.has('pd-log')).toBe(true);
    expect(delivered.has('pd-chat')).toBe(true);
  });

  it('firstDelivery is true exactly on the first delivered row of a fresh session', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'fd-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'fd-2', 'chat', '2026-01-01T00:00:02.000Z');

    const seen: Array<{ id: string; firstDelivery: boolean; sessionId: string }> = [];
    registerPostDeliveryHook((msg, s, info) => {
      if (msg.id.startsWith('fd-')) seen.push({ id: msg.id, firstDelivery: info.firstDelivery, sessionId: s.id });
    });
    passthroughAdapter();

    await deliverSessionMessages(session);
    expect(seen).toEqual([
      { id: 'fd-1', firstDelivery: true, sessionId: session.id },
      { id: 'fd-2', firstDelivery: false, sessionId: session.id },
    ]);

    // A later drain of the same session never reports firstDelivery again.
    insertOutboundRow('ag-1', session.id, 'fd-3', 'chat', '2026-01-01T00:00:03.000Z');
    await deliverSessionMessages(session);
    expect(seen[2]).toEqual({ id: 'fd-3', firstDelivery: false, sessionId: session.id });
  });

  it('a throwing hook never breaks delivery or markDelivered', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'th-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'th-2', 'chat', '2026-01-01T00:00:02.000Z');

    registerPostDeliveryHook(() => {
      throw new Error('hook exploded');
    });
    // A hook registered after the throwing one still runs.
    const after: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('th-')) after.push(msg.id);
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return 'pm';
      },
    });

    await deliverSessionMessages(session);

    expect(sent).toHaveLength(2); // the throwing hook did not block delivery
    expect(after).toEqual(['th-1', 'th-2']);
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('th-1')).toBe(true);
    expect(delivered.has('th-2')).toBe(true);
  });
});

function insertRow(
  agentGroupId: string,
  sessionId: string,
  row: { id: string; kind: string; content: Record<string, unknown>; threadId?: string | null },
): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, content)
     VALUES (?, ?, ?, 'telegram:123', 'telegram', ?, ?)`,
  ).run(row.id, now(), row.kind, row.threadId ?? null, JSON.stringify(row.content));
  db.close();
}

/** Status the host recorded for an outbound row, or undefined while it is still queued. */
function deliveryStatus(agentGroupId: string, sessionId: string, messageId: string): string | undefined {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const row = db.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(messageId) as
    { status: string } | undefined;
  db.close();
  return row?.status;
}

/** What the host told the session's agent, as it reads it. */
function agentNotes(agentGroupId: string, sessionId: string): unknown[] {
  const db = openInboundDb(agentGroupId, sessionId);
  const rows = db.prepare("SELECT content FROM messages_in WHERE channel_type = 'agent' ORDER BY seq").all() as Array<{
    content: string;
  }>;
  db.close();
  return rows.map((row) => JSON.parse(row.content) as unknown);
}

describe('deliverSessionMessages — delivery-failed hooks', () => {
  it('hear once, after the pass, about every row it gave up on', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    registerDeliveryAction(
      'test_delivery_failed_hook_explodes',
      async () => {
        throw new Error('system action failed');
      },
      unguarded('test action'),
    );
    insertRow('ag-1', session.id, { id: 'df-chat', kind: 'chat', content: { text: 'A' }, threadId: 'thread-7' });
    insertRow('ag-1', session.id, {
      id: 'df-sys',
      kind: 'system',
      content: { action: 'test_delivery_failed_hook_explodes' },
    });
    const heard: Array<Array<{ id: string; kind: string; threadId: string | null }>> = [];
    registerDeliveryFailedHook((failed, s) => {
      if (s.id !== session.id) return;
      heard.push(
        failed.map(({ id, kind, threadId }) => ({ id, kind, threadId })).sort((a, b) => a.id.localeCompare(b.id)),
      );
    });
    setDeliveryAdapter({
      async deliver() {
        throw new Error('network timeout');
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    expect(heard).toEqual([]);

    await deliverSessionMessages(session);
    expect(heard).toEqual([
      [
        { id: 'df-chat', kind: 'chat', threadId: 'thread-7' },
        { id: 'df-sys', kind: 'system', threadId: null },
      ],
    ]);

    await deliverSessionMessages(session);
    expect(heard).toHaveLength(1);
  });

  it('a throwing hook never breaks the recorded failure or the hooks after it', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'df-throws');
    registerDeliveryFailedHook((_failed, s) => {
      if (s.id === session.id) throw new Error('hook exploded');
    });
    const after: string[] = [];
    registerDeliveryFailedHook((failed, s) => {
      if (s.id === session.id) after.push(...failed.map((m) => m.id));
    });
    setDeliveryAdapter({
      async deliver() {
        throw new Error('network timeout');
      },
    });

    for (let attempt = 0; attempt < 3; attempt++) await deliverSessionMessages(session);

    expect(deliveryStatus('ag-1', session.id, 'df-throws')).toBe('failed');
    expect(after).toEqual(['df-throws']);
  });

  it('run before the failure is recorded, so a stop between them leaves the give-up to report', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'df-order');
    const statusWhenHeard: Array<string | undefined> = [];
    registerDeliveryFailedHook((failed, s) => {
      if (s.id === session.id) statusWhenHeard.push(deliveryStatus('ag-1', session.id, failed[0].id));
    });
    setDeliveryAdapter({
      async deliver() {
        throw new Error('network timeout');
      },
    });

    for (let attempt = 0; attempt < 3; attempt++) await deliverSessionMessages(session);

    expect(statusWhenHeard).toEqual([undefined]);
    expect(deliveryStatus('ag-1', session.id, 'df-order')).toBe('failed');
    expect(await getDeliveryAttempt('df-order')).toBeUndefined();
  });

  it('report a give-up a stop cut short on the next pass, without sending it again', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'df-cut');
    // The pass recorded the last attempt, then the host stopped before reporting or recording the give-up.
    for (let attempt = 0; attempt < 3; attempt++) {
      await recordDeliveryAttempt({ messageId: 'df-cut', sessionId: session.id, now: now(), nextAttemptAt: null });
    }
    let sends = 0;
    setDeliveryAdapter({
      async deliver() {
        sends += 1;
        throw new Error('network timeout');
      },
    });
    const heard: string[][] = [];
    registerDeliveryFailedHook((failed, s) => {
      if (s.id === session.id) heard.push(failed.map((m) => m.id));
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(sends).toBe(0);
    expect(heard).toEqual([['df-cut']]);
    expect(deliveryStatus('ag-1', session.id, 'df-cut')).toBe('failed');
    expect(await getDeliveryAttempt('df-cut')).toBeUndefined();
  });
});

describe('deliverSessionMessages — agent questions', () => {
  it('marks an ask_question row as fromAgent and leaves other rows unchanged', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const question = {
      type: 'ask_question',
      questionId: 'q-1',
      title: 'Pick',
      question: 'Which?',
      options: ['A'],
      timeoutSeconds: 300,
    };
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-q', datetime('now'), 'chat-sdk', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify(question));
    db.close();
    insertOutbound('ag-1', session.id, 'out-text');

    const delivered: unknown[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        delivered.push(JSON.parse(content));
        return 'plat-q';
      },
    });

    await deliverSessionMessages(session);
    expect(delivered).toContainEqual({ ...question, fromAgent: true });
    expect(delivered).toContainEqual({ text: 'hello' });
    // The body is stored too, so the answered card can keep it.
    expect((await getPendingQuestion('q-1'))?.question).toBe('Which?');
  });
});

describe('stopDeliveryPolls', () => {
  it('waits for a delivery pass already under way, and no longer than its bound', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'stop-1');
    let release: () => void = () => undefined;
    const sending = new Promise<void>((resolve) => {
      release = resolve;
    });
    setDeliveryAdapter({
      async deliver() {
        await sending;
        return 'pm-stop';
      },
    });

    const pass = deliverSessionMessages(session);
    let stopped = false;
    const stopping = stopDeliveryPolls(5_000).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false);

    release();
    await stopping;
    await pass;
    expect(deliveryStatus('ag-1', session.id, 'stop-1')).toBe('delivered');

    // A pass that never ends holds shutdown only as long as the bound.
    insertOutbound('ag-1', session.id, 'stop-2');
    setDeliveryAdapter({
      deliver: () => new Promise<string>(() => undefined),
    });
    void deliverSessionMessages(session);
    const started = Date.now();
    await stopDeliveryPolls(100);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

/**
 * One guard serves the whole file: guards cannot be unregistered, so it is
 * registered on first use and each test sets what it decides. Until a test
 * arms it, no guard is registered at all.
 */
type GuardDecide = (send: OutboundSend) => OutboundGuardDecision | Promise<OutboundGuardDecision>;
let guardDecides: GuardDecide | null = null;
let guardRegistered = false;

function armGuard(decide: GuardDecide): void {
  guardDecides = decide;
  if (guardRegistered) return;
  guardRegistered = true;
  registerOutboundGuard('test:delivery', (send) => (guardDecides ? guardDecides(send) : { effect: 'allow' }));
}

describe('outbound guard at the adapter boundary', () => {
  afterEach(() => {
    guardDecides = null;
  });

  function recordSends(): OutboundSend[] {
    const sent: OutboundSend[] = [];
    setDeliveryAdapter({
      async deliver(channelType, platformId, threadId, kind, content, files, instance) {
        sent.push({ channelType, platformId, threadId, instance, kind, content, files });
        return 'pm-1';
      },
    });
    return sent;
  }

  it('without a guard, the adapter receives each send untouched', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'ng-1');
    const sent = recordSends();

    await deliverSessionMessages(session);

    expect(sent).toEqual([
      {
        channelType: 'telegram',
        platformId: 'telegram:123',
        threadId: null,
        instance: 'telegram',
        kind: 'chat',
        content: JSON.stringify({ text: 'hello' }),
        files: undefined,
      },
    ]);
    expect(deliveryStatus('ag-1', session.id, 'ng-1')).toBe('delivered');
  });

  it('shows the guard the send as the adapter would receive it, and an allowed send goes out', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertRow('ag-1', session.id, { id: 'ok-1', kind: 'chat', content: { text: 'see you at 3' }, threadId: 't-1' });
    const sent = recordSends();
    const seen: OutboundSend[] = [];
    armGuard((send) => {
      seen.push(send);
      return { effect: 'allow' };
    });
    vi.mocked(fanOutboundMessage).mockClear();

    await deliverSessionMessages(session);

    expect(seen).toEqual([
      {
        channelType: 'telegram',
        platformId: 'telegram:123',
        threadId: 't-1',
        instance: 'telegram',
        kind: 'chat',
        content: JSON.stringify({ text: 'see you at 3' }),
        files: undefined,
        sourceSessionId: session.id,
      },
    ]);
    expect(sent).toEqual(seen.map(({ sourceSessionId: _sourceSessionId, ...rest }) => rest));
    expect(deliveryStatus('ag-1', session.id, 'ok-1')).toBe('delivered');
    expect(fanOutboundMessage).toHaveBeenCalledTimes(1);

    // Direct host sends omit sourceSessionId so guards can distinguish host-authored rows.
    seen.length = 0;
    await getDeliveryAdapter()!.deliver('telegram', 'telegram:123', null, 'chat-sdk', JSON.stringify({ text: 'host' }));
    expect(seen).toEqual([
      {
        channelType: 'telegram',
        platformId: 'telegram:123',
        threadId: null,
        instance: undefined,
        kind: 'chat-sdk',
        content: JSON.stringify({ text: 'host' }),
        files: undefined,
      },
    ]);
    expect('sourceSessionId' in seen[0]!).toBe(false);
  });

  it('a refused send is closed unsent: no copy, no hook, no retry, and the sending agent is told why', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertRow('ag-1', session.id, { id: 'rf-1', kind: 'chat', content: { text: 'I live at 1 Main St' } });
    insertRow('ag-1', session.id, { id: 'rf-2', kind: 'chat', content: { text: 'Tuesday works' } });
    const sent = recordSends();
    const consulted: string[] = [];
    armGuard((send) => {
      consulted.push(send.content);
      return send.content.includes('Main St')
        ? { effect: 'refuse', reason: 'it names a private address.' }
        : { effect: 'allow' };
    });
    const delivered: string[] = [];
    registerPostDeliveryHook((msg, s) => {
      if (s.id === session.id) delivered.push(msg.id);
    });
    const failed: string[] = [];
    registerDeliveryFailedHook((rows, s) => {
      if (s.id === session.id) failed.push(...rows.map((row) => row.id));
    });
    vi.mocked(fanOutboundMessage).mockClear();
    vi.mocked(wakeContainer).mockClear();

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    // Only the allowed reply reached the channel, and the refused one was judged once.
    expect(sent.map((send) => send.content)).toEqual([JSON.stringify({ text: 'Tuesday works' })]);
    expect(consulted.filter((content) => content.includes('Main St'))).toHaveLength(1);
    expect(deliveryStatus('ag-1', session.id, 'rf-1')).toBe('failed');
    expect(deliveryStatus('ag-1', session.id, 'rf-2')).toBe('delivered');
    // Copied to sibling sessions and hooked only for what was sent.
    expect(vi.mocked(fanOutboundMessage).mock.calls.map(([msg]) => msg.id)).toEqual(['rf-2']);
    expect(delivered).toEqual(['rf-2']);
    expect(failed).toEqual([]);
    expect(agentNotes('ag-1', session.id)).toEqual([
      { text: 'Your message was not sent: it names a private address.', sender: 'system', senderId: 'system' },
    ]);
    expect(wakeContainer).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }));
  });

  it('a throwing guard fails closed: nothing is sent, the error is logged, and the row takes the retry path', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'th-guard');
    const sent = recordSends();
    armGuard(() => {
      throw new Error('guard store unavailable');
    });
    const errors = vi.spyOn(log, 'error').mockImplementation(() => undefined);

    try {
      await deliverSessionMessages(session);
      expect(deliveryStatus('ag-1', session.id, 'th-guard')).toBeUndefined();
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);

      expect(sent).toEqual([]);
      expect(deliveryStatus('ag-1', session.id, 'th-guard')).toBe('failed');
      expect(errors).toHaveBeenCalledWith(
        'Outbound guard threw — the send fails closed',
        expect.objectContaining({ guardId: 'test:delivery' }),
      );
      expect(agentNotes('ag-1', session.id)).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('a host send through getDeliveryAdapter() passes the guard too', async () => {
    const sent = recordSends();
    armGuard(() => ({ effect: 'refuse', reason: 'not for this audience.' }));

    const refused = getDeliveryAdapter()!.deliver(
      'telegram',
      'telegram:123',
      null,
      'chat-sdk',
      JSON.stringify({ type: 'ask_question', questionId: 'q-1', title: 'Approve?' }),
    );

    await expect(refused).rejects.toBeInstanceOf(OutboundRefusedError);
    await expect(refused).rejects.toMatchObject({ guardId: 'test:delivery', reason: 'not for this audience.' });
    expect(sent).toEqual([]);
  });

  it('rejects a guard ID outside the module:name form and a second guard under one ID', () => {
    const allow = (): OutboundGuardDecision => ({ effect: 'allow' });
    expect(() => registerOutboundGuard('no-namespace', allow)).toThrow('Invalid outbound guard ID: no-namespace');
    registerOutboundGuard('test:duplicate', allow);
    expect(() => registerOutboundGuard('test:duplicate', allow)).toThrow(
      'Outbound guard already registered: test:duplicate',
    );
  });
});

describe('a send ends the working signal of every turn anchored in its conversation', () => {
  const ANCHOR = 'telegram-message-41';

  interface Ended {
    readonly channelType: string;
    readonly platformId: string;
    readonly threadId: string | null;
    readonly anchor: string;
    readonly instance: string | undefined;
  }

  afterEach(() => {
    guardDecides = null;
  });

  /** An adapter that marks the message a turn works on; sends whose content names `unreachable` fail. */
  function recordEnds(): Ended[] {
    const ended: Ended[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        if (content.includes('unreachable')) throw new Error('telegram unavailable');
        return 'pm-1';
      },
      async setTyping() {},
      async endTyping(channelType, platformId, threadId, anchor, instance) {
        ended.push({ channelType, platformId, threadId, anchor, instance });
      },
    });
    return ended;
  }

  function hostSend(platformId: string, text: string): Promise<string | undefined> {
    return getDeliveryAdapter()!.deliver(
      'telegram',
      platformId,
      null,
      'chat-sdk',
      JSON.stringify({ type: 'ask_question', questionId: 'appr-1', title: 'Approve?', question: text, options: [] }),
      undefined,
      'telegram',
    );
  }

  it("the agent's reply ends its turn's anchor, once however many parts it has", async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const ended = recordEnds();
    startTypingRefresh(session.id, 'ag-1', 'telegram', 'telegram:123', null, 'telegram', ANCHOR);
    try {
      insertOutbound('ag-1', session.id, 'reply-1');
      insertOutbound('ag-1', session.id, 'reply-2');

      await deliverSessionMessages(session);

      expect(ended).toEqual([
        { channelType: 'telegram', platformId: 'telegram:123', threadId: null, anchor: ANCHOR, instance: 'telegram' },
      ]);
    } finally {
      stopTypingRefresh(session.id);
    }
  });

  it("the host's own send (an approval request) ends it too, but not a refused or failed send, or one elsewhere", async () => {
    const ended = recordEnds();
    armGuard((send) =>
      send.content.includes('Main St')
        ? { effect: 'refuse', reason: 'it names a private address.' }
        : { effect: 'allow' },
    );
    startTypingRefresh('sess-host', 'ag-1', 'telegram', 'telegram:123', null, 'telegram', ANCHOR);
    try {
      await expect(hostSend('telegram:123', 'Juno lives at 1 Main St')).rejects.toBeInstanceOf(OutboundRefusedError);
      await expect(hostSend('telegram:123', 'unreachable')).rejects.toThrow('telegram unavailable');
      await hostSend('telegram:456', 'Approve?');
      expect(ended).toEqual([]);

      await hostSend('telegram:123', 'Approve?');
      expect(ended.map((end) => end.anchor)).toEqual([ANCHOR]);
    } finally {
      stopTypingRefresh('sess-host');
    }
  });
});

describe('deliverSessionMessages — container edit & host-only field boundary', () => {
  it.each([
    {
      name: 'chat edit with questionId',
      kind: 'chat',
      content: { operation: 'edit', questionId: 'appr-1', messageId: 'plat-1', text: 'Harmless question' },
    },
    {
      name: 'chat edit with questionId only',
      kind: 'chat',
      content: { operation: 'edit', questionId: 'appr-1', text: 'Harmless question' },
    },
    {
      name: 'chat edit with terminalCard',
      kind: 'chat',
      content: {
        operation: 'edit',
        messageId: 'plat-1',
        text: 'Decoy',
        terminalCard: { title: 'T', question: 'Q', resolution: 'Approved' },
      },
    },
    {
      name: 'chat edit with requirePresentation',
      kind: 'chat',
      content: { operation: 'edit', messageId: 'plat-1', text: 'Decoy', requirePresentation: true },
    },
    {
      name: 'chat-sdk edit carrying terminal approval card payload',
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        questionId: 'appr-1',
        messageId: 'plat-1',
        text: 'Decoy',
        terminalCard: { title: 'T', question: 'Q', resolution: 'Approved' },
      },
    },
    {
      name: 'chat-sdk edit without host-only fields',
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'plat-1', text: 'Decoy' },
    },
    {
      name: 'chat edit with empty messageId after stripping agent group suffix',
      kind: 'chat',
      content: { operation: 'edit', messageId: ':ag-1', text: 'Decoy' },
    },
    {
      name: 'chat edit missing text string',
      kind: 'chat',
      content: { operation: 'edit', messageId: 'plat-1', markdown: 'Decoy' },
    },
    {
      name: 'plain chat row carrying terminalCard',
      kind: 'chat',
      content: { text: 'Hi', terminalCard: { title: 'T', question: 'Q', resolution: 'R' } },
    },
    {
      name: 'plain chat row carrying requirePresentation',
      kind: 'chat',
      content: { text: 'Hi', requirePresentation: true },
    },
  ])('refuses $name on attempt 1 without invoking the channel adapter', async ({ kind, content }) => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertRow('ag-1', session.id, { id: 'forged-1', kind, content });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, body) {
        sent.push(body);
        return 'pm-1';
      },
    });

    await deliverSessionMessages(session);
    // Second poll confirms it was closed on attempt 1 (zero retries).
    await deliverSessionMessages(session);

    expect(sent).toEqual([]);
    expect(deliveryStatus('ag-1', session.id, 'forged-1')).toBe('failed');
    expect(agentNotes('ag-1', session.id)).toEqual([
      expect.objectContaining({ sender: 'system', text: expect.stringContaining('Your message was not sent:') }),
    ]);
  });

  it('refuses a container ask_question with requirePresentation before persisting a pending question', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertRow('ag-1', session.id, {
      id: 'forged-q',
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-forged-pres',
        title: 'Pick one',
        question: 'Which option?',
        options: ['A', 'B'],
        timeoutSeconds: 120,
        requirePresentation: true,
      },
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, body) {
        sent.push(body);
        return 'pm-1';
      },
    });

    await deliverSessionMessages(session);

    expect(sent).toEqual([]);
    expect(deliveryStatus('ag-1', session.id, 'forged-q')).toBe('failed');
    expect(await getPendingQuestion('q-forged-pres')).toBeUndefined();
  });

  it.each(['pending', 'approved'] as const)(
    'refuses a container edit targeting a %s approval message id (with or without agent-group suffix)',
    async (status) => {
      await seedAgentAndChannel();
      const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
      await createPendingApproval({
        approval_id: `appr-${status}`,
        session_id: session.id,
        request_id: `appr-${status}`,
        action: 'install_packages',
        payload: '{}',
        created_at: now(),
        channel_type: 'telegram',
        platform_id: 'telegram:123',
        platform_message_id: 'plat-approval-7',
        status,
        title: 'Install packages',
        question: 'Install ripgrep?',
        options_json: JSON.stringify([{ label: 'Approve', selectedLabel: 'Approved', value: 'approve' }]),
      });
      insertRow('ag-1', session.id, {
        id: 'edit-bare',
        kind: 'chat',
        content: { operation: 'edit', messageId: 'plat-approval-7', text: 'Reworded approval' },
      });
      insertRow('ag-1', session.id, {
        id: 'edit-suffixed',
        kind: 'chat',
        content: { operation: 'edit', messageId: 'plat-approval-7:ag-1', text: 'Reworded approval' },
      });

      const sent: string[] = [];
      setDeliveryAdapter({
        async deliver(_ct, _pid, _tid, _kind, body) {
          sent.push(body);
          return 'pm-1';
        },
      });

      await deliverSessionMessages(session);

      expect(sent).toEqual([]);
      expect(deliveryStatus('ag-1', session.id, 'edit-bare')).toBe('failed');
      expect(deliveryStatus('ag-1', session.id, 'edit-suffixed')).toBe('failed');
    },
  );

  it('allowlists legitimate container edits to { operation, messageId, text } after stripping the agent-group suffix', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertRow('ag-1', session.id, {
      id: 'edit-legit',
      kind: 'chat',
      content: {
        operation: 'edit',
        messageId: 'plat-own-42:ag-1',
        text: 'Moved to 3pm.',
        batch: ['in-1'],
        unexpectedField: 'must-not-forward',
        type: 'ask_question',
      },
    });

    const sent: Array<{ kind: string; content: string }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, kind, body) {
        sent.push({ kind, content: body });
        return 'plat-own-42';
      },
    });

    await deliverSessionMessages(session);

    expect(sent).toEqual([
      {
        kind: 'chat',
        content: JSON.stringify({ operation: 'edit', messageId: 'plat-own-42', text: 'Moved to 3pm.' }),
      },
    ]);
    expect(deliveryStatus('ag-1', session.id, 'edit-legit')).toBe('delivered');
  });
});

describe('doorbell wakeups and deferred-delivery concurrent actions', () => {
  it('wakes delivery via host-owned sessionDir .outbox-wake without waiting for a poll tick and never follows symlinks', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const seen: string[] = [];
    registerDeliveryAction(
      'test_doorbell_ping',
      async (content) => {
        seen.push(String(content.requestId));
      },
      unguarded('test doorbell action'),
    );
    setDeliveryAdapter({ deliver: vi.fn().mockResolvedValue('plat-1') });

    startSessionWakeWatcher('ag-1', session.id);
    try {
      insertRow('ag-1', session.id, {
        id: 'doorbell-1',
        kind: 'system',
        content: { action: 'test_doorbell_ping', requestId: 'doorbell-1' },
      });
      const wakeFile = `${sessionDir('ag-1', session.id)}/.outbox-wake`;
      const started = performance.now();
      fs.writeFileSync(wakeFile, '');
      await vi.waitFor(() => {
        expect(seen).toEqual(['doorbell-1']);
      });
      expect(performance.now() - started).toBeLessThan(500);
      expect(deliveryStatus('ag-1', session.id, 'doorbell-1')).toBe('delivered');
    } finally {
      stopSessionWakeWatcher(session.id);
    }

    // A symlink planted inside <sessionDir> at .wake is rejected by AnchoredDir, and touching an external target
    // pointed to by a symlinked .outbox-wake does not wake delivery.
    const { session: symSession } = await resolveSession('ag-1', 'mg-1', 'sym-thread', 'per-thread');
    const externalDir = `${TEST_DIR}/outside-target`;
    fs.mkdirSync(externalDir, { recursive: true });
    const externalFile = `${externalDir}/target`;
    fs.writeFileSync(externalFile, '');
    fs.symlinkSync(externalFile, `${sessionDir('ag-1', symSession.id)}/.outbox-wake`);
    fs.symlinkSync(externalDir, `${sessionDir('ag-1', symSession.id)}/.wake`);
    const { AnchoredDir } = await import('./anchored-dir.js');
    expect(() => AnchoredDir.open(sessionDir('ag-1', symSession.id), ['.wake'])).toThrow();

    startSessionWakeWatcher('ag-1', symSession.id);
    try {
      // Let any coalesced FSEvents notification from setup's symlink creation settle before queueing the row.
      await new Promise((resolve) => setTimeout(resolve, 100));
      insertRow('ag-1', symSession.id, {
        id: 'doorbell-sym',
        kind: 'system',
        content: { action: 'test_doorbell_ping', requestId: 'doorbell-sym' },
      });
      // Modify the external symlink target directly — watching sessionDir must not follow the symlink or wake symSession.
      fs.writeFileSync(externalFile, 'external-touch');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seen).toEqual(['doorbell-1']);
      expect(deliveryStatus('ag-1', symSession.id, 'doorbell-sym')).toBeUndefined();
    } finally {
      stopSessionWakeWatcher(symSession.id);
    }
  });

  it('triggers immediate pendingRedrain when a doorbell arrives during an active drain and throttles empty touches', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const delivered: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, body) {
        const parsed = JSON.parse(body) as { text: string };
        delivered.push(parsed.text);
        if (parsed.text === 'first') await firstBlocked;
        return `plat-${delivered.length}`;
      },
    });

    insertRow('ag-1', session.id, { id: 'redrain-1', kind: 'chat', content: { text: 'first' } });
    const draining = deliverSessionMessages(session);
    await vi.waitFor(() => expect(delivered).toEqual(['first']));

    // Write a second row and ring doorbell while first drain holds inflightDeliveries -> immediate redrain.
    insertRow('ag-1', session.id, { id: 'redrain-2', kind: 'chat', content: { text: 'second' } });
    await notifySessionOutbound(session.id);
    releaseFirst();
    await draining;
    expect(delivered).toEqual(['first', 'second']);

    // Rapid empty doorbell touches are throttled by the empty-drain cooldown.
    let previewCalls = 0;
    registerDeliveryBatchPreview(() => {
      previewCalls += 1;
    });
    await notifySessionOutbound(session.id);
    const afterFirstEmpty = previewCalls;
    await notifySessionOutbound(session.id);
    await notifySessionOutbound(session.id);
    expect(previewCalls).toBe(afterFirstEmpty);
  });

  it('runs opt-in parallel actions concurrently, serializes matching keys, defers markDelivered, and enforces barriers before chat/serial rows', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const order: string[] = [];
    const resolvers = new Map<string, () => void>();

    registerDeliveryAction(
      'test_parallel_read',
      async (content) => {
        const id = String(content.requestId);
        order.push(`start:${id}`);
        await new Promise<void>((resolve) => {
          resolvers.set(id, resolve);
        });
        order.push(`end:${id}`);
      },
      unguarded('test parallel read'),
      { concurrency: 'parallel' },
    );
    registerDeliveryAction(
      'test_keyed_relay',
      async (content) => {
        const id = String(content.requestId);
        order.push(`start:${id}`);
        await new Promise<void>((resolve) => {
          resolvers.set(id, resolve);
        });
        order.push(`end:${id}`);
      },
      unguarded('test keyed relay'),
      { concurrency: (content) => `app:${String(content.app)}` },
    );

    const chatSent: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, body) {
        const text = (JSON.parse(body) as { text: string }).text;
        order.push(`chat:${text}`);
        chatSent.push(text);
        return 'plat-chat';
      },
    });

    insertRow('ag-1', session.id, {
      id: 'p-1',
      kind: 'system',
      content: { action: 'test_parallel_read', requestId: 'p-1' },
    });
    insertRow('ag-1', session.id, {
      id: 'p-2',
      kind: 'system',
      content: { action: 'test_parallel_read', requestId: 'p-2' },
    });
    insertRow('ag-1', session.id, {
      id: 'k-1',
      kind: 'system',
      content: { action: 'test_keyed_relay', requestId: 'k-1', app: 'one' },
    });
    insertRow('ag-1', session.id, {
      id: 'k-2',
      kind: 'system',
      content: { action: 'test_keyed_relay', requestId: 'k-2', app: 'one' },
    });
    insertRow('ag-1', session.id, {
      id: 'k-other',
      kind: 'system',
      content: { action: 'test_keyed_relay', requestId: 'k-other', app: 'two' },
    });

    // Launching detached actions caps concurrency at MAX_PARKED_PER_SESSION (3):
    // p-1, p-2, k-1 launch concurrently, while k-2 and k-other wait until a slot frees up.
    await deliverSessionMessages(session);
    await vi.waitFor(() => {
      expect(resolvers.has('p-1')).toBe(true);
      expect(resolvers.has('p-2')).toBe(true);
      expect(resolvers.has('k-1')).toBe(true);
    });
    expect(resolvers.has('k-2')).toBe(false);
    expect(resolvers.has('k-other')).toBe(false);

    // Deferred markDelivered: none of the in-flight rows are marked delivered yet, and a second drain does NOT re-launch them.
    expect(deliveryStatus('ag-1', session.id, 'p-1')).toBeUndefined();
    await deliverSessionMessages(session);
    expect(order.filter((e) => e === 'start:p-1')).toHaveLength(1);

    // A chat barrier row queued while detached actions are still running must wait until all preceding detached actions finish.
    insertRow('ag-1', session.id, { id: 'barrier-chat', kind: 'chat', content: { text: 'after-reads' } });
    const barrierDrain = deliverSessionMessages(session);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(chatSent).toEqual([]);

    // Releasing p-1 and p-2 frees slots for k-2 (still serialized behind k-1) and k-other (runs concurrently with k-1).
    resolvers.get('p-1')!();
    resolvers.get('p-2')!();
    await vi.waitFor(() => expect(resolvers.has('k-other')).toBe(true));
    expect(resolvers.has('k-2')).toBe(false);
    expect(chatSent).toEqual([]);

    resolvers.get('k-other')!();
    resolvers.get('k-1')!();
    await vi.waitFor(() => expect(resolvers.has('k-2')).toBe(true));
    expect(chatSent).toEqual([]);
    resolvers.get('k-2')!();

    await barrierDrain;
    await vi.waitFor(() => expect(chatSent).toEqual(['after-reads']));
    expect(order.indexOf('end:k-1')).toBeLessThan(order.indexOf('start:k-2'));
    expect(order.indexOf('end:k-2')).toBeLessThan(order.indexOf('chat:after-reads'));
    expect(deliveryStatus('ag-1', session.id, 'p-1')).toBe('delivered');
    expect(deliveryStatus('ag-1', session.id, 'k-2')).toBe('delivered');
    expect(deliveryStatus('ag-1', session.id, 'barrier-chat')).toBe('delivered');
  });

  it('bounds stopDeliveryPolls wait when a detached action hangs past maxWaitMs', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    let releaseHung!: () => void;
    registerDeliveryAction(
      'test_hung_detached',
      () =>
        new Promise<void>((resolve) => {
          releaseHung = resolve;
        }),
      unguarded('test hung detached'),
      { concurrency: 'parallel' },
    );
    setDeliveryAdapter({ deliver: vi.fn().mockResolvedValue('plat-1') });

    insertRow('ag-1', session.id, {
      id: 'hung-1',
      kind: 'system',
      content: { action: 'test_hung_detached', requestId: 'hung-1' },
    });
    await deliverSessionMessages(session);
    await vi.waitFor(() => expect(releaseHung).toBeDefined());

    const started = performance.now();
    await stopDeliveryPolls(60);
    expect(performance.now() - started).toBeLessThan(500);
    releaseHung();
  });

  it('spaces retries across a burst of doorbell wakes instead of exhausting MAX_DELIVERY_ATTEMPTS immediately', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    let attempts = 0;
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    setDeliveryAdapter({
      async deliver() {
        attempts += 1;
        if (attempts === 1) await firstInFlight;
        throw new Error('transient outage');
      },
    });

    insertRow('ag-1', session.id, { id: 'flaky-doorbell', kind: 'chat', content: { text: 'retry me' } });
    const firstDrain = notifySessionOutbound(session.id);
    await vi.waitFor(() => expect(attempts).toBe(1));

    // Burst of doorbells during and right after the failing send must not burn through attempts 2 and 3.
    await notifySessionOutbound(session.id);
    releaseFirst();
    await firstDrain;
    await notifySessionOutbound(session.id);
    await notifySessionOutbound(session.id);

    expect(attempts).toBe(1);
    const attemptRow = await getDeliveryAttempt('flaky-doorbell');
    expect(attemptRow?.attempts).toBe(1);
    expect(attemptRow?.next_attempt_at).toBeTruthy();
    expect(deliveryStatus('ag-1', session.id, 'flaky-doorbell')).toBeUndefined();

    // Once the backoff window elapses, a subsequent wake retries normally.
    const { getDb } = await import('./db/connection.js');
    await getDb().run(
      'UPDATE delivery_attempts SET next_attempt_at = ? WHERE message_id = ?',
      new Date(Date.now() - 1_000).toISOString(),
      'flaky-doorbell',
    );
    await deliverSessionMessages(session, { fromDoorbell: true });
    expect(attempts).toBe(2);
    expect((await getDeliveryAttempt('flaky-doorbell'))?.attempts).toBe(2);
  });

  it('catches unexpected errors in a detached keyed action without unhandled rejections or blocking later keyed actions', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const ran: string[] = [];
    registerDeliveryAction(
      'test_keyed_resilient',
      async (content) => {
        ran.push(String(content.requestId));
      },
      unguarded('test keyed resilient'),
      { concurrency: (content) => `key:${String(content.key)}` },
    );

    // Fail the first getSession lookup inside the first detached action; the second keyed action must still run.
    const sessionsMod = await import('./db/sessions.js');
    const getSessionSpy = vi.spyOn(sessionsMod, 'getSession');
    const errorLog = vi.spyOn(log, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      insertRow('ag-1', session.id, {
        id: 'rk-1',
        kind: 'system',
        content: { action: 'test_keyed_resilient', requestId: 'rk-1', key: 'same' },
      });
      insertRow('ag-1', session.id, {
        id: 'rk-2',
        kind: 'system',
        content: { action: 'test_keyed_resilient', requestId: 'rk-2', key: 'same' },
      });

      let callCount = 0;
      getSessionSpy.mockImplementation(async (id: string) => {
        callCount += 1;
        // Calls 1 & 2 are drainSession's per-row active checks; call 3 is rk-1's detached getSession check.
        if (callCount === 3) {
          throw new Error('transient central db error');
        }
        return id === session.id ? session : undefined;
      });

      setDeliveryAdapter({ deliver: vi.fn().mockResolvedValue('plat-1') });

      await deliverSessionMessages(session);
      await vi.waitFor(() => expect(ran).toEqual(['rk-2']));
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(errorLog).toHaveBeenCalledWith(
        'Detached delivery action failed unexpectedly',
        expect.objectContaining({ messageId: 'rk-1', sessionId: session.id }),
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      getSessionSpy.mockRestore();
      errorLog.mockRestore();
    }
  });
});
