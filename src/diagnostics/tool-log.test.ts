import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EMPTY_CATALOG, type DiagnosticsCatalog } from './catalog.js';
import { readToolLog } from './tool-log.js';

const CAP = 1024 * 1024;
const catalog: DiagnosticsCatalog = { ...EMPTY_CATALOG, tools: new Set(['time_now']) };

let session: string;

const file = (name = '.tool-log.jsonl'): string => path.join(session, name);
const line = (second: number, tool: string, fields: Record<string, unknown> = {}): string =>
  `${JSON.stringify({
    time: `2026-11-02T09:00:${String(second).padStart(2, '0')}.000Z`,
    tool,
    outcome: 'ok',
    durationMs: 5,
    ...fields,
  })}\n`;
const toolsIn = (log: ReturnType<typeof readToolLog>): string[] | undefined => log?.calls.map(({ tool }) => tool);

beforeEach(async () => {
  session = await mkdtemp(path.join(os.tmpdir(), 'tool-log-'));
});

afterEach(async () => {
  await rm(session, { recursive: true, force: true });
});

describe('readToolLog', () => {
  it('lists the calls of both files by when they started', async () => {
    await writeFile(file('.tool-log.previous.jsonl'), line(1, 'Bash'));
    await writeFile(
      file(),
      line(4, 'connected-app', { outcome: 'denied' }) + line(3, 'time_now', { outcome: 'failed', durationMs: 900 }),
    );

    expect(readToolLog(session, catalog)).toEqual({
      calls: [
        { time: '2026-11-02T09:00:01.000Z', tool: 'Bash', outcome: 'ok', durationMs: 5 },
        { time: '2026-11-02T09:00:03.000Z', tool: 'time_now', outcome: 'failed', durationMs: 900 },
        { time: '2026-11-02T09:00:04.000Z', tool: 'connected-app', outcome: 'denied', durationMs: 5 },
      ],
      malformed: 0,
    });
  });

  it('shows nothing an agent put in the file, and keeps reading after it', async () => {
    await writeFile(
      file(),
      [
        line(1, 'Lunch with Juno Hale'),
        'Morgan Ellery is booked\n',
        line(2, 'Bash', { outcome: 'Remy Vance' }),
        line(3, 'Bash', { durationMs: '5 for Remy Vance' }),
        line(4, 'Bash', { time: 'Remy Vance, 2026' }),
        'null\n',
        line(5, 'Bash', { input: 'Remy Vance' }),
      ].join(''),
    );

    expect(readToolLog(session, catalog)).toEqual({
      calls: [
        { time: '2026-11-02T09:00:01.000Z', tool: 'unlisted', outcome: 'ok', durationMs: 5 },
        { time: '2026-11-02T09:00:05.000Z', tool: 'Bash', outcome: 'ok', durationMs: 5 },
      ],
      malformed: 5,
    });
  });

  it('recognizes every built-in tool the runner names', async () => {
    const config = (await import(
      pathToFileURL(path.resolve('container/agent-runner/src/providers/claude-config.ts')).href
    )) as {
      TOOL_ALLOWLIST: readonly string[];
      SDK_DISALLOWED_TOOLS: readonly string[];
      BASE_BUILTIN_TOOLS: readonly string[];
      CAPABILITY_BUILTIN_TOOLS: Readonly<Record<string, readonly string[]>>;
    };
    const names = [
      ...config.TOOL_ALLOWLIST,
      ...config.SDK_DISALLOWED_TOOLS,
      ...config.BASE_BUILTIN_TOOLS,
      ...Object.values(config.CAPABILITY_BUILTIN_TOOLS).flat(),
    ];
    await writeFile(file(), names.map((name) => line(1, name)).join(''));

    expect(toolsIn(readToolLog(session, catalog))).toEqual(names);
  });

  it('says when a session has no log', () => {
    expect(readToolLog(session, catalog)).toBeUndefined();
  });

  it('refuses a link, a pipe or a directory in place of the log', async () => {
    await writeFile(file('elsewhere'), line(1, 'Bash'));
    await symlink(file('elsewhere'), file());
    execFileSync('mkfifo', [file('.tool-log.previous.jsonl')]);
    expect(readToolLog(session, catalog)).toBeUndefined();

    await rm(file());
    await mkdir(file());
    expect(readToolLog(session, catalog)).toBeUndefined();
  });

  it('reads no further than the cap the runner keeps', async () => {
    await writeFile(file(), `${line(1, 'Bash')}${'x'.repeat(CAP)}\n${line(2, 'Read')}`);

    expect(readToolLog(session, catalog)).toEqual({ calls: [expect.objectContaining({ tool: 'Bash' })], malformed: 1 });
  });
});
