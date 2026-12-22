import { afterEach, beforeEach, expect, it, mock, setSystemTime } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeSessionDb, initTestSessionDb } from './mailbox/sqlite/connection.js';

type Hook = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
type HookEvent = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'PostToolBatch';
let hooks: Partial<Record<HookEvent, Array<{ hooks: Hook[] }>>> | undefined;

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { options?: { hooks?: typeof hooks } }) => {
    hooks = args.options?.hooks;
    return (async function* () {
      yield { type: 'result', subtype: 'success', result: '' };
    })();
  },
}));
const actualConfig = await import('./config.js');
mock.module('./config.js', () => ({
  ...actualConfig,
  runnerCapabilities: (): ReadonlySet<string> => new Set(['shell', 'files-read', 'mcp-servers']),
}));
await import('./providers/index.js');
await import('./provider-contracts/index.js');
const { createProvider } = await import('./providers/factory.js');
const { MEMORY_SESSION_HOOK } = await import('./memory/session-hook.js');

const START = Date.parse('2026-11-02T09:00:00.000Z');
const CAP = 1024 * 1024;
let workspace: string;

beforeEach(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-log-'));
  process.env.NANOCLAW_HEARTBEAT_PATH = path.join(workspace, '.heartbeat');
  setSystemTime(START);
  initTestSessionDb();
  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  for await (const _ of provider.query({ prompt: 'hi', cwd: workspace }).events) {
    // Starting a query hands the SDK its hooks.
  }
});

afterEach(() => {
  closeSessionDb();
  setSystemTime();
  delete process.env.NANOCLAW_HEARTBEAT_PATH;
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function fire(event: HookEvent, fields: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  const registered = hooks?.[event]?.flatMap((matcher) => matcher.hooks) ?? [];
  if (registered.length === 0) throw new Error(`No ${event} hook`);
  return Promise.all(registered.map((hook) => hook({ hook_event_name: event, ...fields })));
}
const start = (id: string, tool: string, input: unknown = {}) =>
  fire('PreToolUse', { tool_use_id: id, tool_name: tool, tool_input: input });
const succeed = (id: string, tool: string) =>
  fire('PostToolUse', { tool_use_id: id, tool_name: tool, tool_input: {}, tool_response: 'Lunch with Juno Hale' });

const logFile = () => path.join(workspace, '.tool-log.jsonl');
const previousFile = () => path.join(workspace, '.tool-log.previous.jsonl');
const entries = (file = logFile()): unknown[] =>
  fs
    .readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);

it('gives overlapping calls their own start and duration', async () => {
  await start('a', 'Bash');
  setSystemTime(START + 100);
  await start('b', 'Read');
  setSystemTime(START + 350);
  await succeed('b', 'Read');
  setSystemTime(START + 2_000);
  await succeed('a', 'Bash');

  expect(entries()).toEqual([
    { time: '2026-11-02T09:00:00.100Z', tool: 'Read', outcome: 'ok', durationMs: 250 },
    { time: '2026-11-02T09:00:00.000Z', tool: 'Bash', outcome: 'ok', durationMs: 2_000 },
  ]);
});

it('marks failed and denied calls without their inputs, errors or ids', async () => {
  await start('toolu_1', 'Bash', { command: 'cat remy-vance.txt' });
  setSystemTime(START + 40);
  await fire('PostToolUseFailure', {
    tool_use_id: 'toolu_1',
    tool_name: 'Bash',
    tool_input: { command: 'cat remy-vance.txt' },
    error: 'cat: remy-vance.txt: No such file',
  });
  // No key this group holds grants the first, and NanoClaw replaces the second.
  const answers = [
    ...(await start('toolu_2', 'WebFetch', { url: 'https://remy-vance.example' })),
    ...(await start('toolu_3', 'AskUserQuestion')),
  ];

  expect(answers).toEqual([
    expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) }),
    expect.objectContaining({ decision: 'block' }),
  ]);
  expect(entries()).toEqual([
    { time: '2026-11-02T09:00:00.000Z', tool: 'Bash', outcome: 'failed', durationMs: 40 },
    { time: '2026-11-02T09:00:00.040Z', tool: 'WebFetch', outcome: 'denied', durationMs: 0 },
    { time: '2026-11-02T09:00:00.040Z', tool: 'AskUserQuestion', outcome: 'denied', durationMs: 0 },
  ]);
});

it('records calls that only their batch reports, and no other call twice', async () => {
  await start('a', 'Bash');
  await succeed('a', 'Bash');
  await start('b', 'WebFetch');
  await fire('PostToolBatch', {
    tool_calls: [
      { tool_use_id: 'a', tool_name: 'Bash', tool_input: {} },
      { tool_use_id: 'b', tool_name: 'WebFetch', tool_input: {} },
      { tool_use_id: 'c', tool_name: 'Read', tool_input: {}, tool_response: 'InputValidationError: Morgan Ellery' },
      { tool_use_id: 'd', tool_name: 'CronCreate', tool_input: {}, tool_response: 'No such tool available' },
    ],
  });

  expect(entries()).toEqual([
    expect.objectContaining({ tool: 'Bash', outcome: 'ok' }),
    expect.objectContaining({ tool: 'WebFetch', outcome: 'denied' }),
    { time: '2026-11-02T09:00:00.000Z', tool: 'Read', outcome: 'failed', durationMs: 0 },
    { time: '2026-11-02T09:00:00.000Z', tool: 'CronCreate', outcome: 'denied', durationMs: 0 },
  ]);
});

it("writes NanoClaw's tools by name and any other server's only as a connected app", async () => {
  for (const tool of ['mcp__nanoclaw__send_message', 'mcp__app_clinic__book_visit', 'mcp__nanoclaw-notes__search']) {
    await start(tool, tool);
    await succeed(tool, tool);
  }

  expect(entries()).toEqual([
    expect.objectContaining({ tool: 'send_message' }),
    expect.objectContaining({ tool: 'connected-app' }),
    expect.objectContaining({ tool: 'connected-app' }),
  ]);
});

it('starts a new file at the cap and keeps one previous file', async () => {
  fs.writeFileSync(previousFile(), 'oldest\n');
  const full = `${'x'.repeat(CAP - 20)}\n`;
  fs.writeFileSync(logFile(), full);

  await start('a', 'Bash');
  await succeed('a', 'Bash');

  expect(fs.readFileSync(previousFile(), 'utf8')).toBe(full);
  expect(entries()).toEqual([expect.objectContaining({ tool: 'Bash' })]);
  expect(
    fs
      .readdirSync(workspace)
      .filter((name) => name.startsWith('.tool-log'))
      .sort(),
  ).toEqual(['.tool-log.jsonl', '.tool-log.previous.jsonl']);
});

it('never writes a negative duration when the clock is set back', async () => {
  await start('a', 'Bash');
  setSystemTime(START - 5_000);
  await succeed('a', 'Bash');

  expect(entries()).toEqual([{ time: '2026-11-02T09:00:00.000Z', tool: 'Bash', outcome: 'ok', durationMs: 0 }]);
});

it('lets the call through when the log cannot be written', async () => {
  fs.mkdirSync(logFile());

  expect(await start('a', 'Bash')).toEqual([{ continue: true }]);
  expect(await succeed('a', 'Bash')).toEqual([{ continue: true }]);
});
