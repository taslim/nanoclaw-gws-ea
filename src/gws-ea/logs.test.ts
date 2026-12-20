import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordEnd } from '../diagnostics/reader.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../mailbox/sqlite/schema.js';
import { formatLocalStamp } from '../timezone.js';
import { runCli } from './cli.js';
import { deriveGcpClaims } from './gcp-identity.js';
import { reserveInstance } from './journal.js';
import { entryLine, followRecord } from './log-entries.js';
import { parseSince } from './logs.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from './paths.js';
import type { InstanceLayout } from './release-layout.js';
import { hostLogFiles } from './service-control.js';
import { LISTED_TEXT, writeRecords, writeReleaseCatalog } from './testing/diagnostics-fixture.js';
import { expectResultContract } from './testing/result-contract.js';

const ID = randomUUID();
const RELEASE = '1a2b3c4d';
const THREAD = 'sess-1766000000000-ab12cd';
const OTHER = 'sess-1766000000001-ef34gh';
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

let root: string;
let paths: ControlPlanePaths;
let layout: InstanceLayout;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'gws-ea-logs-')));
  paths = resolveControlPlanePaths({ configRoot: path.join(root, 'config'), stateRoot: path.join(root, 'state') });
  layout = paths.instanceLayout(ID);
  await reserveInstance(paths, {
    instance_id: ID,
    release_track: 'dogfood',
    source_remote: 'https://example.test/repo.git',
    deployed_commit: RELEASE.padEnd(40, 'a'),
    allocated_ports: { onecli_app: 3201, onecli_gateway: 3202 },
    exclusive_resource_claims: {
      ...deriveGcpClaims(ID),
      gcp_account: 'operator@example.test',
      workspace_email: 'juno@example.test',
      onecli_project: `gws-ea-${ID.replaceAll('-', '')}`,
    },
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function logs(...args: readonly string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['logs', '--id', ID, ...args], {
    paths,
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    execve: ((_file: string, argv: readonly string[]) => {
      throw new Error(`streamed ${argv.join(' ')}`);
    }) as NonNullable<NodeJS.Process['execve']>,
  });
  return { code, out, err };
}

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

function problem(time: string, fields: Readonly<Record<string, unknown>> = {}) {
  return { kind: 'log', time, release: RELEASE, level: 'error', text: LISTED_TEXT, ...fields };
}

function answer(time: string, action: string, fields: Readonly<Record<string, unknown>> = {}) {
  return {
    kind: 'answer',
    time,
    release: RELEASE,
    role: 'external-email',
    action,
    ok: true,
    session: THREAD,
    ...fields,
  };
}

async function writeHostLog(): Promise<string> {
  const { output } = hostLogFiles(layout.root);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, 'Juno Hale asked about the Monday dinner\n');
  return output;
}

