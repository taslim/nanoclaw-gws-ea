import { describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(() => ({
    stderr: { on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
  })),
}));

import { spawn } from 'child_process';

import { realCli } from './cli.js';

describe('realCli.run', () => {
  const cli = realCli(process.execPath);

  it('writes stdin through EOF and returns stdout larger than the default execFile buffer', async () => {
    const input = 'hello 🌍\n'.repeat(160_000);
    await expect(cli.run(['-e', 'process.stdin.pipe(process.stdout)'], { input })).resolves.toBe(input);
  });

  it('ends an empty stdin', async () => {
    await expect(cli.run(['-e', 'process.stdin.pipe(process.stdout)'])).resolves.toBe('');
  });

  it('rejects nonzero exits with stderr and enforces the caller’s timeout', async () => {
    await expect(cli.run(['-e', 'console.error("no such network"); process.exit(7)'])).rejects.toMatchObject({
      code: 7,
      stderr: 'no such network\n',
    });
    await expect(cli.run(['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 50 })).rejects.toMatchObject({
      killed: true,
    });
  });
});

describe('realCli.start', () => {
  it('detaches the supervision process from the host process group', () => {
    // A service manager restarting the host signals the host's WHOLE group,
    // and `docker start --attach` forwards signals into the container — an
    // undetached helper turns every host restart into the death of every
    // `--rm` container, erasing the sessions adoption exists to preserve.
    // (A launchd/systemd restart cannot be simulated in-suite; this pins the
    // spawn option the behavior depends on.)
    realCli('docker').start(['start', '--attach', 'ncl-x']);

    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      'docker',
      ['start', '--attach', 'ncl-x'],
      expect.objectContaining({ detached: true }),
    );
  });
});
