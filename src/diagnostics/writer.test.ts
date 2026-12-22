import fs from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log, setLogSink } from '../log.js';
import { CONTROL_PLANE_ROOT } from '../gws-ea/paths.js';
import { retriedWork } from '../retried-work.js';
import type { DiagnosticsCatalog } from './catalog.js';
import { readRecords, recordEnd } from './reader.js';
import { createDiagnosticsWriter, type DiagnosticsWriter } from './writer.js';

const SESSION = 'sess-1751234567890-abc123';
const catalog: DiagnosticsCatalog = {
  texts: new Set(['The inbox poll could not finish']),
  codes: new Set(['invalid_grant', 'not_actionable']),
  errorClasses: new Set(['GoogleTokenError']),
  tools: new Set(),
};

class GoogleTokenError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}
class PlannedSurpriseForMorgan extends Error {}

let directory: string;
let now: Date;

function writerAt(target: string, root = CONTROL_PLANE_ROOT): DiagnosticsWriter {
  return createDiagnosticsWriter({ root, directory: target, catalog, now: () => now });
}

async function entries(day = '2026-12-19'): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(directory, `${day}.jsonl`), 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  directory = path.join(await realpath(await mkdtemp(path.join(os.tmpdir(), 'diagnostics-'))), 'diagnostics');
  now = new Date('2026-12-19T10:00:00.000Z');
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(async () => {
  setLogSink(undefined);
  vi.restoreAllMocks();
  await rm(path.dirname(directory), { recursive: true, force: true });
});

