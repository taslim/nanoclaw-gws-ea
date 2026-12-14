import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { prepareBrowserTrust, trustGatewayCaForChromium } from './browser-trust.js';

const PEM = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;

let dir: string;
let calls: string[][];
const run = (cmd: string, args: string[]) => {
  calls.push([cmd, ...args]);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-trust-'));
  calls = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('trustGatewayCaForChromium', () => {
  test('does nothing without a gateway CA', async () => {
    expect(await trustGatewayCaForChromium({ caPath: undefined, home: dir, run })).toBe(0);
    expect(await trustGatewayCaForChromium({ caPath: path.join(dir, 'missing.pem'), home: dir, run })).toBe(0);
    expect(calls).toEqual([]);
  });

  test('creates the NSS database and imports each certificate in the bundle', async () => {
    const ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(ca, `${PEM('AAAA')}\n${PEM('BBBB')}\n`);

    expect(await trustGatewayCaForChromium({ caPath: ca, home: dir, run })).toBe(2);

    const db = `sql:${path.join(dir, '.pki', 'nssdb')}`;
    expect(calls[0]).toEqual(['certutil', '-N', '-d', db, '--empty-password']);
    expect(calls.slice(1).map((c) => c.slice(0, 9))).toEqual([
      ['certutil', '-A', '-d', db, '-n', 'nanoclaw-gateway-ca-0', '-t', 'C,,', '-i'],
      ['certutil', '-A', '-d', db, '-n', 'nanoclaw-gateway-ca-1', '-t', 'C,,', '-i'],
    ]);
  });

  test('reuses an existing database', async () => {
    const ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(ca, PEM('AAAA'));
    fs.mkdirSync(path.join(dir, '.pki', 'nssdb'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.pki', 'nssdb', 'cert9.db'), '');

    await trustGatewayCaForChromium({ caPath: ca, home: dir, run });

    expect(calls.map((c) => c[1])).toEqual(['-A']);
  });

  test('an unreadable CA path is logged, not thrown', async () => {
    const logs: string[] = [];
    expect(await trustGatewayCaForChromium({ caPath: dir, home: dir, run, log: (m) => logs.push(m) })).toBe(0);
    expect(calls).toEqual([]);
    expect(logs[0]).toContain('EISDIR');
  });

  test('a certutil failure is logged, not thrown', async () => {
    const ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(ca, PEM('AAAA'));
    const logs: string[] = [];

    const count = await trustGatewayCaForChromium({
      caPath: ca,
      home: dir,
      run: () => {
        throw new Error('certutil: not found');
      },
      log: (m) => logs.push(m),
    });

    expect(count).toBe(0);
    expect(logs[0]).toContain('certutil: not found');
  });
});

describe('Chromium trust at runner startup', () => {
  function delayedImport() {
    const caPath = path.join(dir, 'ca.pem');
    fs.writeFileSync(caPath, PEM('AAAA'));
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const options = {
      home: dir,
      caPath,
      run: async (cmd: string, args: string[]) => {
        run(cmd, args);
        await wait;
      },
    };
    return { options, release };
  }

  test('does not initialize NSS for a runner without shell capability', async () => {
    const { options, release } = delayedImport();
    release();
    await prepareBrowserTrust('claude', new Set(['reply']), options);
    expect(calls).toEqual([]);
  });

  test('lets Claude poll while keeping both agent and subagent Bash behind one import', async () => {
    const { createPreToolUseHook } = await import('./providers/claude.js');
    const { resolveClaudeCapabilityPolicy } = await import('./providers/claude-config.js');
    const { initTestSessionDb, closeSessionDb } = await import('./mailbox/sqlite/connection.js');
    const grants = new Set(['shell']);
    const { options, release } = delayedImport();
    const hook = createPreToolUseHook(resolveClaudeCapabilityPolicy(grants));
    const invoke = (tool_name: string, agent_id?: string) =>
      hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'r',
          transcript_path: '',
          cwd: dir,
          tool_name,
          tool_input: {},
          tool_use_id: 't',
          agent_id,
        },
        't',
        { signal: new AbortController().signal },
      );
    initTestSessionDb();
    try {
      await prepareBrowserTrust('claude', grants, options);
      let ready = 0;
      const pending = Promise.all(
        [invoke('Bash'), invoke('Bash', 'worker')].map(async (call) => {
          expect(await call).toEqual({ continue: true });
          ready++;
        }),
      );
      expect(await invoke('mcp__nanoclaw__time_now')).toEqual({ continue: true });
      await Bun.sleep(0);
      expect(ready).toBe(0);
      expect(calls.map((c) => c[1])).toEqual(['-N']);
      release();
      await pending;
      expect(ready).toBe(2);
      expect(calls.map((c) => c[1])).toEqual(['-N', '-A']);
    } finally {
      release();
      closeSessionDb();
    }
  });

  test('waits before startup for a provider without a pre-shell hook', async () => {
    const { options, release } = delayedImport();
    let started = false;
    const startup = prepareBrowserTrust('other', new Set(['shell']), options).then(() => {
      started = true;
    });
    await Bun.sleep(0);
    expect(started).toBe(false);
    release();
    await startup;
    expect(started).toBe(true);
    expect(calls.map((c) => c[1])).toEqual(['-N', '-A']);
  });
});
