/**
 * Claude Code's own "say something" reminder stays out of an agent's turns.
 *
 * The switches are undocumented and the obvious off values do nothing, so the
 * provider is run through the pinned SDK and its bundled Claude Code against
 * an in-process stand-in for the Anthropic API that keeps asking for quiet
 * tool calls. The requests Claude Code sends decide the outcome. No request
 * leaves the machine.
 */
import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';

const pinnedSdk = await import('@anthropic-ai/claude-agent-sdk');
const pinnedQuery = pinnedSdk.query;

type QueryArgs = Parameters<typeof pinnedQuery>[0];

/** Variables taken back out of the provider's env before Claude Code starts. */
let withheldEnv: readonly string[] = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...pinnedSdk,
  query: ({ prompt, options }: QueryArgs) => {
    // The image's binary is absent here; the SDK then runs its own copy of the same version.
    const { pathToClaudeCodeExecutable: _binary, ...rest } = options ?? {};
    const env = Object.fromEntries(Object.entries(rest.env ?? {}).filter(([name]) => !withheldEnv.includes(name)));
    return pinnedQuery({ prompt, options: { ...rest, env } });
  },
}));

const actualConfig = await import('../config.js');
mock.module('../config.js', () => ({
  ...actualConfig,
  runnerCapabilities: () => new Set(['files-read', 'files-write', 'shell', 'web', 'subagents', 'mcp-servers']),
}));

await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

/** Claude Code speaks up after five quiet rounds by default. */
const QUIET_ROUNDS = 12;
const REMINDER = "The user hasn't heard from you in a while";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-silent-turn-'));
  withheldEnv = [];
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type ReplyBlock = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: object };

function streamed(block: ReplyBlock): Response {
  const [start, delta, stopReason] =
    block.type === 'text'
      ? [{ type: 'text', text: '' }, { type: 'text_delta', text: block.text }, 'end_turn']
      : [{ ...block, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }, 'tool_use'];
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg_${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: start },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** Run one turn of quiet tool calls; returns the turn's model requests in order. */
async function quietTurn(): Promise<string[]> {
  const requests: string[] = [];
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith('/v1/messages')) return Response.json({});
      const body = await request.text();
      // Claude Code's side requests (such as a session title) offer no tools.
      if (!(JSON.parse(body) as { tools?: unknown[] }).tools?.length) return streamed({ type: 'text', text: 'ok' });
      requests.push(body);
      const round = requests.length;
      return round <= QUIET_ROUNDS
        ? streamed({ type: 'tool_use', id: `toolu_${round}`, name: 'Bash', input: { command: `echo ${round}` } })
        : streamed({ type: 'text', text: 'finished' });
    },
  });
  try {
    const provider = createProvider('claude', {
      model: 'claude-sonnet-5-5',
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        IS_SANDBOX: '1',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
        ANTHROPIC_API_KEY: 'silent-turn-stub',
        DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    });
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const query = provider.query({ prompt: 'A calendar event moved.', cwd: tmp });
    for await (const event of query.events) if (event.type === 'result') query.end();
    return requests;
  } finally {
    api.stop(true);
  }
}

it('never tells a quietly working agent to speak', async () => {
  const requests = await quietTurn();

  expect(requests).toHaveLength(QUIET_ROUNDS + 1);
  expect(requests.filter((body) => body.includes(REMINDER))).toEqual([]);
}, 60_000);

// Without this, a reworded or removed reminder would let the test above pass while checking nothing.
it('is told to speak when the provider leaves the reminder on', async () => {
  withheldEnv = ['CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS', 'CLAUDE_CODE_SILENT_TURN_REMINDER_SECONDS'];

  expect((await quietTurn()).at(-1)).toContain(REMINDER);
}, 60_000);
