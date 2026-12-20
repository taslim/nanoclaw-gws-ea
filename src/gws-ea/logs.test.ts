import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordEnd } from '../diagnostics/reader.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../mailbox/sqlite/schema.js';
import { conversationSharesMigration } from '../modules/gws-ea-diagnostics/migration.js';
import { formatLocalStamp } from '../timezone.js';
import { chooseOperatorAssistant } from './alerts/config.js';
import { runCli } from './cli.js';
import { deriveGcpClaims } from './gcp-identity.js';
import { recordStepCompleted, reserveInstance, withInstanceOperation } from './journal.js';
import { entryLine, followRecord } from './log-entries.js';
import { parseTime } from './logs.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from './paths.js';
import type { InstanceLayout } from './release-layout.js';
import { hostLogFiles } from './service-control.js';
import { finishCreating } from './testing/alerts-fixture.js';
import { LISTED_TEXT, writeRecords, writeReleaseCatalog } from './testing/diagnostics-fixture.js';
import { expectResultContract } from './testing/result-contract.js';
import { GwsEaError } from './types.js';
import { centralDatabaseFile } from './verify.js';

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

/** An assistant with a bound principal, as its central database holds one. */
async function bindPrincipal(): Promise<void> {
  const file = centralDatabaseFile(layout.state);
  await mkdir(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec('CREATE TABLE gws_ea_principal_users (user_id TEXT PRIMARY KEY, verified_at TEXT NOT NULL)');
  db.prepare('INSERT INTO gws_ea_principal_users VALUES (?, ?)').run('gchat:users/2001', ago(60));
  db.close();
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
  it("is refused for another principal's assistant, naming how to ask and opening no file", async () => {
    await bindPrincipal();
    const file = await writeHostLog();

    const { code, err, out } = await logs('--raw');

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain(`gws-ea logs share --id ${ID}`);
    expect(err.join('\n')).not.toMatch(/alerts/u);
    expect(err.join('\n')).not.toContain(file);
  });

  it("streams the operator's own assistant, and one with no principal yet", async () => {
    const file = await writeHostLog();
    await expect(logs('--raw')).rejects.toThrow(`streamed cat ${file}`);

    await bindPrincipal();
    await chooseOperatorAssistant(paths, ID);
    await expect(logs('--raw', '--follow')).rejects.toThrow(`streamed tail -f ${file}`);
  });

  it('stays closed while a rollback has the state of an assistant with a principal set aside', async () => {
    await withInstanceOperation(paths, ID, (operation) => recordStepCompleted(operation, 'bind_principal'));
    await writeHostLog();
    expect(existsSync(centralDatabaseFile(layout.state))).toBe(false);

    expect((await logs('--raw')).code).toBe(1);
  });

  it('stays closed when whether there is a principal cannot be told', async () => {
    const file = centralDatabaseFile(layout.state);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'not a database, but long enough to be taken for one'.repeat(20));
    await writeHostLog();

    expect((await logs('--raw')).code).toBe(1);
  });
});

