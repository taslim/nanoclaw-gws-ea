import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeCli } from './drivers/fake-cli.js';

const access = { endpoint: 'gateway.internal', target: { kind: 'runtime' as const, identity: 'fixture-gateway' } };
const id = 'a'.repeat(64);
const secondId = 'b'.repeat(64);
const inspect = /^network inspect /;
const create = /^network create /;
const connect = /^network connect /;
const missing = new Error('Error response from daemon: network fixture-egress not found');
const attached = `${id}|true|fixture-gateway `;
const connectArgs = ['network', 'connect', '--alias', access.endpoint, id, access.target.identity];

let cli: FakeCli;
vi.mock('./drivers/cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./drivers/cli.js')>()),
  realCli: () => cli,
}));
vi.mock('./config.js', () => ({ EGRESS_LOCKDOWN: true, EGRESS_NETWORK: 'fixture-egress' }));
vi.mock('./container-runtime.js', () => ({ CONTAINER_RUNTIME_BIN: 'docker' }));
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { ensureEgressNetwork, onEgressNetworkOnly } from './egress-lockdown.js';

describe('gateway egress attachment', () => {
  beforeEach(() => {
    cli = new FakeCli('docker');
    cli.responses = [{ match: inspect, output: attached }];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('inspects isolation and membership together and returns the immutable network ID', async () => {
    expect(await ensureEgressNetwork(access)).toBe(id);
    expect(cli.calls).toHaveLength(1);
    const [call] = cli.calls;
    expect(call.timeoutMs).toBe(15_000);
    expect(call.args.slice(0, 4)).toEqual(['network', 'inspect', 'fixture-egress', '--format']);
    expect(call.args[4]).toContain('{{.Id}}');
    expect(call.args[4]).toContain('{{.Internal}}');
    expect(call.args[4]).toContain('.Containers');
  });

  it('attaches the selected target by network ID and verifies the result', async () => {
    cli.responses.unshift({ match: inspect, output: `${id}|true|another-gateway`, once: true });
    expect(await ensureEgressNetwork(access)).toBe(id);
    expect(cli.calls.map(({ args }) => args[1])).toEqual(['inspect', 'connect', 'inspect']);
    expect(cli.calls[1]).toMatchObject({ args: connectArgs, timeoutMs: 15_000 });
  });

  it('fails closed when the selected target cannot join the locked network', async () => {
    await expect(ensureEgressNetwork({ endpoint: 'gateway.internal', target: { kind: 'host' } })).rejects.toThrow(
      "target 'host' cannot join",
    );
    expect(cli.calls).toHaveLength(0);
  });

  it('coalesces cold concurrent checks, creates once, and rechecks isolation before connecting', async () => {
    cli.responses.unshift(
      { match: inspect, throws: missing, once: true },
      { match: inspect, output: `${id}|true|`, once: true },
    );
    expect(await Promise.all([ensureEgressNetwork(access), ensureEgressNetwork(access)])).toEqual([id, id]);
    expect(cli.calls.map(({ args }) => args[1])).toEqual(['inspect', 'create', 'inspect', 'connect', 'inspect']);
    expect(cli.calls[1].args).toEqual(['network', 'create', '--internal', 'fixture-egress']);
  });

  it('recognizes a concurrent creator only after rechecking the actual network', async () => {
    cli.responses.unshift(
      { match: inspect, throws: missing, once: true },
      { match: create, throws: 'network with name fixture-egress already exists' },
    );
    expect(await ensureEgressNetwork(access)).toBe(id);
    expect(cli.calls.map(({ args }) => args[1])).toEqual(['inspect', 'create', 'inspect']);
  });

  it.each([undefined, 'network with name fixture-egress already exists'])(
    'refuses an uplink after creation (%s)',
    async (throws) => {
      cli.responses = [
        { match: inspect, throws: missing, once: true },
        { match: create, throws },
        { match: inspect, output: `${id}|false|fixture-gateway` },
      ];
      await expect(ensureEgressNetwork(access)).rejects.toThrow('"fixture-egress" network is not internal');
      expect(cli.callMatching(connect)).toBeUndefined();
    },
  );

  it('does not reuse an in-flight approval across different gateways', async () => {
    const other = { endpoint: 'other.internal', target: { kind: 'runtime' as const, identity: 'other' } };
    cli.responses.unshift({ match: connect, throws: 'no such container' });
    const [first, second] = await Promise.allSettled([ensureEgressNetwork(access), ensureEgressNetwork(other)]);
    expect(first).toEqual({ status: 'fulfilled', value: id });
    expect(second).toMatchObject({ status: 'rejected', reason: { name: 'EgressLockdownError' } });
    expect(cli.callMatching(connect)?.args).toEqual(['network', 'connect', '--alias', 'other.internal', id, 'other']);
  });

  it('refuses a network replaced while connecting the gateway', async () => {
    cli.responses = [
      { match: inspect, output: `${id}|true|`, once: true },
      { match: inspect, output: `${secondId}|true|fixture-gateway` },
    ];
    await expect(ensureEgressNetwork(access)).rejects.toThrow('could not be attached');
  });

  it('requires proof of membership after connect', async () => {
    cli.responses = [{ match: inspect, output: `${id}|true|` }];
    await expect(ensureEgressNetwork(access)).rejects.toThrow('could not be attached');
  });

  it.each(['spawn docker ETIMEDOUT', 'Cannot connect to the Docker daemon', 'docker: executable not found'])(
    'rejects a failed inspect without creating and clears the failed flight (%s)',
    async (throws) => {
      cli.responses.unshift({ match: inspect, throws, once: true });
      const both = await Promise.allSettled([ensureEgressNetwork(access), ensureEgressNetwork(access)]);
      for (const result of both) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { message: expect.stringContaining('could not be inspected') },
        });
      }
      expect(cli.callMatching(create)).toBeUndefined();
      expect(await ensureEgressNetwork(access)).toBe(id);
      expect(cli.calls).toHaveLength(2);
    },
  );

  it('distinguishes a failed create from a collision', async () => {
    cli.responses.unshift(
      { match: inspect, throws: missing, once: true },
      { match: create, throws: 'permission denied' },
    );
    await expect(ensureEgressNetwork(access)).rejects.toThrow('internal network could not be created');
    expect(cli.calls).toHaveLength(2);
  });

  it('never accepts an earlier check for a spawn after the same name is replaced', async () => {
    expect(await ensureEgressNetwork(access)).toBe(id);
    cli.responses = [{ match: inspect, output: `${secondId}|false|fixture-gateway` }];
    await expect(ensureEgressNetwork(access)).rejects.toThrow('"fixture-egress" network is not internal');
    expect(cli.callMatching(connect)).toBeUndefined();
  });

  it.each(['', 'bridge|true|fixture-gateway', '|true|fixture-gateway', `${id}|oops|fixture-gateway`])(
    'refuses malformed network data (%s)',
    async (output) => {
      cli.responses = [{ match: inspect, output }];
      await expect(ensureEgressNetwork(access)).rejects.toMatchObject({ name: 'EgressLockdownError' });
      expect(cli.callMatching(connect)).toBeUndefined();
    },
  );

  it('heals a recreated gateway immediately on the next sweep', async () => {
    await ensureEgressNetwork(access);
    cli.responses.unshift({ match: inspect, output: `${id}|true|`, once: true });
    expect(await ensureEgressNetwork()).toBe(id);
    expect(cli.callMatching(connect)?.args).toEqual(connectArgs);
  });

  it('reuses only the immutable proof for 30 s and checks live agent and gateway attachments on every adoption', async () => {
    vi.useFakeTimers();
    const networks = { 'fixture-egress': { NetworkID: id } };
    const read = vi.fn(async (gateway?: string) => [
      { name: 'agent', networks },
      ...(gateway ? [{ name: gateway, networks }] : []),
    ]);
    await ensureEgressNetwork(access);
    for (let i = 0; i < 20; i++) expect(await onEgressNetworkOnly(access, read)).toBe(true);
    expect(cli.calls).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(20);
    expect(read).toHaveBeenLastCalledWith('fixture-gateway');
    vi.advanceTimersByTime(30_000);
    expect(await onEgressNetworkOnly(access, read)).toBe(true);
    expect(cli.calls).toHaveLength(2);
  });

  it('discards the proof when a live attachment read fails', async () => {
    await ensureEgressNetwork(access);
    await expect(
      onEgressNetworkOnly(access, async () => {
        throw new Error('timeout');
      }),
    ).rejects.toThrow('timeout');
    const networks = { 'fixture-egress': { NetworkID: id } };
    const read = async () => [
      { name: 'agent', networks },
      { name: 'fixture-gateway', networks },
    ];
    await expect(onEgressNetworkOnly(access, read)).resolves.toBe(true);
    expect(cli.calls).toHaveLength(2);
  });

  it('invalidates the adoption cache after failures and on a new network ID or gateway detachment', async () => {
    const networks = { 'fixture-egress': { NetworkID: id } };
    const read = vi.fn(async () => [
      { name: 'agent', networks },
      { name: 'fixture-gateway', networks },
    ]);
    await ensureEgressNetwork(access);
    cli.responses.unshift({ match: inspect, throws: 'daemon timed out', once: true });
    await expect(ensureEgressNetwork(access)).rejects.toThrow('could not be inspected');
    expect(await onEgressNetworkOnly(access, read)).toBe(true);
    expect(cli.calls).toHaveLength(3);
    const detached = async () => [
      { name: 'agent', networks },
      { name: 'fixture-gateway', networks: {} },
    ];
    cli.responses.unshift({ match: inspect, output: `${id}|true|`, once: true });
    expect(await onEgressNetworkOnly(access, detached)).toBe(true);
    expect(cli.callMatching(connect)).toBeDefined();
    const replaced = { 'fixture-egress': { NetworkID: secondId } };
    cli.responses = [{ match: inspect, output: `${secondId}|false|fixture-gateway` }];
    const changed = async () => [
      { name: 'agent', networks: replaced },
      { name: 'fixture-gateway', networks: replaced },
    ];
    await expect(onEgressNetworkOnly(access, changed)).rejects.toThrow('network is not internal');
  });
});