describe('gws-ea logs', () => {
  it('shows the last day in order and in local time, from the files alone', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    const early = ago(20 * 60);
    const late = ago(5);
    await writeRecords(layout, [
      problem(ago(3 * 24 * 60)),
      problem(early, { errorClass: 'GoogleTokenError', code: 'invalid_grant', at: 'src/modules/inbox/poll.ts:41' }),
      answer(late, 'tell_main', { ok: false, code: 'claimed_email_not_sent', durationMs: 1_240 }),
    ]);

    const { code, out } = await logs();

    const local = (time: string): string => `${formatLocalStamp(new Date(time), TIMEZONE)}:${time.slice(17, 19)}`;
    expect(code).toBe(0);
    expect(out).toEqual([
      `${local(early)}  ${RELEASE}  error    ${LISTED_TEXT}  GoogleTokenError invalid_grant  src/modules/inbox/poll.ts:41`,
      `${local(late)}  ${RELEASE}  answer   external-email  tell_main  refused claimed_email_not_sent  1.2s  ${THREAD}`,
    ]);
  });

  it('gives a time in the timezone it is asked for', () => {
    expect(
      entryLine(
        { kind: 'outcome', time: '2026-12-19T02:05:09.000Z', area: 'inbox', code: 'not_actionable' },
        'America/New_York',
      ),
    ).toBe('2026-12-18 21:05:09            outcome  inbox  not_actionable');
  });

  it('keeps UTC and the published contract in JSON, and reaches back as far as it is asked', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    const old = ago(3 * 24 * 60);
    await writeRecords(layout, [
      problem(old, { errorClass: 'GoogleTokenError' }),
      answer(ago(1), 'email_send', { durationMs: 900 }),
    ]);

    const { out } = await logs('--since', '7d', '--json');

    const result = JSON.parse(out.join('\n')) as { data: { entries: unknown[] } };
    expectResultContract('logs', result);
    expect(result.data.entries).toEqual([
      { time: old, kind: 'log', release: RELEASE, level: 'error', text: LISTED_TEXT, error_class: 'GoogleTokenError' },
      expect.objectContaining({ kind: 'answer', action: 'email_send', duration_ms: 900 }),
    ]);
  });

  it('follows one session from a handoff to its refusal, its tool calls in order, and nothing of another', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [
      answer(ago(10), 'email_handoff', { role: 'main', session: OTHER }),
      answer(ago(7), 'tell_main', { ok: false, code: 'claimed_email_not_sent' }),
      {
        kind: 'outcome',
        time: ago(1),
        release: RELEASE,
        area: 'email-handoff',
        code: 'handoff_unsettled',
        session: THREAD,
      },
    ]);
    const workspace = path.join(layout.state, 'data', 'v2-sessions', 'ag-external', THREAD);
    await mkdir(workspace, { recursive: true });
    await writeFile(
      path.join(workspace, '.tool-log.jsonl'),
      [
        { time: ago(9), tool: 'Read', outcome: 'ok', durationMs: 4 },
        { time: ago(8), tool: 'tell_main', outcome: 'failed', durationMs: 1_000 },
        { note: 'Juno Hale asked about dinner' },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );

    const { out, err } = await logs('--session', THREAD);
    expect(out.map((line) => line.slice(31))).toEqual([
      `call     Read  ok  0.0s  ${THREAD}`,
      `call     tell_main  failed  1.0s  ${THREAD}`,
      `answer   external-email  tell_main  refused claimed_email_not_sent  ${THREAD}`,
      `outcome  email-handoff  handoff_unsettled  ${THREAD}`,
    ]);
    expect([...out, ...err].join('\n')).not.toMatch(/Juno|dinner/u);
    expect(err.join('\n')).toContain("1 lines of the session's tool log are not tool calls");

    const { out: problems } = await logs('--session', THREAD, '--errors');
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).not.toContain('Read');
  });

  it('counts an answer that only says it failed in its status as a problem', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [
      answer(ago(2), 'email_send', { status: 'unconfirmed' }),
      answer(ago(1), 'tell_main', { status: 'sent' }),
    ]);
    const { out } = await logs('--errors');
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('email_send');
  });

  it('says when a session has no tool log', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [answer(ago(1), 'email_send')]);
    const shown = await logs('--session', THREAD);
    expect(shown.out).toHaveLength(1);
    expect(shown.err.join('\n')).toContain('This session has no tool log');
    const result = JSON.parse((await logs('--session', THREAD, '--json')).out.join('\n')) as {
      data: { tool_log: boolean };
    };
    expectResultContract('logs', result);
    expect(result.data.tool_log).toBe(false);
    expect((await logs()).err.join('\n')).not.toContain('tool log');
  });

  it('says when the assistant has no such session', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [answer(ago(1), 'email_send')]);
    const { code, err } = await logs('--session', OTHER);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain(`no session ${OTHER}`);
  });

  it('knows a session by an old record though nothing happened since the start given', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [answer(ago(3 * 24 * 60), 'email_send')]);
    const { code, out, err } = await logs('--session', THREAD, '--since', '1h');
    expect(code).toBe(0);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('Nothing recorded');
  });

  it('shows nothing a line holds beyond the listed values', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await writeRecords(layout, [
      problem(ago(3), {
        text: 'Dinner with Juno Hale on Monday',
        subject: 'Monday dinner',
        code: 'dinner',
        at: '/private/juno.txt:1',
      }),
      answer(ago(2), 'email_send', { role: 'Juno', to: 'juno@example.com', status: 'juno@example.com' }),
    ]);
    const directory = path.join(layout.logs, 'diagnostics');
    await appendFile(path.join(directory, `${ago(1).slice(0, 10)}.jsonl`), 'Juno Hale asked about dinner\n');

    const shown = (await Promise.all([logs(), logs('--json')])).flatMap(({ out, err }) => [...out, ...err]).join('\n');
    expect(shown).toContain('unlisted');
    expect(shown).not.toMatch(/juno|dinner/iu);
  });

  it('says to update an assistant whose release keeps no record, and that nothing happened in one that does', async () => {
    await mkdir(layout.release(RELEASE), { recursive: true });
    const before = await logs();
    expect(before.code).toBe(1);
    expect(before.err.join('\n')).toContain('keeps a content-free log');

    await writeReleaseCatalog(layout, RELEASE);
    const after = await logs();
    expect(after).toMatchObject({ code: 0, out: [] });
    expect(after.err.join('\n')).toContain('Nothing recorded since');
  });

  it.each([
    [['--since', 'yesterday'], '--since takes'],
    [['--since', '2026-13-40T99:99'], '--since takes'],
    [['--session', '../../etc'], '--session takes'],
    [['--follow', '--json'], '--follow'],
    [['--follow', '--session', THREAD], '--follow'],
    [['--raw', '--since', '2d'], '--raw'],
  ])('refuses %j', async (args, reason) => {
    await writeReleaseCatalog(layout, RELEASE);
    const { err, out } = await logs(...args);
    expect([...err, ...out].join('\n')).toContain(reason);
  });

  it('keeps showing what the host adds, and waits for the rest of a line it is still writing', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    const at = ago(0);
    await writeRecords(layout, [problem(ago(0))]);
    const directory = path.join(layout.logs, 'diagnostics');
    const added = JSON.stringify(answer(at, 'email_send', { ok: false, code: 'not_actionable' }));
    const file = path.join(directory, `${at.slice(0, 10)}.jsonl`);
    const steps = [
      () => appendFile(file, `${JSON.stringify(answer(at, 'free_time'))}\n${added.slice(0, 40)}`),
      () => appendFile(file, `${added.slice(40)}\n`),
      async () => undefined,
    ];
    const printed: string[] = [];

    await followRecord(
      layout,
      recordEnd(directory, new Date()),
      { since: new Date(0), problemsOnly: true },
      (record) => printed.push(record.kind === 'answer' ? record.action : record.kind),
      async () => {
        const step = steps.shift();
        await step?.();
        return step !== undefined;
      },
    );

    expect(printed).toEqual(['email_send']);
  });
});