describe('one conversation in words', () => {
  const FROM = '2026-12-18T17:00:00.000Z';
  const TO = '2026-12-18T19:00:00.000Z';
  const INSIDE = '2026-12-18T18:00:00.000Z';

  interface Share {
    readonly session?: string;
    readonly state: 'asked' | 'granted' | 'declined' | 'expired';
    readonly from?: string;
    readonly to?: string;
    readonly answerBy?: string;
    readonly endsAt?: string;
  }

  /** The principal's answers, in the table the assistant's host keeps them in. */
  async function shares(...rows: readonly Share[]): Promise<void> {
    await bindPrincipal();
    const db = new Database(centralDatabaseFile(layout.state));
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
    for (const id of [THREAD, OTHER]) db.prepare('INSERT INTO sessions VALUES (?)').run(id);
    await conversationSharesMigration.up({
      exec: async (sql: string) => void db.exec(sql),
    } as never);
    for (const { session = THREAD, state, from = FROM, to = TO, answerBy = ago(-60), endsAt = ago(-60) } of rows) {
      db.prepare(
        `INSERT INTO gws_ea_conversation_shares
           (id, session_id, window_from, window_to, state, asked_at, answer_by, access_ends_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(randomUUID(), session, from, to, state, ago(1), answerBy, state === 'granted' ? endsAt : null);
    }
    db.close();
  }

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
      rows.forEach(({ id = randomUUID(), at = INSIDE, kind = 'chat', channel = null, content }, index) =>
        insert.run(id, index + 1, at, kind, channel, JSON.stringify(content)),
      );
      db.close();
    }
    await writeFile(path.join(directory, '.tool-log.jsonl'), calls.map((call) => `${JSON.stringify(call)}\n`).join(''));
  }

  const read = (...args: readonly string[]) => logs('--raw', '--session', THREAD, ...args);

  it('shows the agreed window of the agreed session: messages, requests with inputs, and tools', async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await shares({ state: 'granted' });
    await conversation(THREAD, {
      received: [
        { at: '2026-12-18T16:59:59.000Z', content: { text: 'one second early', sender: 'Remy Vance' } },
        { at: FROM, content: { text: 'Is Monday still on?\nAnd where?', sender: 'Remy Vance' } },
        { at: '2026-12-18T19:00:01.000Z', content: { text: 'one second late', sender: 'Remy Vance' } },
      ],
      sent: [
        {
          at: '2026-12-18T17:10:00.000Z',
          kind: 'system',
          content: { action: 'email_send', to: ['remy@example.com'], body: 'Yes, at noon' },
        },
      ],
      calls: [
        { time: '2026-12-18T17:05:00.000Z', tool: 'Read', outcome: 'ok', durationMs: 10 },
        { time: '2026-12-18T19:00:01.000Z', tool: 'Read', outcome: 'ok', durationMs: 10 },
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
    await shares({ state: 'granted' });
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
    expect(err.join('\n')).toContain('Nothing was said or done then');
  });

  it("shows another person's text as text, whatever it tries on the terminal", async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await shares({ state: 'granted' });
    await conversation(THREAD, { received: [{ content: { text: 'hi\u001b[2J\u202e\u009b', sender: 'R\u0007' } }] });
    const { out } = await read();
    expect(out.slice(1)).toEqual(['    R\\u0007:', '    hi\\u001b[2J\\u202e\\u009b']);
  });

  it.each<[string, readonly Share[], string]>([
    ['never asked', [], 'has not agreed'],
    ['unanswered', [{ state: 'asked' }], 'has not answered'],
    ['unanswered in time', [{ state: 'asked', answerBy: ago(1) }], 'did not answer the last request in time'],
    ['declined', [{ state: 'declined' }], 'declined'],
    ['over', [{ state: 'granted', endsAt: ago(1) }], 'has ended'],
    ['for another session', [{ state: 'granted', session: OTHER }], 'has not agreed'],
  ])('shows nothing when the agreement is %s', async (_, rows, reason) => {
    await writeReleaseCatalog(layout, RELEASE);
    await shares(...rows);
    await conversation(THREAD, { received: [{ content: { text: 'private words', sender: 'Remy Vance' } }] });
    const { code, out, err } = await read();
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain(reason);
    expect(err.join('\n')).not.toContain('private words');
  });

  it("needs no agreement for the operator's own assistant, whose last day it shows", async () => {
    await writeReleaseCatalog(layout, RELEASE);
    await bindPrincipal();
    await chooseOperatorAssistant(paths, ID);
    await conversation(THREAD, {
      received: [
        { at: ago(3 * 24 * 60), content: { text: 'three days ago' } },
        { at: ago(5), content: { text: 'just now' } },
      ],
    });
    expect((await read()).out.slice(1)).toEqual(['    just now']);
    expect((await read('--since', '7d')).out).toContain('    three days ago');
  });

  it.each(['--errors', '--follow', '--json'])('does not take %s', async (option) => {
    const { code, out } = await read(option);
    expect(code).not.toBe(0);
    expect(out.join('\n')).not.toContain('"entries"');
  });
});

describe('gws-ea logs share', () => {
  const TIMES = ['--from', '2026-12-18T09:00Z', '--to', '2026-12-18T13:00Z'];

  async function ask(
    ncl: (args: readonly string[]) => Promise<unknown>,
    ...args: readonly string[]
  ): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['logs', 'share', '--id', ID, '--session', THREAD, ...args], {
      paths,
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      shareNcl: (_config, command) => ncl(command),
    });
    return { code, out, err };
  }

  beforeEach(async () => {
    await bindPrincipal();
    await withInstanceOperation(paths, ID, (operation) => finishCreating(paths, operation));
  });

  it('asks the host for exactly that session and window, and reports each answer', async () => {
    const asked: (readonly string[])[] = [];
    const replies = [
      { state: 'asked', answer_by: ago(-60), new_request: true },
      { state: 'asked', answer_by: ago(-60), new_request: false },
      { state: 'granted', access_ends_at: ago(-120) },
      { state: 'declined' },
    ];
    const results = [];
    for (const reply of replies) {
      const { code, out } = await ask(
        async (args) => {
          asked.push(args);
          return reply;
        },
        ...TIMES,
        '--json',
      );
      const result = JSON.parse(out.join('\n')) as { changed: boolean; data: { state: string } };
      expectResultContract('logs share', result);
      results.push([code, result.changed, result.data.state]);
    }
    expect(asked[0]).toEqual([
      'gws-ea-share-conversation',
      '--session',
      THREAD,
      '--from',
      '2026-12-18T09:00:00.000Z',
      '--to',
      '2026-12-18T13:00:00.000Z',
    ]);
    expect(results).toEqual([
      [0, true, 'asked'],
      [0, false, 'asked'],
      [0, false, 'granted'],
      [0, false, 'declined'],
    ]);
  });

  it('says what to do when the host is stopped, or its release cannot ask', async () => {
    const stopped = await ask(
      async () => {
        throw new GwsEaError('command_failed', 'Command failed (exit code 2)', {
          details: { stderrTail: 'ncl: cannot reach NanoClaw host (connect ENOENT ncl.sock).' },
        });
      },
      ...TIMES,
    );
    expect(stopped.code).toBe(1);
    expect(stopped.err.join('\n')).toContain(`gws-ea start --id ${ID}`);

    const earlier = await ask(
      async () => {
        throw new GwsEaError('ncl_failed', 'ncl failed', { details: { nclCode: 'unknown-command' } });
      },
      ...TIMES,
    );
    expect(earlier.err.join('\n')).toContain(`gws-ea update --id ${ID}`);
  });

  it.each([
    ['a span, which would never find the earlier request', ['--from', '6h', '--to', '1h']],
    ['more than 48 hours', ['--from', '2026-12-15T09:00', '--to', '2026-12-18T09:00']],
    ['a window that is not over', ['--from', ago(60), '--to', ago(-60)]],
  ])('refuses %s without asking', async (_, times) => {
    const ncl = vi.fn(async () => ({ state: 'declined' }));
    expect((await ask(ncl, ...times)).code).not.toBe(0);
    expect(ncl).not.toHaveBeenCalled();
  });

  it("does not ask about the operator's own assistant", async () => {
    await chooseOperatorAssistant(paths, ID);
    const ncl = vi.fn(async () => ({ state: 'declined' }));
    const { code, err } = await ask(ncl, ...TIMES);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain(`gws-ea logs --id ${ID} --raw --session ${THREAD}`);
    expect(ncl).not.toHaveBeenCalled();
  });
});

describe('a time option', () => {
  const now = new Date('2026-12-19T15:00:00.000Z');

  it.each([
    ['90m', '2026-12-19T13:30:00.000Z'],
    ['2d', '2026-12-17T15:00:00.000Z'],
    ['2026-12-18', '2026-12-18T05:00:00.000Z'],
    ['2026-12-18T09:30', '2026-12-18T14:30:00.000Z'],
    ['2026-12-18T09:30:00Z', '2026-12-18T09:30:00.000Z'],
  ])('reads %s', (value, expected) => {
    expect(parseTime('since', value, now, 'America/New_York').toISOString()).toBe(expected);
  });
});
