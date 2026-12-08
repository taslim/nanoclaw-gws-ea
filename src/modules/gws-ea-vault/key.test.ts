import { expect, it } from 'vitest';
import type { SanitizedCommand, SanitizedCommandOutcomeRunner } from '../../gws-ea/process.js';
import { GwsEaError } from '../../gws-ea/types.js';
import { KeychainKey } from './key.js';

const INSTANCE = '5f0c2b1e-8a43-4d0e-9c7b-2e6f1a9d3c50';
const HEX = 'c3'.repeat(32);

/** A fake Keychain holding generic passwords by service and account, as /usr/bin/security does. */
function fakeKeychain(): { runCommand: SanitizedCommandOutcomeRunner; calls: SanitizedCommand[] } {
  const items = new Map<string, string>();
  const calls: SanitizedCommand[] = [];
  const option = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? '';
  const runCommand: SanitizedCommandOutcomeRunner = async (command) => {
    calls.push(command);
    const args = command.args[0] === '-i' ? (command.input ?? '').trim().split(' ') : command.args;
    const item = `${option(args, '-s')}|${option(args, '-a')}`;
    switch (args[0]) {
      case 'add-generic-password':
        if (items.has(item)) return { exitCode: 45, stdout: '', stderr: '' };
        items.set(item, option(args, '-w'));
        return { exitCode: 0, stdout: '', stderr: '' };
      case 'find-generic-password': {
        const value = items.get(item);
        return value ? { exitCode: 0, stdout: `${value}\n`, stderr: '' } : { exitCode: 44, stdout: '', stderr: '' };
      }
      case 'delete-generic-password':
        return { exitCode: items.delete(item) ? 0 : 44, stdout: '', stderr: '' };
      default:
        return { exitCode: 1, stdout: '', stderr: '' };
    }
  };
  return { runCommand, calls };
}

it('keeps each service’s key independent under the same assistant, including removal', async () => {
  const { runCommand, calls } = fakeKeychain();
  const logins = new KeychainKey({ service: 'gws-ea.saved-logins', instanceId: INSTANCE, runCommand });
  const connections = new KeychainKey({ service: 'gws-ea.connections', instanceId: INSTANCE, runCommand });

  const first = await logins.create();
  expect(await connections.read()).toEqual({ status: 'missing' });
  const second = await connections.create();
  if (first.status !== 'ready' || second.status !== 'ready') throw new Error('Both keys should be created');
  expect(first.key.equals(second.key)).toBe(false);

  expect(await connections.remove()).toEqual({ status: 'removed' });
  expect(await connections.read()).toEqual({ status: 'missing' });
  const remaining = await logins.read();
  expect(remaining.status).toBe('ready');
  if (remaining.status === 'ready') expect(remaining.key.equals(first.key)).toBe(true);

  expect(calls.filter((call) => call.args.includes('gws-ea.connections')).map((call) => call.args[0])).toEqual([
    'find-generic-password',
    'find-generic-password',
    'delete-generic-password',
    'find-generic-password',
  ]);
  expect(calls.find((call) => call.args[0] === '-i')?.input).toMatch(/^add-generic-password -s gws-ea\.saved-logins /u);
});

it.each([
  ['service', { service: 'gws-ea connections', instanceId: INSTANCE }],
  ['service', { service: '-w', instanceId: INSTANCE }],
  ['account', { service: 'gws-ea.connections', instanceId: `${INSTANCE}\ndelete-keychain` }],
])('refuses a %s that could change the interactive Keychain command', (_part, options) => {
  expect(
    () => new KeychainKey({ ...options, runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }) }),
  ).toThrow();
});

