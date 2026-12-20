import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = `/tmp/nanoclaw-gws-ea-share-test-${process.pid}`;

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  GROUPS_DIR: `/tmp/nanoclaw-gws-ea-share-test-${process.pid}/groups`,
  DATA_DIR: `/tmp/nanoclaw-gws-ea-share-test-${process.pid}/data`,
}));

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { dispatch } from '../../cli/dispatch.js';
import type { CallerContext, ResponseFrame } from '../../cli/frame.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  getDb,
  getPendingApproval,
  getPendingApprovalsByAction,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { SHARE_COMMAND, parseShareReply, type ShareReply } from '../../gws-ea/share-contract.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { resolveSession, resolveSystemSession, sessionDir, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { expireApproval } from '../approvals/lifecycle.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { mainSession, seedMain } from '../gws-ea-matters/testing/main-conversation.js';
import { createThread, recordThreadAddresses } from '../gws-ea-inbox/thread-map.js';
import '../gws-ea-inbox/index.js';
import '../gws-ea-profile/index.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { SHARE_APPROVAL } from './share.js';
import './index.js';

const PRINCIPAL_USER = 'gchat:users/morgan';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = new Date('2026-12-18T20:00:00.000Z');
const FROM = '2026-12-18T17:00:00.000Z';
const TO = '2026-12-18T19:30:00.000Z';
const SECRET = 'The surgeon confirmed Tuesday';

interface Card {
  readonly questionId: string;
  readonly title: string;
  readonly question: string;
  readonly options: readonly { readonly value: string }[];
}

let cards: Card[];
let deliver: () => Promise<string>;
let thread: Session;

