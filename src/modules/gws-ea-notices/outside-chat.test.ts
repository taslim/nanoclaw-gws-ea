/**
 * An outside chat's failures reach main, and so does a chat whose agent lost
 * what main handed it. The chat's facts go to its agent again.
 *
 * Drives the real delivery and reconcile paths against a real central DB and
 * real session DBs. Only the container runner and the wake are mocked.
 */
import fs from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => ({ ROOT: `/tmp/gws-ea-outside-chat-notices-${process.pid}` }));

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: ROOT,
  GROUPS_DIR: `${ROOT}/groups`,
}));
vi.mock('../../container-runner.js', async (original) => ({
  ...(await original<typeof import('../../container-runner.js')>()),
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn(() => false),
  killContainer: vi.fn(),
  wakeContainer: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));

import { closeDb, getDb } from '../../db/connection.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { reconcileSession } from '../../reconcile-session.js';
import { requestWake } from '../../request-wake.js';
import { resolveSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { writeChatContext } from '../gws-ea-chats/context.js';
import { seedContext } from '../gws-ea-chats/testing/context-fixture.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import './index.js';

const ROUTE = { channelType: 'whatsapp', platformId: 'context@g.us', threadId: null } as const;
const MAX_TRIES = 5;
const MORGAN = 'gchat:users/morgan';

let main: Session;
let session: Session;
let chatId: string;
let matterId: string;
let queued = 0;

const now = () => new Date().toISOString();

function rowsOf(of: Session): Array<{ id: string; trigger: number; content: string }> {
  const db = new Database(inboundDbPath(of.agent_group_id, of.id), { readonly: true });
  try {
    return db.prepare('SELECT id, trigger, content FROM messages_in ORDER BY seq').all() as ReturnType<typeof rowsOf>;
  } finally {
    db.close();
  }
}

function notes(): Array<{ trigger: number; text: string; matters: string[] }> {
  return rowsOf(main).map((row) => {
    const content = JSON.parse(row.content) as { text: string; matters?: string[] };
    return { trigger: row.trigger, text: content.text, matters: content.matters ?? [] };
  });
}

const factsTold = () => rowsOf(session).filter((row) => row.id.startsWith('chat-context-')).length;

async function deliver(kind: string, content: Record<string, unknown>, from = session): Promise<void> {
  const db = new Database(outboundDbPath(from.agent_group_id, from.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, content)
     VALUES (?, ?, ?, ?, ?, NULL, ?)`,
  ).run(`out-${++queued}`, now(), kind, ROUTE.platformId, ROUTE.channelType, JSON.stringify(content));
  db.close();
  await deliverSessionMessages(from);
}

const turnFailed = (failure?: string, route: Record<string, unknown> = ROUTE) =>
  deliver('system', { action: 'turn_failed', ...route, batch: ['in-1'], ...(failure ? { failure } : {}) });

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  const seeded = await seedContext();
  session = seeded.session;
  chatId = seeded.chat.messaging_group_id;
  matterId = seeded.matter.id;
  await createMessagingGroup({
    id: 'mg-dm',
    channel_type: 'gchat',
    platform_id: 'gchat:spaces/morgan',
    name: 'Morgan Ellery',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUser({ id: MORGAN, kind: 'gchat', display_name: 'Morgan Ellery', created_at: now() });
  await bindVerifiedPrincipalUser(MORGAN, now());
  await upsertUserDm({
    user_id: MORGAN,
    channel_type: 'gchat',
    messaging_group_id: 'mg-dm',
    resolved_at: now(),
  });
  main = (await resolveSession('main', 'mg-dm', null, 'agent-shared')).session;
  await writeChatContext(session);
  setDeliveryAdapter({
    async deliver() {
      throw new Error('the channel is down');
    },
  });
  vi.mocked(requestWake).mockClear();
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

it('wakes main when a turn in the chat fails, naming the chat with its open matter', async () => {
  await turnFailed();

  const [note, ...others] = notes();
  expect(others).toEqual([]);
  expect(note.text).toContain(
    `Chat ${chatId} may be left unanswered: the chat agent's work on it failed before it finished.`,
  );
  expect(note.trigger).toBe(1);
  expect(note.matters).toEqual([matterId]);
  expect(vi.mocked(requestWake).mock.calls.map(([woken]) => woken.id)).toEqual([main.id]);
  expect(factsTold()).toBe(1);
});

it('tells the agent the chat’s facts again when the refused turn took them, and main what else went with it', async () => {
  await turnFailed('safeguard-refusal');

  expect(notes()).toHaveLength(1);
  expect(notes()[0].text).toContain('anything you handed it there needs handing over again if it still matters');
  expect(factsTold()).toBe(2);
  // Told, so an unchanged chat stays quiet.
  await writeChatContext(session);
  expect(factsTold()).toBe(2);
});

it('answers no failure of a turn that answered another agent', async () => {
  await turnFailed(undefined, { channelType: 'agent', platformId: 'main', threadId: null });
  expect(notes()).toEqual([]);
});

it('tells main of a message the host gave up on, and of a reply that never went out, but not of a reaction', async () => {
  const inbound = new Database(inboundDbPath(session.agent_group_id, session.id));
  inbound
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, platform_id, channel_type, content)
       VALUES ('in-lost', 1000, 'chat', ?, 'pending', ?, ?, ?, ?)`,
    )
    .run(now(), MAX_TRIES, ROUTE.platformId, ROUTE.channelType, JSON.stringify({ text: 'Does Friday work?' }));
  inbound.close();
  const outbound = new Database(outboundDbPath(session.agent_group_id, session.id));
  outbound
    .prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('in-lost', 'processing', ?)")
    .run(now());
  outbound.close();
  await reconcileSession(session.id);
  expect(notes().map((note) => note.text)).toEqual([
    expect.stringContaining(`Something that arrived in chat ${chatId} hasn't been answered`),
  ]);

  await deliver('chat', { operation: 'reaction', messageId: 'm-1', emoji: '👍' });
  await deliver('chat', { text: 'Friday works.' });
  for (let attempt = 0; attempt < 3; attempt++) {
    await getDb().run('UPDATE delivery_attempts SET next_attempt_at = NULL');
    await deliverSessionMessages(session);
  }
  expect(notes().slice(1)).toEqual([
    expect.objectContaining({ trigger: 1, text: expect.stringContaining(`wrote in chat ${chatId} didn't go out`) }),
  ]);
});