describe('gws-ea logs --raw', () => {
  it("streams the host's own log, for any assistant", async () => {
    const file = await writeHostLog();
    await expect(logs('--raw')).rejects.toThrow(`streamed cat ${file}`);
    await expect(logs('--raw', '--follow')).rejects.toThrow(`streamed tail -f ${file}`);
  });
});

describe('one conversation in words', () => {
  const SINCE = '2026-12-18T17:00:00.000Z';
  const LATER = '2026-12-18T18:00:00.000Z';

  interface Row {
    readonly id?: string;
    readonly at?: string;
    readonly kind?: string;
    readonly channel?: string;
    readonly content: Readonly<Record<string, unknown>>;
  }

  async function conversation(
    session: string,
    { received = [], sent = [], calls = [] }: { received?: Row[]; sent?: Row[]; calls?: object[] },
  ): Promise<void> {
    // One agent's threads are siblings here, as an agent that writes to outsiders keeps them.
    const directory = path.join(layout.state, 'data', 'v2-sessions', 'ag-external', session);
    await mkdir(directory, { recursive: true });
    for (const [file, schema, table, rows] of [
      ['inbound.db', INBOUND_SCHEMA, 'messages_in', received],
      ['outbound.db', OUTBOUND_SCHEMA, 'messages_out', sent],
    ] as const) {
      const db = new Database(path.join(directory, file));
      db.exec(schema);
      const insert = db.prepare(
        `INSERT INTO ${table} (id, seq, timestamp, kind, channel_type, content) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      rows.forEach(({ id = randomUUID(), at = LATER, kind = 'chat', channel = null, content }, index) =>
        insert.run(id, index + 1, at, kind, channel, JSON.stringify(content)),
      );
      db.close();
    }
    await writeFile(path.join(directory, '.tool-log.jsonl'), calls.map((call) => `${JSON.stringify(call)}\n`).join(''));
  }

  const read = (...args: readonly string[]) => logs('--raw', '--session', THREAD, '--since', SINCE, ...args);

  it('shows only that session from the start given: messages, requests with inputs, and tools', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await conversation(THREAD, {
      received: [
        { at: '2026-12-18T16:59:59.000Z', content: { text: 'one second early', sender: 'Remy Vance' } },
        { at: SINCE, content: { text: 'Is Monday still on?\nAnd where?', sender: 'Remy Vance' } },
      ],
      sent: [
        {
          at: '2026-12-18T17:10:00.000Z',
          kind: 'system',
          content: { action: 'email_send', to: ['remy@example.com'], body: 'Yes, at noon' },
        },
      ],
      calls: [
        { time: '2026-12-18T16:59:59.000Z', tool: 'Read', outcome: 'ok', durationMs: 10 },
        { time: '2026-12-18T17:05:00.000Z', tool: 'Read', outcome: 'ok', durationMs: 10 },
      ],
    });
    await conversation(OTHER, { received: [{ content: { text: 'another thread', sender: 'Juno Hale' } }] });

    const { code, out, err } = await read();

    expect(err.join('\n')).toContain(THREAD);
    expect(code).toBe(0);
    expect(out.map((line) => (line.startsWith(' ') ? line.trim() : line.slice(21).trim()))).toEqual([
      'received  chat',
      'Remy Vance:',
      'Is Monday still on?',
      'And where?',
      'call     Read  ok  0.0s',
      'asked     email_send',
      '{"action":"email_send","to":["remy@example.com"],"body":"Yes, at noon"}',
    ]);
  });

  it('leaves out what the host answered a tool and what it copied in from before or from elsewhere', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    const old = { text: 'the surgeon confirmed in November', sender: 'system' };
    await conversation(THREAD, {
      received: [
        { kind: 'system', content: { type: 'action_response', frame: { ok: true, data: old.text } } },
        { channel: 'session-echo', content: old },
        { channel: 'chat-seed', content: old },
        { id: 'chat-context-3-ab12', content: old },
      ],
    });
    const { code, out, err } = await read();
    expect(code).toBe(0);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('Nothing was said or done since');
  });

  it("shows another person's text as text, whatever it tries on the terminal", async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await conversation(THREAD, {
      received: [{ content: { text: 'hi\u001b[2J\u202e\u009b', sender: 'R\u0007' } }],
      sent: [{ kind: 'chat\u001b[2J', content: { text: 'hello' } }],
    });
    const { out } = await read();
    expect(out.slice(1, 3)).toEqual(['    R\\u0007:', '    hi\\u001b[2J\\u202e\\u009b']);
    expect(out.slice(3).join('\n')).toContain('chat\\u001b[2J');
  });

  it('shows the tools used when no release on disk lists them', async () => {
    await conversation(THREAD, { calls: [{ time: LATER, tool: 'Read', outcome: 'ok', durationMs: 10 }] });
    const { out } = await read();
    expect(out).toEqual([expect.stringContaining('Read  ok')]);
  });

  it('shows the last day when no start is given', async () => {
    await conversation(THREAD, {
      received: [
        { at: ago(3 * 24 * 60), content: { text: 'three days ago' } },
        { at: ago(5), content: { text: 'just now' } },
      ],
    });
    const { out } = await logs('--raw', '--session', THREAD);
    expect(out.slice(1)).toEqual(['    just now']);
  });

  it('says when the assistant has no such session', async () => {
    const { code, err } = await read();
    expect(code).toBe(1);
    expect(err.join('\n')).toContain(`no session ${THREAD}`);
  });

  it.each(['--errors', '--follow', '--json'])('does not take %s', async (option) => {
    const { code, out } = await read(option);
    expect(code).not.toBe(0);
    expect(out.join('\n')).not.toContain('"entries"');
  });
});

describe('--since', () => {
  const now = new Date('2026-12-19T15:00:00.000Z');

  it.each([
    ['90m', '2026-12-19T13:30:00.000Z'],
    ['2d', '2026-12-17T15:00:00.000Z'],
    ['2026-12-18', '2026-12-18T05:00:00.000Z'],
    ['2026-12-18T09:30', '2026-12-18T14:30:00.000Z'],
    ['2026-12-18T09:30:00Z', '2026-12-18T09:30:00.000Z'],
  ])('reads %s', (value, expected) => {
    expect(parseSince(value, now, 'America/New_York').toISOString()).toBe(expected);
  });
});
