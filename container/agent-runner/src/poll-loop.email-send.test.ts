import { afterEach, beforeEach, expect, it, mock } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

const actualConfig = await import('./config.js');
mock.module('./config.js', () => ({
  ...actualConfig,
  runnerCapabilities: () => new Set(['files-read', 'gws-ea-email-external']),
}));
const { processQuery } = await import('./poll-loop.js');

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

it('asks an agent that sends with email_send for that tool, never for a message block the host refuses', async () => {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('inbox', 'Inbox', 'channel', 'email', 'email:inbox', NULL)`,
    )
    .run();
  const pushes: string[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 's1' };
    yield { type: 'result', text: 'Hi Remy, does Tuesday at 12:30 suit you?' };
    yield { type: 'result', text: '<internal>done</internal>' };
  }
  const query: AgentQuery = {
    push: (message: string) => {
      pushes.push(message);
    },
    end: () => {},
    events: events(),
    abort: () => {},
  };
  const routing = {
    platformId: 'email:inbox',
    channelType: 'email',
    threadId: 'mail-1',
    inReplyTo: 'm1',
    taskRun: false,
  };

  await processQuery(query, routing, ['m1'], 'claude', undefined, 'prompt', undefined, true);

  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain('<undelivered_text>Hi Remy, does Tuesday at 12:30 suit you?</undelivered_text>');
  expect(pushes[0]).toContain('send it with email_send');
  expect(pushes[0]).toContain('<internal>done</internal>');
  expect(pushes[0]).not.toContain('<message');
});

it('asks for email_send when the API withheld the email it wrote as text', async () => {
  const pushes: string[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 's1' };
    yield { type: 'withheld-text', summary: 'Drafted a reply offering Remy Tuesday at 12:30.' };
    yield { type: 'result', text: '<internal>Offered Remy Tuesday.</internal>' };
    yield { type: 'result', text: '<internal>done</internal>' };
  }
  await processQuery(
    { push: (message: string) => void pushes.push(message), end: () => {}, events: events(), abort: () => {} },
    { platformId: 'email:inbox', channelType: 'email', threadId: 'mail-1', inReplyTo: 'm1', taskRun: false },
    ['m1'],
    'claude',
    undefined,
    'prompt',
    undefined,
    true,
  );
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain('<undelivered_text>Drafted a reply offering Remy Tuesday at 12:30.</undelivered_text>');
  expect(pushes[0]).toContain('send it with email_send');
  expect(pushes[0]).not.toContain('<message');
});

it('leaves an agent that sends with email_send alone when its turn ends in silence', async () => {
  const pushes: string[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 's1' };
    yield { type: 'result', text: '' };
  }
  const routing = {
    platformId: 'email:inbox',
    channelType: 'email',
    threadId: 'mail-1',
    inReplyTo: 'm1',
    taskRun: false,
  };

  await processQuery(
    { push: (message: string) => void pushes.push(message), end: () => {}, events: events(), abort: () => {} },
    routing,
    ['m1'],
    'claude',
    undefined,
    'prompt',
    undefined,
    true,
  );

  expect(pushes).toEqual([]);
});
