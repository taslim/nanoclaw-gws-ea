/** The operator's alerts space, as the assistant's host meets it: through the channel, its router and its stores. */
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => ({ ROOT: `/tmp/gws-ea-operator-space-${process.pid}` }));
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: ROOT,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));
vi.mock('../../log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import '../permissions/index.js';
import '../gws-ea-profile/index.js';
import '../gws-ea-people/index.js';
import {
  gwsEaMatterChatsMigration,
  gwsEaMatterJobsMigration,
  gwsEaMattersMigration,
} from '../gws-ea-matters/migration.js';
import '../gws-ea-privacy/index.js';
import '../gws-ea-chat-agents/index.js';
import { GOOGLE_GRANT_FILE_ENV } from '../gws-ea-google/grant.js';
import './index.js';
import { lookup } from '../../cli/registry.js';
import { OPERATOR_SPACE_DESCRIPTION } from '../../gws-ea/alerts/marker.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { closeDb, getDb, initTestDb } from '../../db/connection.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { registerMigration, runMigrations } from '../../db/migrations/index.js';
import { getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { requestWake } from '../../request-wake.js';
import { routeInbound } from '../../router.js';
import { AssistantChatAdapter, createAssistantChatChannel, hostChatAuth } from '../gws-ea-chat/adapter.js';
import { createChatHydrator } from '../gws-ea-chat/hydrate.js';
import {
  CHAT_MEMBERSHIP_CREATED,
  CHAT_MEMBERSHIP_UPDATED,
  CHAT_MESSAGE_CREATED,
  CHAT_REACTION_CREATED,
} from '../gws-ea-chat/subscription.js';

for (const migration of [gwsEaMattersMigration, gwsEaMatterJobsMigration, gwsEaMatterChatsMigration])
  registerMigration(migration);

const SPACE = 'spaces/alerts';
const OPERATOR = 'users/300';
const MESSAGE = `${SPACE}/messages/first.1`;

let description: string | undefined;
let spaceFailure: number | undefined;
let requests: string[];
let chatAdapter: AssistantChatAdapter;

const chatFetch: typeof globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const path = url.pathname.replace('/v1/', '');
  requests.push(`${init?.method ?? 'GET'} ${path}`);
  if (path === SPACE)
    return spaceFailure === undefined
      ? Response.json({
          name: SPACE,
          spaceType: 'SPACE',
          displayName: 'Assistant alerts',
          ...(description === undefined ? {} : { spaceDetails: { description } }),
        })
      : Response.json({ error: { code: spaceFailure, message: 'Not now' } }, { status: spaceFailure });
  if (path === `${SPACE}/members`)
    return Response.json({
      memberships: ['users/100', OPERATOR].map((name) => ({ state: 'JOINED', member: { name, type: 'HUMAN' } })),
    });
  if (path === MESSAGE)
    return Response.json({
      name: MESSAGE,
      createTime: new Date().toISOString(),
      sender: { name: OPERATOR, type: 'HUMAN' },
      thread: { name: `${SPACE}/threads/first` },
      text: '@Avery are you there?',
      annotations: [
        {
          type: 'USER_MENTION',
          startIndex: 0,
          length: 6,
          userMention: { user: { name: 'users/100', type: 'HUMAN' }, type: 'MENTION' },
        },
      ],
    });
  if (path === `${MESSAGE}/reactions`)
    return Response.json({
      reactions: [
        {
          name: `${MESSAGE}/reactions/one`,
          user: { name: OPERATOR, type: 'HUMAN' },
          emoji: { unicode: '👍' },
        },
      ],
    });
  if (url.hostname === 'people.googleapis.com') return Response.json({ names: [{ displayName: 'Remy Vance' }] });
  throw new Error(`Unexpected Chat request: ${url}`);
};
registerChannelAdapter('gchat', { factory: () => createAssistantChatChannel(chatAdapter) });

const EVENTS = {
  message: { type: CHAT_MESSAGE_CREATED, data: { message: { name: MESSAGE } } },
  reaction: { type: CHAT_REACTION_CREATED, data: { reaction: { name: `${MESSAGE}/reactions/one` } } },
  join: { type: CHAT_MEMBERSHIP_CREATED, data: { membership: { name: `${SPACE}/members/100` } } },
  roster: { type: CHAT_MEMBERSHIP_UPDATED, data: { membership: { name: `${SPACE}/members/300` } } },
} as const;

async function receive(kind: keyof typeof EVENTS): Promise<void> {
  await chatAdapter.handleChatEvent({
    messageId: `event-${kind}`,
    source: 'subscription',
    subject: '',
    time: new Date().toISOString(),
    ...EVENTS[kind],
  });
}

async function storedChats(): Promise<{ readonly conversations: number; readonly chats: number }> {
  const count = async (table: string): Promise<number> =>
    (await getDb().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n ?? 0;
  return { conversations: await count('messaging_groups'), chats: await count('gws_ea_chats') };
}

const readContent = (): string[] =>
  requests.filter((request) => request.includes('/messages/') || request.endsWith('/members'));
const written = (): string[] => requests.filter((request) => !request.startsWith('GET '));

function startAdapter(): AssistantChatAdapter {
  return new AssistantChatAdapter({
    botUserId: 'users/100',
    userName: 'Avery',
    auth: hostChatAuth(async () => 'chat', chatFetch),
    chatToken: async () => 'chat',
    fetch: chatFetch,
    hydrator: createChatHydrator({
      chatToken: async () => 'chat',
      directoryToken: async () => 'directory',
      fetch: chatFetch,
    }),
    startDelivery: () => ({ stop: async () => {} }),
  });
}

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(`${ROOT}/secrets`, { recursive: true, mode: 0o700 });
  vi.stubEnv(GOOGLE_GRANT_FILE_ENV, `${ROOT}/secrets/google.json`);
  await runMigrations(await initTestDb());
  for (const id of ['main', 'external'])
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  await getDb().run(
    "UPDATE gws_ea_profile SET assistant_first_name='Avery',principal_first_name='Morgan',main_agent_group_id='main',external_chat_agent_group_id='external' WHERE singleton=1",
  );
  // The operator is this assistant's principal, whose presence would otherwise connect the chat at once.
  const now = new Date().toISOString();
  await getDb().run(
    "INSERT INTO users (id,kind,display_name,created_at) VALUES (?,'gchat','Remy Vance',?)",
    `gchat:${OPERATOR}`,
    now,
  );
  await getDb().run('INSERT INTO gws_ea_principal_users (user_id,verified_at) VALUES (?,?)', `gchat:${OPERATOR}`, now);
  description = OPERATOR_SPACE_DESCRIPTION;
  spaceFailure = undefined;
  requests = [];
  vi.mocked(requestWake).mockClear();
  chatAdapter = startAdapter();
  await initChannelAdapters((channel) => ({
    onInbound: (platformId, threadId, message) =>
      routeInbound({
        channelType: channel.channelType,
        platformId,
        threadId,
        message: { ...message, content: JSON.stringify(message.content) },
      }),
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
});
afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it.each(['join', 'message', 'reaction'] as const)(
  'keeps the alerts space out of the assistant when a %s is the first it hears of it',
  async (first) => {
    await receive(first);
    expect(await storedChats()).toEqual({ conversations: 0, chats: 0 });
    expect(readContent()).toEqual([]);
    expect(written()).toEqual([]);
    expect(requestWake).not.toHaveBeenCalled();
  },
);

it('acknowledges every later mention, reaction and roster change there without reading anything', async () => {
  await receive('join');
  requests = [];
  await receive('message');
  await receive('reaction');
  await receive('roster');
  await receive('join');
  expect(requests).toEqual([]);
  expect(await storedChats()).toEqual({ conversations: 0, chats: 0 });
  expect(requestWake).not.toHaveBeenCalled();
});

it('still ignores the space after its description is edited and the host restarts', async () => {
  await receive('join');
  description = 'Weekend plans';
  chatAdapter = startAdapter();
  requests = [];
  await receive('message');
  await receive('join');
  expect(requests).toEqual([]);
  expect(await storedChats()).toEqual({ conversations: 0, chats: 0 });
});

it.each(['join', 'message', 'reaction'] as const)(
  'redelivers a %s when the space cannot be read just then, and ignores it once it can',
  async (kind) => {
    spaceFailure = 400;
    await expect(receive(kind)).rejects.toThrow('Not now');
    expect(readContent()).toEqual([]);
    expect(await storedChats()).toEqual({ conversations: 0, chats: 0 });
    spaceFailure = undefined;
    await receive(kind);
    expect(readContent()).toEqual([]);
    expect(await storedChats()).toEqual({ conversations: 0, chats: 0 });
  },
);

it('takes an ordinary space as a chat, and keeps it one when its description becomes the marker', async () => {
  description = 'Weekend plans';
  await receive('join');
  expect(await storedChats()).toEqual({ conversations: 1, chats: 1 });
  const chat = await getMessagingGroupByPlatform('gchat', `gchat:${SPACE}`);
  description = OPERATOR_SPACE_DESCRIPTION;
  await receive('message');
  expect(readContent()).toContain(`GET ${MESSAGE}`);
  expect(await getMessagingGroupByPlatform('gchat', `gchat:${SPACE}`)).toEqual(chat);
});

it("leaves the space out of main's chat list", async () => {
  await receive('join');
  await receive('message');
  const list = lookup('chats-list');
  if (!list) throw new Error('No chat list command');
  const listed = await list.handler(list.parseArgs({}), {
    caller: 'agent',
    sessionId: 'session',
    agentGroupId: 'main',
    messagingGroupId: 'none',
  });
  expect(JSON.stringify(listed)).not.toContain('alerts');
});