it('tells main once, and the agent its facts, when the chat’s conversation started over', async () => {
  await deliver('system', { action: 'session_started_over', continuation: 'fresh-1' });
  // The same report again, as after a stop before the host recorded it.
  await deliver('system', { action: 'session_started_over', continuation: 'fresh-1' });

  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toMatchObject({ trigger: 1, matters: [matterId] });
  expect(notes()[0].text).toContain(`In chat ${chatId}, the chat agent lost everything said so far and started over`);
  expect(factsTold()).toBeGreaterThan(1);
});

it('gives a job agent that started over its chat’s facts, and leaves main alone: it keeps its own memory', async () => {
  await getDb().run("UPDATE gws_ea_chats SET serving_agent_group_id='peer', state='job'");
  session = (await resolveSession('peer', chatId, null, 'shared')).session;
  await writeChatContext(session);

  await deliver('system', { action: 'session_started_over', continuation: 'fresh-1' });
  expect(notes()).toEqual([]);
  expect(factsTold()).toBe(2);

  await turnFailed();
  expect(notes()).toHaveLength(1);
});

it('tells main when a reminder’s turn fails, though a reminder has no route', async () => {
  await turnFailed(undefined, { channelType: null, platformId: null, threadId: null });
  expect(notes()).toHaveLength(1);
});

it('still hears of what the agent serving a chat fails at while the chat moves', async () => {
  await getDb().run("UPDATE gws_ea_chats SET state='moving'");
  await turnFailed();
  expect(notes()).toHaveLength(1);
});

it.each([
  ['moved to another agent', "state='job', serving_agent_group_id='peer'"],
  ['ended', "state='detached'"],
])('stays out of a chat that %s', async (_label, change) => {
  await getDb().run(`UPDATE gws_ea_chats SET ${change}`);
  await turnFailed('safeguard-refusal');
  await deliver('system', { action: 'session_started_over', continuation: 'fresh-1' });
  expect(notes()).toEqual([]);
  expect(factsTold()).toBe(1);
});