beforeEach(async () => {
  // Timers stay real: approvals and the mailbox wait on them.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.mocked(requestWake).mockClear();
  cards = [];
  let posted = 0;
  deliver = async () => `msg-${(posted += 1)}`;
  setDeliveryAdapter({
    deliver: async (_channel, _platformId, _threadId, kind, content) => {
      const id = await deliver();
      const card = JSON.parse(content) as Card & { readonly operation?: string };
      if (kind === 'chat-sdk' && card.operation === undefined) cards.push(card);
      return id;
    },
  });
  await runMigrations(await initTestDb());
  await seedMain('America/New_York');
  await mainSession();
  const createdAt = NOW.toISOString();
  await createAgentGroup({
    id: 'ag-mail',
    name: 'external-email',
    folder: 'ag-mail',
    agent_provider: null,
    created_at: createdAt,
  });
  await createMessagingGroup({
    id: 'mg-inbox',
    channel_type: 'email',
    platform_id: 'email:inbox',
    name: 'Inbox',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: createdAt,
  });
  thread = await emailThread(['juno@example.com', 'remy@example.com']);
  await writeSessionMessage(thread.agent_group_id, thread.id, {
    id: 'mail-1',
    kind: 'chat',
    timestamp: createdAt,
    content: JSON.stringify({ text: SECRET, sender: 'Juno Hale' }),
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await closeDb();
  await rm(TEST_ROOT, { recursive: true, force: true });
});

async function emailThread(addresses: readonly string[]): Promise<Session> {
  const created = await createThread(`gmail-${randomUUID()}`, NOW.toISOString());
  await recordThreadAddresses(created.threadKey, addresses, 'message', NOW.toISOString());
  return (await resolveSession('ag-mail', 'mg-inbox', created.threadKey, 'per-thread')).session;
}

function run(
  args: Readonly<Record<string, unknown>>,
  caller: CallerContext = { caller: 'host' },
): Promise<ResponseFrame> {
  return dispatch({ id: randomUUID(), command: SHARE_COMMAND, args }, caller);
}

async function share(session: Session, from = FROM, to = TO): Promise<ShareReply> {
  const frame = await run({ session: session.id, from, to });
  if (!frame.ok) throw new Error(frame.error.message);
  const reply = parseShareReply(frame.data);
  if (!reply) throw new Error(`Not a reply: ${JSON.stringify(frame.data)}`);
  return reply;
}

function answer(value: 'approve' | 'reject', card: Card = cards.at(-1) as Card) {
  return handleApprovalsResponse({
    questionId: card.questionId,
    value,
    userId: PRINCIPAL_USER,
    channelType: 'gchat',
    platformId: 'gchat:spaces/morgan',
    threadId: null,
  });
}

const later = (ms: number): void => void vi.setSystemTime(new Date(Date.now() + ms));

async function states(): Promise<string[]> {
  return (
    await getDb().all<{ state: string }>('SELECT state FROM gws_ea_conversation_shares ORDER BY asked_at, rowid')
  ).map(({ state }) => state);
}

function inbound(session: Session): string {
  const db = new Database(path.join(sessionDir(session.agent_group_id, session.id), 'inbound.db'), { readonly: true });
  try {
    return db
      .prepare<[], { content: string }>('SELECT content FROM messages_in')
      .all()
      .map(({ content }) => content)
      .join('\n');
  } finally {
    db.close();
  }
}

describe('asking the principal to share a conversation', () => {
  it("says which conversation, when, what the operator would see and for how long, in the principal's terms", async () => {
    expect(await share(thread)).toEqual({
      state: 'asked',
      answer_by: new Date(NOW.getTime() + 2 * DAY_MS).toISOString(),
      new_request: true,
    });

    expect(cards).toHaveLength(1);
    const { question, options } = cards[0];
    expect(question).toContain('the email thread with "juno@example.com", "remy@example.com"');
    expect(question).toContain('from Dec 18, 2026, 12:00 PM to Dec 18, 2026, 2:30 PM New York time');
    expect(question).toContain('its messages');
    expect(question).toContain('the steps I took with what I asked for');
    expect(question).toContain('7 days');
    expect(question).not.toContain(thread.id);
    expect(options.map(({ value }) => value)).toEqual(['approve', 'reject']);
  });

  it('leaves the principal and the assistant out of who a thread is with', async () => {
    const session = await emailThread(['morgan@example.com', 'remy@example.com']);
    await getDb().run(
      "INSERT INTO gws_ea_principal_addresses (email, added_at) VALUES ('morgan@example.com', ?)",
      NOW.toISOString(),
    );
    await share(session);
    expect(cards[0].question).toContain('the email thread with "remy@example.com"');
    expect(cards[0].question).not.toContain('morgan@example.com');
  });

  it('names the principal’s own chat, a group chat and background work without naming an agent', async () => {
    await createMessagingGroup({
      id: 'mg-trip',
      channel_type: 'gchat',
      platform_id: 'gchat:spaces/trip',
      name: 'Lisbon trip',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: NOW.toISOString(),
    });
    await share(await mainSession());
    await share((await resolveSession('ag-mail', 'mg-trip', null, 'shared')).session);
    await share((await resolveSystemSession('ag-mail', 'system:check')).session);

    expect(cards.map(({ question }) => /asks to read (.+?), from /u.exec(question)?.[1])).toEqual([
      'our own conversation',
      'the group chat "Lisbon trip" on Google Chat',
      'a piece of work I did in the background',
    ]);
  });

  it('sends one card while a request for the same window is open, and another for another window', async () => {
    const [first, second] = await Promise.all([share(thread), share(thread)]);
    expect([first, second].map((reply) => reply.state === 'asked' && reply.new_request)).toEqual([true, false]);
    later(HOUR_MS);
    expect(await share(thread)).toMatchObject({ state: 'asked', new_request: false });
    expect(cards).toHaveLength(1);

    await share(thread, FROM, '2026-12-18T18:00:00.000Z');
    expect(cards).toHaveLength(2);
  });

  it('grants 7 days from a yes, once, and asks again only when they are over', async () => {
    await share(thread);
    later(HOUR_MS);
    expect(await answer('approve')).toBe('accepted');
    const ends = new Date(NOW.getTime() + HOUR_MS + 7 * DAY_MS).toISOString();
    expect(await share(thread)).toEqual({ state: 'granted', access_ends_at: ends });

    later(HOUR_MS);
    expect(await answer('approve')).not.toBe('accepted');
    expect(await share(thread)).toEqual({ state: 'granted', access_ends_at: ends });
    expect(cards).toHaveLength(1);

    later(7 * DAY_MS);
    expect(await share(thread)).toMatchObject({ state: 'asked', new_request: true });
  });

  it('reports a no without asking again, and wakes no agent about it', async () => {
    await share(thread);
    expect(await answer('reject')).toBe('accepted');

    expect(await share(thread)).toEqual({ state: 'declined' });
    expect(cards).toHaveLength(1);
    expect(await getPendingApprovalsByAction(SHARE_APPROVAL)).toEqual([]);
    expect(requestWake).not.toHaveBeenCalled();
    expect(inbound(thread)).not.toMatch(/share|operator/iu);
  });

  it('grants nothing on a yes that comes after the request expired, whichever notices first', async () => {
    await share(thread);
    const [card] = cards;
    later(2 * DAY_MS + 1);
    expect(await answer('approve', card)).not.toBe('accepted');
    expect(await states()).toEqual(['expired']);

    await share(thread);
    later(2 * DAY_MS + 1);
    const [raced] = await Promise.all([answer('approve'), expireApproval(cards[1].questionId)]);
    expect(raced).not.toBe('accepted');
    expect(await states()).toEqual(['expired', 'expired']);
  });

  it('accepts an answer only from the principal it asked, in a conversation still theirs', async () => {
    await share(thread);
    const { questionId } = cards[0];
    const click = { questionId, value: 'approve', channelType: 'gchat', threadId: null };
    expect(
      await handleApprovalsResponse({ ...click, userId: 'gchat:users/other', platformId: 'gchat:spaces/morgan' }),
    ).toBe('refused');
    await createMessagingGroup({
      id: 'mg-new',
      channel_type: 'gchat',
      platform_id: 'gchat:spaces/new',
      name: null,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: NOW.toISOString(),
    });
    await upsertUserDm({
      user_id: PRINCIPAL_USER,
      channel_type: 'gchat',
      messaging_group_id: 'mg-new',
      resolved_at: NOW.toISOString(),
    });
    expect(await answer('approve')).toBe('refused');
    expect(await states()).toEqual(['asked']);
  });

  it('leaves nothing behind when the card cannot be posted, and asks again after a stop lost one', async () => {
    const working = deliver;
    deliver = async () => {
      throw new Error('the channel is down');
    };
    expect(await share(thread)).toEqual({ state: 'unavailable', reason: 'not_delivered' });
    expect(await states()).toEqual([]);

    deliver = working;
    await share(thread);
    const [lost] = cards;
    await getDb().run('UPDATE pending_approvals SET platform_message_id = NULL');
    expect(await share(thread)).toMatchObject({ state: 'asked', new_request: true });
    expect(await getPendingApproval(lost.questionId)).toBeUndefined();
    expect(await states()).toEqual(['expired', 'asked']);
  });

  it('says when there is no such session and no principal to ask', async () => {
    const unknown = { ...thread, id: 'sess-1766000000000-zzzzzz' };
    expect(await share(unknown)).toEqual({ state: 'unavailable', reason: 'no_session' });
    await getDb().run('DELETE FROM gws_ea_principal_users');
    expect(await share(thread)).toEqual({ state: 'unavailable', reason: 'no_principal' });
    expect(cards).toEqual([]);
  });

  it.each([
    ['longer than 48 hours', '2026-12-16T19:29:59.999Z', TO],
    ['that runs backwards', TO, FROM],
    ['that is not over', FROM, '2026-12-18T20:00:00.001Z'],
    ['in local words', 'yesterday', TO],
  ])('refuses a window %s', async (_, from, to) => {
    expect(await run({ session: thread.id, from, to })).toMatchObject({ ok: false });
    expect(await states()).toEqual([]);
  });

  it('is refused to an agent, whatever its scope', async () => {
    const main = await mainSession();
    const frame = await run(
      { session: thread.id, from: FROM, to: TO },
      {
        caller: 'agent',
        sessionId: main.id,
        agentGroupId: main.agent_group_id,
        messagingGroupId: main.messaging_group_id ?? '',
      },
    );
    expect(frame.ok).toBe(false);
    expect(cards).toEqual([]);
  });

  it('puts nothing of the conversation, or who it is with, in the log', async () => {
    await share(thread);
    await answer('approve');
    const logged = JSON.stringify(Object.values(log).flatMap((write) => vi.mocked(write).mock.calls));
    expect(logged).not.toMatch(/surgeon|juno|remy/iu);
    const stored = JSON.stringify(await getDb().all('SELECT * FROM gws_ea_conversation_shares'));
    expect(stored).not.toMatch(/surgeon|juno|remy/iu);
  });
});