describe('the diagnostics writer', () => {
  it('records a listed error by date, level, text, place, class, code and session', async () => {
    setLogSink(writerAt(directory).log);
    log.error('The inbox poll could not finish', {
      err: new GoogleTokenError('Token refused for morgan@example.com', 'invalid_grant'),
      sessionId: SESSION,
    });

    expect(await entries()).toEqual([
      {
        kind: 'log',
        time: '2026-12-19T10:00:00.000Z',
        level: 'error',
        text: 'The inbox poll could not finish',
        at: expect.stringMatching(/^src\/diagnostics\/writer\.test\.ts:\d+$/u),
        errorClass: 'GoogleTokenError',
        code: 'invalid_grant',
        session: SESSION,
      },
    ]);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(directory, '2026-12-19.jsonl'))).mode & 0o777).toBe(0o600);
  });

  it('names the place that reported a failure the host tries again', async () => {
    setLogSink(writerAt(directory).log);
    retriedWork('The inbox poll could not finish').failed({ sessionId: SESSION });

    expect(await entries()).toEqual([
      {
        kind: 'log',
        time: '2026-12-19T10:00:00.000Z',
        level: 'warn',
        text: 'The inbox poll could not finish',
        at: expect.stringMatching(/^src\/diagnostics\/writer\.test\.ts:\d+$/u),
        session: SESSION,
      },
    ]);
  });

  it('keeps nothing anyone wrote, whichever field it arrives in', async () => {
    setLogSink(writerAt(directory).log);
    const planted = ['juno@example.com', 'Surprise dinner', 'https://example.com/private', 'dinner', 'Morgan'];
    log.error(`Mail from ${planted[0]} about ${planted[1]} failed`, {
      err: Object.assign(new PlannedSurpriseForMorgan(`${planted[1]} at ${planted[2]}`), { code: planted[3] }),
      subject: planted[1],
      sessionId: planted[0],
    });

    const raw = await readFile(path.join(directory, '2026-12-19.jsonl'), 'utf8');
    for (const value of planted) expect(raw).not.toContain(value);
    expect(await entries()).toEqual([
      {
        kind: 'log',
        time: '2026-12-19T10:00:00.000Z',
        level: 'error',
        text: 'unlisted',
        at: expect.stringMatching(/^src\/diagnostics\/writer\.test\.ts:\d+$/u),
        code: 'unlisted',
      },
    ]);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'SQLITE_BUSY', 'ERR_INVALID_ARG_TYPE', 'not_actionable', 'stopped', 503])(
    'keeps the code %s',
    async (code) => {
      writerAt(directory).log('warn', 'The inbox poll could not finish', { code });
      expect(await entries()).toMatchObject([{ code: String(code) }]);
    },
  );

  it('reads the code a failed fetch carries in its cause', async () => {
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    writerAt(directory).log('warn', 'The inbox poll could not finish', { err });
    expect(await entries()).toMatchObject([{ errorClass: 'TypeError', code: 'ECONNRESET' }]);
  });

  it('prefers a code it may show over words logged beside it', async () => {
    const error = Object.assign(new Error('x'), { code: 'it broke on Friday' });
    writerAt(directory).log('warn', 'The inbox poll could not finish', { error, reason: 'invalid_grant' });
    expect(await entries()).toMatchObject([{ errorClass: 'Error', code: 'invalid_grant' }]);
  });

  it('names the source line behind compiled code, and ignores an error message that imitates a frame', async () => {
    const root = path.join(path.dirname(directory), '0123abcd');
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await writeFile(path.join(root, 'dist', 'poll.js'), 'throw 1;\n');
    // Maps the compiled file's first position to line 7 of the source.
    await writeFile(
      path.join(root, 'dist', 'poll.js.map'),
      JSON.stringify({ version: 3, file: 'poll.js', sources: ['../src/poll.ts'], names: [], mappings: 'AAMA' }),
    );
    const err = new Error('x');
    err.stack = `Error: hello\n    at Dinner (${root}/src/with-morgan.ts:1:1)\n    at poll (file://${root}/dist/poll.js:1:1)`;
    writerAt(directory, root).log('error', 'The inbox poll could not finish', { err });

    expect(await entries()).toMatchObject([{ release: '0123abcd', at: 'src/poll.ts:7' }]);
  });

  it('leaves informational lines out', async () => {
    const writer = writerAt(directory);
    writer.log('info', 'The inbox poll could not finish');
    writer.log('warn', 'The inbox poll could not finish');
    expect(await entries()).toHaveLength(1);
  });

  it('starts a file at midnight UTC and deletes those older than 30 days', async () => {
    await mkdir(directory, { recursive: true });
    for (const day of ['2026-11-19', '2026-11-20']) await writeFile(path.join(directory, `${day}.jsonl`), '');
    await writeFile(path.join(directory, 'note.txt'), 'kept');
    const writer = writerAt(directory);

    now = new Date('2026-12-19T23:59:59.999Z');
    writer.log('warn', 'The inbox poll could not finish');
    now = new Date('2026-12-20T00:00:00.000Z');
    writer.log('warn', 'The inbox poll could not finish');

    expect((await readdir(directory)).sort()).toEqual([
      '2026-11-20.jsonl',
      '2026-12-19.jsonl',
      '2026-12-20.jsonl',
      'note.txt',
    ]);
  });

  it('lets a reader pass a day deleted after it was listed', () => {
    vi.spyOn(fs, 'readdirSync').mockReturnValueOnce(['2026-11-01.jsonl'] as never);
    const from = { day: '2026-11-01', offset: 12 };
    expect(readRecords(directory, catalog, from)).toEqual({ records: [], next: from });
    vi.spyOn(fs, 'readdirSync').mockReturnValueOnce(['2026-11-01.jsonl'] as never);
    expect(recordEnd(directory, new Date())).toEqual({ day: '2026-11-01', offset: 0 });
  });

  it('never disturbs the caller or the host log when the directory cannot be written', async () => {
    const parent = path.dirname(directory);
    await chmod(parent, 0o500);
    setLogSink(writerAt(directory).log);
    expect(() => log.error('The inbox poll could not finish')).not.toThrow();
    expect(process.stderr.write).toHaveBeenCalledOnce();

    await chmod(parent, 0o700);
    log.error('The inbox poll could not finish');
    expect(await entries()).toHaveLength(1);
  });
});