it('creates through private stdin and confirms the Keychain value without placing a key in argv or env', async () => {
  const calls: SanitizedCommand[] = [];
  let generatedKey = '';
  const runCommand: SanitizedCommandOutcomeRunner = async (command) => {
    calls.push(command);
    if (command.args[0] === '-i') {
      generatedKey = command.input?.match(/-w ([a-f0-9]{64})/u)?.[1] ?? '';
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return { exitCode: 0, stdout: `${generatedKey}\n`, stderr: '' };
  };
  const result = await new KeychainKey({ service: 'gws-ea.saved-logins', instanceId: INSTANCE, runCommand }).create();
  expect(result.status).toBe('ready');
  if (result.status === 'ready') expect(result.key.toString('hex')).toBe(generatedKey);
  expect(calls).toHaveLength(2);
  expect(calls[0].args).toEqual(['-i']);
  expect(calls[0].input).toMatch(
    new RegExp(`^add-generic-password -s gws-ea\\.saved-logins -a ${INSTANCE} -w [a-f0-9]{64}\\n$`, 'u'),
  );
  const generated = calls[0].input?.match(/-w ([a-f0-9]{64})/u)?.[1];
  expect(generated).toBeDefined();
  for (const call of calls) {
    expect(call.command).toBe('/usr/bin/security');
    expect(call.privateOutput).toBe(true);
    expect(call.timeoutMs).toBeGreaterThan(0);
    expect(JSON.stringify({ args: call.args, env: call.env })).not.toContain(generated);
  }
  expect(calls[1].args).toEqual(['find-generic-password', '-s', 'gws-ea.saved-logins', '-a', INSTANCE, '-w']);
});

it('reads freshly on every use and maps constant Keychain outcomes without exposing errors', async () => {
  let reads = 0;
  const fresh = new KeychainKey({
    service: 'gws-ea.saved-logins',
    instanceId: INSTANCE,
    runCommand: async () => ({ exitCode: ++reads === 1 ? 0 : 44, stdout: reads === 1 ? HEX : '', stderr: '' }),
  });
  expect((await fresh.read()).status).toBe('ready');
  expect(await fresh.read()).toEqual({ status: 'missing' });
  expect(reads).toBe(2);

  for (const exitCode of [36, 51, 1]) {
    const key = new KeychainKey({
      service: 'gws-ea.saved-logins',
      instanceId: INSTANCE,
      runCommand: async () => ({ exitCode, stdout: HEX, stderr: 'secret error detail' }),
    });
    expect(await key.read()).toEqual({ status: 'unavailable' });
  }
  const timedOut = new KeychainKey({
    service: 'gws-ea.saved-logins',
    instanceId: INSTANCE,
    runCommand: async () => {
      throw new GwsEaError('command_timeout', HEX);
    },
  });
  expect(await timedOut.read()).toEqual({ status: 'unavailable' });

  const malformed = new KeychainKey({
    service: 'gws-ea.saved-logins',
    instanceId: INSTANCE,
    runCommand: async () => ({ exitCode: 0, stdout: 'not a key', stderr: '' }),
  });
  expect(await malformed.read()).toEqual({ status: 'unavailable' });
  expect(await malformed.create()).toEqual({ status: 'unavailable' });

  const mismatched = new KeychainKey({
    service: 'gws-ea.saved-logins',
    instanceId: INSTANCE,
    runCommand: async (command) => ({ exitCode: 0, stdout: command.args[0] === '-i' ? '' : HEX, stderr: '' }),
  });
  expect(await mismatched.create()).toEqual({ status: 'unavailable' });

  for (const exitCode of [0, 44]) {
    const calls: SanitizedCommand[] = [];
    const key = new KeychainKey({
      service: 'gws-ea.saved-logins',
      instanceId: INSTANCE,
      runCommand: async (command) => {
        calls.push(command);
        return { exitCode, stdout: '', stderr: '' };
      },
    });
    expect(await key.remove()).toEqual({ status: 'removed' });
    expect(calls[0].args).toEqual(['delete-generic-password', '-s', 'gws-ea.saved-logins', '-a', INSTANCE]);
    expect(calls[0].privateOutput).toBe(true);
    expect(calls[0].timeoutMs).toBeGreaterThan(0);
  }
  const unreachableDelete = new KeychainKey({
    service: 'gws-ea.saved-logins',
    instanceId: INSTANCE,
    runCommand: async () => {
      throw new Error(HEX);
    },
  });
  expect(await unreachableDelete.remove()).toEqual({ status: 'unavailable' });
});
