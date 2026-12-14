/**
 * Docker driver — behavioral tests.
 *
 * These replace the source-text assertions that used to live in
 * `container-runner.test.ts` and `container-runtime.test.ts`. Those read the
 * module as a string and regexed it, so a byte-identical move broke them while
 * a behavior change could slip past. Everything here drives a real spec through
 * the real realization path against an injected fake CLI and asserts on the
 * commands the driver actually issued.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { realCli } from './cli.js';
import {
  DockerSessionDriver,
  type DockerDriverOptions,
  auxiliaryNetworkArgs,
  dockerEventToSessionEvent,
  ensureDockerRunning,
} from './docker-driver.js';
import { FakeCli } from './fake-cli.js';
import { withSessionEvents } from './session-events.js';
import { FIXTURE_POLICY, fixtureSpec, fixtureSpecWithAux } from './spec-fixture.js';
import { LABELS, type SessionEvent } from './types.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

// The driver re-checks mount sources exist; fixture paths are not real files
// on the test host. A vi.fn so single tests can flip it to "missing".
// `constants` stays real: anchored-dir reads open flags at load time.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { default: { constants: actual.constants, existsSync: vi.fn(() => true) } };
});

import fs from 'fs';

import { log } from '../log.js';

let cli: FakeCli;
const agentId = 'a'.repeat(64);
const auxiliaryId = 'b'.repeat(64);
const networkId = 'c'.repeat(64);
const nameConflict = 'Conflict. The container name "/ncl-spike-s1" is already in use by container "old".';

function driver(options: Partial<DockerDriverOptions> = {}): DockerSessionDriver {
  cli.responses.push(
    { match: /^network create /, output: networkId },
    { match: /^create --rm --name ncl-spike-s1-egress-proxy /, output: auxiliaryId },
    { match: /^create /, output: agentId },
  );
  return new DockerSessionDriver({ ...FIXTURE_POLICY, cli, ...options });
}

function createArgs(): string[] {
  const call = cli.callMatching(/^create /);
  expect(call, 'expected a `docker create` call').toBeDefined();
  return call!.args;
}

beforeEach(() => {
  vi.clearAllMocks();
  cli = new FakeCli('docker');
  cli.responses = [{ match: /^inspect /, throws: new Error('No such object') }];
});

describe('spec realization', () => {
  it('issues only create for a fresh agent', async () => {
    await driver().prepare(fixtureSpec());
    expect(cli.calls.map(({ args }) => args[0])).toEqual(['create']);
  });

  it('does not remove somebody else’s container after a conflict and an unreadable inspect', async () => {
    cli.responses = [
      { match: /^create /, throws: nameConflict },
      { match: /^inspect /, throws: 'Cannot connect to the Docker daemon' },
    ];
    await expect(driver().prepare(fixtureSpec())).rejects.toMatchObject({ kind: 'runtime-unavailable' });
    expect(cli.callMatching(/^rm /)).toBeUndefined();
  });

  it('never rolls back a private network or auxiliary it did not create', async () => {
    cli.responses.unshift({ match: /^network create /, throws: 'network already exists' });
    await expect(driver().prepare(fixtureSpecWithAux())).rejects.toThrow();
    expect(cli.callMatching(/^(network )?rm /)).toBeUndefined();

    cli.responses.shift();
    cli.responses.unshift({ match: /^create /, throws: nameConflict });
    await expect(driver().prepare(fixtureSpecWithAux())).rejects.toThrow();
    expect(cli.callMatching(/^rm /)).toBeUndefined();
    expect(cli.joined()).toContain(`network rm ${networkId}`);
  });

  it('emits the agent container with its image, entrypoint split and canonical labels', async () => {
    await driver().prepare(fixtureSpec());
    const args = createArgs();

    expect(args.slice(0, 4)).toEqual(['create', '--rm', '--name', 'ncl-spike-s1']);
    // Derived from the key, not from the timestamped lineage label — `prepare`
    // cannot be idempotent on key if the name it allocates keeps changing.
    // The four canonical labels are the adoption contract: a handle must be
    // rebuildable from these alone.
    expect(args).toContain(`${LABELS.install}=spike`);
    expect(args).toContain(`${LABELS.group}=g1`);
    expect(args).toContain(`${LABELS.session}=s1`);
    expect(args).toContain(`${LABELS.role}=agent`);
    // Lineage labels from the spec and from the egress contribution both land.
    expect(args).toContain('nanoclaw-container-name=nanoclaw-v2-agent-one-1700000000000');
    expect(args).toContain('session-channel=channel-abc');
    // PID 1 is split across --entrypoint and the post-image argv.
    expect(args).toContain('--entrypoint');
    expect(args.slice(args.indexOf('nanoclaw-agent:spike-p0'))).toEqual([
      'nanoclaw-agent:spike-p0',
      '-c',
      'exec bun run /app/src/index.ts',
    ]);
  });

  it('applies the standard hardening posture, including --init', async () => {
    await driver().prepare(fixtureSpec());
    const args = createArgs();

    expect(args).toContain('--cap-drop=ALL');
    expect(args.join(' ')).toContain('--security-opt no-new-privileges');
    // Not optional: overriding the entrypoint defeats the image's tini, and
    // without docker-init SIGTERM to PID 1 is discarded and every stop ends in
    // SIGKILL after the full grace period.
    expect(args).toContain('--init');
    expect(args.join(' ')).toContain('--pids-limit 2048');
  });

  it('omits the pids limit for 0, negatives and absent values', async () => {
    for (const pidsLimit of [0, -1, undefined]) {
      cli = new FakeCli('docker');
      cli.responses = [{ match: /^inspect /, throws: new Error('No such object') }];
      await driver().prepare(fixtureSpec({ resources: { pidsLimit, shmSizeMb: 1024 } }));
      // cgroups v2 rejects `--pids-limit 0` with EINVAL and fails the spawn.
      expect(createArgs().join(' ')).not.toContain('--pids-limit');
    }
  });

  it('leaves cpu and memory unbounded unless the operator opted in', async () => {
    await driver().prepare(fixtureSpec());
    const args = createArgs().join(' ');

    // Empty knobs emit no flag — today's behavior, and not something to change
    // silently while porting.
    expect(args).not.toContain('--cpus');
    expect(args).not.toContain('--memory');
    expect(args).not.toContain('--memory-swap');
  });

  it('emits cpu, memory and shm flags when the spec sets them', async () => {
    await driver().prepare(fixtureSpec({ resources: { cpus: '2', memoryMb: 8192, shmSizeMb: 1024 } }));
    const args = createArgs().join(' ');

    expect(args).toContain('--cpus 2');
    expect(args).toContain('--memory 8192m');
    expect(args).toContain('--shm-size=1024m');
    expect(args).not.toContain('--memory-swap');
  });

  it('maps the spec identity onto --user rather than trusting the image', async () => {
    await driver().prepare(fixtureSpec());
    expect(createArgs().join(' ')).toContain('--user 501:1000');
  });

  it('mounts read-only where the spec says ro, and read-write otherwise', async () => {
    await driver().prepare(fixtureSpec());
    const args = createArgs();

    expect(args).toContain('/install/data/v2-sessions/g1/s1:/workspace');
    expect(args).toContain('/install/container/agent-runner/src:/app/src:ro');
  });

  it('applies egress-contributed mounts after ordinary mounts and before the image', async () => {
    // The invariant the old positional test guarded: a nested read-only public
    // CA must not be shadowed by its writable parent.
    const spec = fixtureSpec();
    spec.containers[0].mounts.push({
      class: 'allowlisted-extra',
      hostPath: '/pki/proxy-ca.pem',
      containerPath: '/run/session/proxy-ca.pem',
      mode: 'ro',
      groupScope: 'g1',
    });
    await driver().prepare(spec);
    const args = createArgs();

    const workspace = args.indexOf('/install/data/v2-sessions/g1/s1:/workspace');
    const proxyCa = args.indexOf('/pki/proxy-ca.pem:/run/session/proxy-ca.pem:ro');
    const image = args.indexOf('nanoclaw-agent:spike-p0');
    expect(workspace).toBeGreaterThan(-1);
    expect(proxyCa).toBeGreaterThan(workspace);
    expect(image).toBeGreaterThan(proxyCa);
  });

  it('carries exactly one value per env key, and never a credential', async () => {
    const spec = fixtureSpec();
    spec.containers[0].env = { TZ: 'UTC', HTTPS_PROXY: 'http://127.0.0.1:15001' };
    await driver().prepare(spec);
    const args = createArgs();

    const proxies = args.filter((a) => a.startsWith('HTTPS_PROXY='));
    expect(proxies).toEqual(['HTTPS_PROXY=http://127.0.0.1:15001']);
    expect(args.join(' ')).not.toContain('Proxy-Authorization');
  });

  it('realizes the injected network topology after the spec env and mounts', async () => {
    // Topology is driver-private: injected at registration (`drivers/index.ts`),
    // never carried on the spec. Argv-shaped input has no channel through
    // composition anymore.
    const d = driver({
      networkArgsFor: async () => ['--network', 'nc-spike-abcd-session'],
    });
    await d.prepare(fixtureSpec());
    const args = createArgs();

    const network = args.indexOf('nc-spike-abcd-session');
    const lastMount = args.indexOf('/install/container/CLAUDE.md:/app/CLAUDE.md:ro');
    const image = args.indexOf('nanoclaw-agent:spike-p0');
    expect(network).toBeGreaterThan(lastMount);
    expect(image).toBeGreaterThan(network);
  });

  it('emits contributed env after composed env, so the contributed value wins last-wins', async () => {
    // The contract's override rule (ContainerSpec.contributedEnv), realized in
    // Docker vocabulary: the later `-e` wins.
    const spec = fixtureSpec();
    spec.containers[0].contributedEnv = { HTTPS_PROXY: 'http://gateway-must-win:15001' };
    await driver().prepare(spec);
    const args = createArgs();

    const proxies = args.filter((a) => a.startsWith('HTTPS_PROXY='));
    expect(proxies).toHaveLength(2);
    expect(proxies.at(-1)).toBe('HTTPS_PROXY=http://gateway-must-win:15001');
  });

  it('rechecks the mount source after waiting for the network', async () => {
    const d = driver({
      networkArgsFor: async () => {
        vi.mocked(fs.existsSync).mockReturnValueOnce(false);
        return ['--network', networkId];
      },
    });
    await expect(d.prepare(fixtureSpec())).rejects.toThrow();
    expect(cli.callMatching(/^create /)).toBeUndefined();
  });

  it('realizes an auxiliary gateway on an isolated session network', async () => {
    const handle = await driver().prepare(fixtureSpecWithAux());
    const calls = cli.joined();
    const auxiliary = cli.calls.find((call) => call.args[0] === 'create' && call.args[3]?.endsWith('egress-proxy'))!;
    const agent = cli.calls.find((call) => call.args[0] === 'create' && call.args[3] === 'ncl-spike-s1')!;

    expect(calls).toEqual(expect.arrayContaining([expect.stringContaining('network create --internal')]));
    expect(calls).toContain(`network connect --alias egress-proxy ${networkId} ${auxiliaryId}`);
    expect(auxiliary.args).toContain('--read-only');
    expect(auxiliary.args).toContain('bridge');
    expect(auxiliary.args).toContain(
      '/install/data/session-materials/channel-abc-XXXX/session-key.pem:/run/session/session-key.pem:ro',
    );
    expect(agent.args).toContain(networkId);
    expect(agent.args.join(' ')).not.toContain('session-key.pem');

    await handle.start();
    const auxiliaryStart = cli.calls.find((call) => call.args.join(' ') === `start ${auxiliaryId}`)!;
    const agentStart = cli.started.find((started) => started.args.join(' ') === `start --attach ${agentId}`)!;
    expect(auxiliaryStart.seq).toBeLessThan(agentStart.seq);

    await handle.stop('test');
    const agentStop = cli.calls.find((call) => call.args.join(' ') === `stop -t 1 ${agentId}`)!;
    const auxiliaryStop = cli.calls.find((call) => call.args.join(' ') === `stop -t 1 ${auxiliaryId}`)!;
    const networkRemove = cli.calls.find((call) => call.args.join(' ') === `network rm ${networkId}`)!;
    expect(agentStop.seq).toBeLessThan(auxiliaryStop.seq);
    expect(auxiliaryStop.seq).toBeLessThan(networkRemove.seq);
  });

  it('lets Linux auxiliary gateways reach explicitly configured host services', () => {
    expect(auxiliaryNetworkArgs('linux')).toEqual([
      '--network',
      'bridge',
      '--add-host=host.docker.internal:host-gateway',
    ]);
    expect(auxiliaryNetworkArgs('darwin')).toEqual(['--network', 'bridge']);
  });

  it('refuses to invent a missing mount source — Docker would mount a fresh empty directory', async () => {
    vi.mocked(fs.existsSync).mockReturnValueOnce(false);
    await expect(driver().prepare(fixtureSpec())).rejects.toMatchObject({ kind: 'spec-invalid', retryable: false });
    expect(cli.callMatching(/^create /)).toBeUndefined();
  });

  it('retains the mount diagnostic when a source disappears during private network setup', async () => {
    const spec = fixtureSpecWithAux();
    const missing = spec.containers[1].mounts[0].hostPath;
    cli.beforeRun = ([command, action]) => {
      if (command === 'network' && action === 'create') vi.mocked(fs.existsSync).mockReturnValueOnce(false);
    };
    await expect(driver().prepare(spec)).rejects.toMatchObject({
      kind: 'spec-invalid',
      retryable: false,
      detail: `mount source missing: ${missing}`,
    });
    expect(cli.callMatching(/^create /)).toBeUndefined();
    expect(cli.joined().at(-1)).toBe(`network rm ${networkId}`);
  });
});

describe('spec validation', () => {
  it('rejects identity material on the agent container', async () => {
    const spec = fixtureSpec();
    spec.containers[0].mounts.push({
      class: 'identity-material',
      hostPath: '/install/data/session-materials/channel-abc-XXXX/session-key.pem',
      containerPath: '/run/session/session-key.pem',
      mode: 'ro',
      groupScope: 'g1',
    });

    await expect(driver().prepare(spec)).rejects.toMatchObject({ kind: 'denied-by-policy' });
    expect(cli.callMatching(/^create /)).toBeUndefined();
  });

  it('rejects a group-state mount that escapes the group subtree', async () => {
    const spec = fixtureSpec();
    spec.containers[0].mounts.push({
      class: 'group-state',
      hostPath: '/install/data/v2-sessions/g2/s9',
      containerPath: '/workspace/other',
      mode: 'rw',
      groupScope: 'g1',
    });

    await expect(driver().prepare(spec)).rejects.toMatchObject({ kind: 'denied-by-policy' });
  });

  it('rejects an install-surface mount outside the enumerated surface roots', async () => {
    // The state roots nest inside the project root, so a bare prefix check would
    // admit the central DB as a mountable "surface".
    const spec = fixtureSpec();
    spec.containers[0].mounts.push({
      class: 'install-surface',
      hostPath: '/install/data/v2.db',
      containerPath: '/app/v2.db',
      mode: 'ro',
      groupScope: 'g1',
    });

    await expect(driver().prepare(spec)).rejects.toMatchObject({ kind: 'denied-by-policy' });
  });

  it('rejects a secret-shaped env key', async () => {
    const spec = fixtureSpec();
    spec.containers[0].env.ANTHROPIC_API_KEY = 'sk-live';

    await expect(driver().prepare(spec)).rejects.toMatchObject({ kind: 'denied-by-policy' });
  });

  it('rejects a spec with no agent container', async () => {
    const spec = fixtureSpec();
    spec.containers = spec.containers.filter((c) => c.role !== 'agent');

    await expect(driver().prepare(spec)).rejects.toMatchObject({ kind: 'spec-invalid' });
  });
});

describe('failure normalization', () => {
  const cases: Array<[string, string]> = [
    ['manifest unknown', 'image-unavailable'],
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'runtime-unavailable'],
    ['no space left on device', 'resources-exhausted'],
    ['something nobody predicted', 'unknown'],
  ];

  for (const [message, kind] of cases) {
    it(`maps "${message}" to ${kind}`, async () => {
      cli.responses = [
        { match: /^inspect /, throws: new Error('No such object') },
        { match: /^create /, throws: new Error(message) },
      ];
      await expect(driver().prepare(fixtureSpec())).rejects.toMatchObject({ kind });
    });
  }

  it('never lets the raw runtime error cross the seam', async () => {
    cli.responses = [
      { match: /^inspect /, throws: new Error('No such object') },
      { match: /^create /, throws: new Error('/secrets/session-key.pem: permission denied') },
    ];
    await expect(driver().prepare(fixtureSpec())).rejects.toThrow(/^session realization failed: unknown$/);
  });

  it.each([
    ['nanoclaw-v2-agent-one-1700000000000', 'created', true],
    ['another-attempt', 'created', false],
    ['nanoclaw-v2-agent-one-1700000000000', 'running', false],
  ] as const)(
    'after a lost create response only removes this pending allocation (%s, %s)',
    async (lineage, status, owned) => {
      cli.responses = [
        { match: /^create /, throws: new Error('timed out') },
        { match: /^inspect /, output: `spike|g1|s1|agent|${agentId}|${lineage}|${status}` },
      ];
      await expect(driver().prepare(fixtureSpec())).rejects.toThrow();
      expect(cli.joined().filter((call) => call.startsWith('rm '))).toEqual(owned ? [`rm ${agentId}`] : []);
    },
  );

  it('releases all acquired resources after an agent create failure', async () => {
    cli.responses.unshift({ match: /^create --rm --name ncl-spike-s1 /, throws: new Error('boom') });
    await expect(driver().prepare(fixtureSpecWithAux())).rejects.toThrow();
    expect(cli.joined().slice(-2)).toEqual([`rm --force ${auxiliaryId}`, `network rm ${networkId}`]);
  });

  it.each([
    ['spike|g1|s1|session-network', 'nanoclaw-v2-agent-one-1700000000000', 0, true],
    ['spike|g1|s1|session-network', 'another-attempt', 0, false],
    ['spike|g1|s1|session-network', 'nanoclaw-v2-agent-one-1700000000000', 1, false],
    ['spike|g1|s2|session-network', 'nanoclaw-v2-agent-one-1700000000000', 0, false],
    ['spike|g1|s1|gateway', 'nanoclaw-v2-agent-one-1700000000000', 0, false],
  ] as const)(
    'recovers only the empty network from a lost create (%s, %s, %d)',
    async (labels, lineage, count, owned) => {
      cli.responses.unshift(
        { match: /^network create /, throws: 'timed out', once: true },
        { match: /^network inspect /, output: `${labels}|${networkId}|${lineage}|${count}` },
      );
      const runtime = driver();
      await expect(runtime.prepare(fixtureSpecWithAux())).rejects.toThrow();
      expect(cli.joined().filter((call) => call.startsWith('network rm '))).toEqual(
        owned ? [`network rm ${networkId}`] : [],
      );
      if (owned) await expect(runtime.prepare(fixtureSpecWithAux())).resolves.toMatchObject({ name: 'ncl-spike-s1' });
    },
  );

  it('rechecks a lost allocation before the next wake if the daemon went offline', async () => {
    const previous = fixtureSpecWithAux();
    const next = fixtureSpecWithAux({ labels: { 'nanoclaw-container-name': 'new-attempt' } });
    cli.responses.unshift(
      { match: /^network create /, throws: 'timed out', once: true },
      { match: /^network inspect /, throws: 'Cannot connect to the Docker daemon', once: true },
      {
        match: /^network inspect /,
        output: `spike|g1|s1|session-network|${networkId}|${previous.labels['nanoclaw-container-name']}|0`,
      },
    );
    const runtime = driver();
    await expect(runtime.prepare(previous)).rejects.toThrow();
    await runtime.prepare(next);
    expect(cli.joined().filter((call) => /^network (create|rm) /.test(call))).toEqual([
      expect.stringMatching(/^network create /),
      `network rm ${networkId}`,
      expect.stringMatching(/^network create /),
    ]);
  });

  it.each(['missing gateway', 'failed create'])(
    'retries an interrupted network removal before replacement after a %s',
    async (failure) => {
      cli.responses.unshift({ match: /^network rm /, throws: 'Cannot connect to the Docker daemon', once: true });
      if (failure === 'missing gateway') {
        cli.responses.unshift(
          { match: /^inspect /, output: `spike|g1|s1|agent|${agentId}`, once: true },
          { match: /^ps -a/, output: `ncl-spike-s1|running|g1|s1|agent|${agentId}` },
          { match: /^network inspect /, output: `${networkId}|${agentId}` },
        );
      } else {
        cli.responses.unshift({ match: /^create /, throws: 'Cannot connect to the Docker daemon', once: true });
      }
      const runtime = driver();
      await expect(runtime.prepare(fixtureSpecWithAux())).rejects.toThrow();
      const attempts = () => cli.joined().filter((call) => call === `network rm ${networkId}`);
      expect(attempts()).toHaveLength(1);
      cli.beforeRun = ([cmd, action]) => {
        if (cmd === 'network' && action === 'create' && attempts().length < 2)
          throw new Error('network already exists');
      };
      await expect(runtime.prepare(fixtureSpecWithAux())).resolves.toMatchObject({ name: 'ncl-spike-s1' });
      expect(attempts()).toHaveLength(2);
    },
  );
});

describe('lifecycle', () => {
  it('lets timers run during a 500 ms create and stop', async () => {
    const node = realCli(process.execPath);
    const progress: string[] = [];
    cli.beforeRun = async ([command]) => {
      if (command !== 'create' && command !== 'stop') return;
      setTimeout(() => progress.push(`during ${command}`), 1);
      await node.run(['-e', 'setTimeout(() => {}, 500)']);
      progress.push(`finished ${command}`);
    };
    const handle = await driver().prepare(fixtureSpec());
    await handle.stop('test');
    expect(progress).toEqual(['during create', 'finished create', 'during stop', 'finished stop']);
    expect(cli.joined()).toContain(`stop -t 1 ${agentId}`);
  });

  it('coalesces concurrent starts while an auxiliary is starting', async () => {
    const handle = await driver().prepare(fixtureSpecWithAux());
    await Promise.all([handle.start(), handle.start()]);
    expect(cli.joined().filter((call) => call.startsWith('start '))).toHaveLength(1);
    expect(cli.started).toHaveLength(1);
  });

  it('waits for an in-flight auxiliary start and suppresses agent launch after stop', async () => {
    const handle = await driver().prepare(fixtureSpecWithAux());
    let finish!: () => void;
    const barrier = new Promise<void>((resolve) => {
      finish = resolve;
    });
    cli.beforeRun = ([command]) => (command === 'start' ? barrier : undefined);
    const starting = handle.start();
    await Promise.resolve();
    expect(cli.joined()).toContain(`start ${auxiliaryId}`);
    const stopping = handle.stop('gateway-unavailable');
    await Promise.resolve();
    expect(cli.callMatching(/^stop /)).toBeUndefined();
    finish();
    await expect(starting).rejects.toThrow();
    await stopping;
    expect(cli.started).toHaveLength(0);
    expect(cli.joined()).toContain(`rm --force ${auxiliaryId}`);
    await expect(handle.start()).rejects.toThrow();
    expect(cli.started).toHaveLength(0);
  });

  /** The hub delivers a tick after the runtime's event: it re-reads truth first. */
  async function settled(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }

  it('supervises via start --attach and the hub reports the exit code once', async () => {
    // onTerminal is hub sugar over the driver-level stream (r2): the attach
    // exit rides watchSessions, and the wrapper — not this driver — owns
    // at-most-once delivery.
    const handle = await withSessionEvents(driver()).prepare(fixtureSpec());
    const terminal = vi.fn();
    handle.onTerminal(terminal);
    await handle.start();

    const started = cli.started.at(-1)!;
    expect(started.args).toEqual(['start', '--attach', agentId]);

    started.proc.emitExit(3);
    started.proc.emitExit(3);
    await settled();

    expect(terminal).toHaveBeenCalledExactlyOnceWith({ kind: 'started-then-died', retryable: false, exitCode: 3 });
  });

  it('surfaces the stderr tail at warn when the container exits non-zero', async () => {
    // A container that dies at boot (unknown provider, missing binary, bad
    // config) explains itself only on stderr, which logs at debug.
    const handle = await driver().prepare(fixtureSpec());
    await handle.start();

    const proc = cli.started.at(-1)!.proc;
    proc.emitStderr('Unknown provider: mock. Registered: claude');
    proc.emitExit(1);

    expect(log.warn).toHaveBeenCalledWith(
      'Container exited non-zero',
      expect.objectContaining({ stderrTail: ['Unknown provider: mock. Registered: claude'] }),
    );
  });

  it('does not report a terminal event for a stop the host asked for', async () => {
    // The driver emits the end it observed (no intent filtering, r3); the
    // hub saw stop() through the wrapped handle and suppresses delivery.
    const handle = await withSessionEvents(driver()).prepare(fixtureSpec());
    const terminal = vi.fn();
    handle.onTerminal(terminal);
    await handle.start();

    await handle.stop('host-shutdown');
    cli.started.at(-1)!.proc.emitExit(137);
    await settled();

    expect(terminal).not.toHaveBeenCalled();
  });

  it('stops with the spec grace and then force-removes', async () => {
    const handle = await driver().prepare(fixtureSpec());
    await handle.start();
    await handle.stop('sweep-kill');

    expect(cli.joined()).toContain(`stop -t 1 ${agentId}`);
    expect(cli.joined()).toContain(`rm --force ${agentId}`);
    expect(cli.joined().some((call) => call.startsWith('inspect --type container'))).toBe(false);
  });

  describe('removal racing Docker auto-removal', () => {
    const inProgress = new Error(
      'Error response from daemon: removal of container ncl-spike-s1 is already in progress',
    );
    const noSuchContainer = new Error('Error response from daemon: No such container: ncl-spike-s1');
    const probeCount = () => cli.joined().filter((call) => call.startsWith('inspect --type container')).length;
    const commandCount = (prefix: string) => cli.joined().filter((call) => call === prefix).length;

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('treats an auto-removal still in flight as removed', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];

      const stopped = handle.stop('sweep-kill');
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(stopped).resolves.toBeUndefined();
      expect(probeCount()).toBe(2);
    });

    it('still fails when the container never goes away', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];

      const stopped = handle.stop('sweep-kill');
      const assertion = expect(stopped).rejects.toMatchObject({ kind: 'unknown' });
      await vi.advanceTimersByTimeAsync(16_000);

      await assertion;
    });

    it('reports a daemon outage without polling', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        {
          match: /^inspect --type container/,
          throws: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
        },
      ];

      const stopped = handle.stop('sweep-kill');
      const assertion = expect(stopped).rejects.toMatchObject({ kind: 'runtime-unavailable' });
      await vi.advanceTimersByTimeAsync(10_000);

      await assertion;
      expect(probeCount()).toBe(1);
    });

    it('shares one teardown between concurrent stops', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];

      const first = handle.stop('sweep-kill');
      const second = handle.stop('host-shutdown');
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
      expect(commandCount(`stop -t 1 ${agentId}`)).toBe(1);
      expect(commandCount(`rm --force ${agentId}`)).toBe(1);
    });

    it('retries teardown after a failed stop', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];

      const failed = handle.stop('sweep-kill');
      const assertion = expect(failed).rejects.toMatchObject({ kind: 'unknown' });
      await vi.advanceTimersByTimeAsync(16_000);
      await assertion;

      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];
      await expect(handle.stop('sweep-kill')).resolves.toBeUndefined();
      expect(commandCount(`rm --force ${agentId}`)).toBe(2);
    });

    it('probes once without sleeping when rm fails for another reason and the container still exists', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: new Error('Error response from daemon: permission denied') },
        { match: /^inspect --type container/, output: 'running\n' },
      ];

      await expect(handle.stop('sweep-kill')).rejects.toMatchObject({ kind: 'unknown' });
      expect(probeCount()).toBe(1);
    });

    it('treats a failed rm as success when the container is already gone', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: new Error('Error response from daemon: permission denied') },
        { match: /^inspect --type container/, throws: new Error('Error: No such object: ncl-spike-s1') },
      ];

      await expect(handle.stop('sweep-kill')).resolves.toBeUndefined();
      expect(cli.joined()).toContain(`inspect --type container --format {{.State.Status}} ${agentId}`);
    });

    it('retries rm once the container stops reporting removing', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress, once: true },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, output: 'dead\n', once: true },
      ];

      const stopped = handle.stop('sweep-kill');
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(stopped).resolves.toBeUndefined();
      expect(commandCount(`rm --force ${agentId}`)).toBe(2);
    });

    it('waits through a long removal until the container disappears', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      const startedAt = Date.now();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];
      let settled = false;
      const stopped = handle.stop('sweep-kill');
      stopped.then(
        () => (settled = true),
        () => (settled = true),
      );

      await vi.advanceTimersByTimeAsync(8_000);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(8_000);
      expect(settled).toBe(false);
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(stopped).resolves.toBeUndefined();
    });

    it('gives up at exactly the wait budget, not a delay later', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];

      let settled = false;
      const stopped = handle.stop('sweep-kill');
      const assertion = expect(stopped).rejects.toMatchObject({ kind: 'unknown' });
      stopped.then(
        () => (settled = true),
        () => (settled = true),
      );

      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await assertion;
    });

    it('probes once more at the wait budget after the final clamped sleep', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];

      let settled = false;
      const stopped = handle.stop('sweep-kill');
      stopped.then(
        () => (settled = true),
        () => (settled = true),
      );

      // The last probe before the final 600ms sleep runs at 14_400ms.
      await vi.advanceTimersByTimeAsync(14_400);
      expect(settled).toBe(false);
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];
      await vi.advanceTimersByTimeAsync(599);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(stopped).resolves.toBeUndefined();
    });

    it('counts Docker call latency against the wait budget', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, output: 'removing\n' },
      ];
      // Every probe takes 1s of wall time. `vi.setSystemTime` moves Date but not performance.now, so advance the fake clock.
      cli.beforeRun = (args) => {
        if (args[0] === 'inspect') vi.advanceTimersByTime(1_000);
      };

      const stopped = handle.stop('sweep-kill');
      const assertion = expect(stopped).rejects.toMatchObject({ kind: 'unknown' });
      await vi.advanceTimersByTimeAsync(40_000);
      await assertion;

      // Sleeps alone would allow 18 probes (~33s with 1s probes); counting probe time stops it near 15s.
      // Each timeout is the budget left when the probe starts, and the last one is the 1s floor.
      const probes = cli.calls.filter((call) => call.args[0] === 'inspect' && call.args[1] === '--type');
      expect(probes.map((probe) => probe.timeoutMs)).toEqual([
        15_000, 13_800, 12_400, 10_600, 8_600, 6_600, 4_600, 2_600, 1_000,
      ]);
    });

    it('gives the retry rm the budget left after a probe that finds the container not removing', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress, once: true },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, output: 'removing\n', once: true },
        { match: /^inspect --type container/, output: 'exited\n', once: true },
      ];
      cli.beforeRun = (args) => {
        if (args[0] === 'inspect') vi.advanceTimersByTime(1_000);
      };

      const stopped = handle.stop('sweep-kill');
      const assertion = expect(stopped).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(40_000);
      await assertion;

      // Timeline: probes start at 0s, 1.2s, 2.6s and 4.4s (each takes 1s, sleeps are 200, 400, 800ms).
      // The fourth probe returns 'exited' at 5.4s, so the retry rm gets 15_000 - 5_400 = 9_600 ms.
      const rmCalls = cli.calls.filter((call) => call.args[0] === 'rm');
      const initialRm = rmCalls.find((call) => call.timeoutMs === undefined);
      const retryRm = rmCalls.find((call) => call.timeoutMs !== undefined);
      expect(initialRm).toBeDefined();
      expect(retryRm?.timeoutMs).toBe(9_600);
      expect(retryRm!.timeoutMs!).toBeGreaterThanOrEqual(1_000);
    });

    describe('step memory across stops', () => {
      const networkInUse = new Error(
        'Error response from daemon: error while removing network: network ncl-spike-s1-net has active endpoints',
      );

      it('retries only the network step after a network removal failure', async () => {
        const handle = await driver().prepare(fixtureSpecWithAux());
        await handle.start();
        cli.responses = [{ match: /^network rm /, throws: networkInUse, once: true }];

        await expect(handle.stop('sweep-kill')).rejects.toMatchObject({ kind: 'unknown' });
        const stopsAfterFirst = cli.joined().filter((call) => call.startsWith('stop -t ')).length;
        const removalsAfterFirst = cli.joined().filter((call) => call.startsWith('rm --force ')).length;
        expect(stopsAfterFirst).toBe(2);
        expect(removalsAfterFirst).toBe(2);

        await expect(handle.stop('sweep-kill')).resolves.toBeUndefined();
        expect(cli.started.at(-1)?.proc.killed).toBe(true);
        const networkRemovals = cli.joined().filter((call) => call.startsWith('network rm '));
        expect(networkRemovals).toHaveLength(2);
        expect(cli.joined().filter((call) => call.startsWith('stop -t '))).toHaveLength(stopsAfterFirst);
        expect(cli.joined().filter((call) => call.startsWith('rm --force '))).toHaveLength(removalsAfterFirst);

        await expect(handle.stop('finish')).resolves.toBeUndefined();
        expect(cli.joined().filter((call) => call.startsWith('network rm '))).toHaveLength(2);
      });

      it.each([
        'Error response from daemon: network ncl-spike-s1-net not found',
        'Error: No such network: ncl-spike-s1-net',
      ])('treats a network that is already gone as removed (%s)', async (message) => {
        const handle = await driver().prepare(fixtureSpecWithAux());
        await handle.start();
        cli.responses = [{ match: /^network rm /, throws: new Error(message) }];

        await expect(handle.stop('sweep-kill')).resolves.toBeUndefined();
      });

      it('a stop through an independently built handle never touches a same-name successor', async () => {
        const d = driver();
        const original = await d.prepare(fixtureSpec());
        cli.responses = [{ match: /^ps -a/, output: `ncl-spike-s1|running|g1|s1|agent|${agentId}\n` }];
        const [snapshot] = await d.listSessions('spike');
        await original.stop('finished');
        const successorId = 'd'.repeat(64);
        cli.responses = [
          { match: /^create /, output: successorId },
          { match: /^inspect /, throws: 'No such object' },
        ];
        const successor = await d.prepare(fixtureSpec());
        expect(successor.name).toBe(snapshot.handle.name);
        const before = cli.calls.length;
        await snapshot.handle.stop('late');
        expect(cli.joined().slice(before)).toEqual([`stop -t 1 ${agentId}`, `rm --force ${agentId}`]);
      });

      it('finishes agent teardown and retries private-network identification before removing the last endpoint', async () => {
        cli.responses = [
          {
            match: /^ps -a/,
            output: `ncl-spike-s1|running|g1|s1|agent|${agentId}\nncl-spike-s1-egress-proxy|running|g1|s1|egress-proxy|${auxiliaryId}`,
          },
          { match: /^network inspect /, throws: 'Cannot connect to the Docker daemon', once: true },
          { match: /^network inspect /, output: `${networkId}|${auxiliaryId}` },
        ];
        const [{ handle }] = await driver().listSessions('spike');
        await expect(handle.stop('test')).rejects.toMatchObject({ kind: 'runtime-unavailable' });
        expect(cli.joined().filter((call) => call.startsWith('rm '))).toEqual([`rm --force ${agentId}`]);
        await handle.stop('retry');
        expect(cli.joined().filter((call) => call.startsWith('rm '))).toEqual([
          `rm --force ${agentId}`,
          `rm --force ${auxiliaryId}`,
        ]);
        expect(cli.joined().at(-1)).toBe(`network rm ${networkId}`);
      });

      it('leaves a replacement private network that belongs to a new pair of containers', async () => {
        cli.responses = [
          {
            match: /^ps -a/,
            output: `ncl-spike-s1|running|g1|s1|agent|${agentId}\nncl-spike-s1-egress-proxy|running|g1|s1|egress-proxy|${auxiliaryId}`,
          },
          { match: /^network inspect /, output: `${networkId}|${'d'.repeat(64)} ${'e'.repeat(64)}` },
        ];
        const [{ handle }] = await driver().listSessions('spike');
        await handle.stop('late');
        expect(cli.callMatching(/^network rm /)).toBeUndefined();
      });

      it('kills a still-running attach process on a later stop', async () => {
        const handle = await driver().prepare(fixtureSpec());
        await handle.start();
        const proc = cli.started.at(-1)!.proc;

        await handle.stop('sweep-kill');
        expect(proc.killed).toBe(false);
        await handle.stop('finish');
        expect(proc.killed).toBe(true);
      });

      it('logs the reason of every stop call, joined or not', async () => {
        const handle = await driver().prepare(fixtureSpec());
        await handle.start();
        vi.mocked(log.info).mockClear();

        const first = handle.stop('sweep-kill');
        const joined = handle.stop('host-shutdown');
        await Promise.all([first, joined]);
        await handle.stop('finish');

        expect(log.info).toHaveBeenCalledWith('Stopping session container', {
          containerName: 'ncl-spike-s1',
          reason: 'sweep-kill',
        });
        expect(log.info).toHaveBeenCalledWith('Stopping session container', {
          containerName: 'ncl-spike-s1',
          reason: 'host-shutdown',
          joined: true,
        });
        expect(log.info).toHaveBeenCalledWith('Stopping session container', {
          containerName: 'ncl-spike-s1',
          reason: 'finish',
        });
      });
    });

    it('probes by exact container ID, never by filter', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: inProgress },
        { match: /^inspect --type container/, throws: noSuchContainer },
      ];

      await handle.stop('sweep-kill');

      const probe = cli.callMatching(/^inspect --type container/)!.args;
      expect(probe.at(-1)).toBe(agentId);
      expect(probe).not.toContain('--filter');
    });
  });

  describe('teardown error logging', () => {
    const busy = 'Error response from daemon: device or resource busy';
    const inProgress = 'Error response from daemon: removal of container ncl-spike-s1 is already in progress';

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The stop throws an unknown failure, and the log names what failed under the same opaqueRef. */
    async function expectLogged(stopped: Promise<void>, resource: Record<string, string>, dockerError: string) {
      const failure = await stopped.catch((error: unknown) => error);
      expect(failure).toMatchObject({ kind: 'unknown', opaqueRef: expect.stringMatching(/^docker-/) });
      expect(log.warn).toHaveBeenCalledWith('Docker teardown failed', {
        ...resource,
        opaqueRef: (failure as { opaqueRef: string }).opaqueRef,
        dockerError,
      });
    }

    it('logs a failed rm of a container that is still there', async () => {
      const handle = await driver().prepare(fixtureSpec());
      cli.responses.unshift(
        { match: /^rm --force a{64}$/, throws: new Error(busy) },
        { match: /^inspect --type container /, output: 'running' },
      );

      await expectLogged(handle.stop('absolute-ceiling'), { containerName: 'ncl-spike-s1' }, busy);
    });

    it('logs a failed existence probe', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      const deadline = 'Error response from daemon: context deadline exceeded';
      cli.responses = [
        { match: /^rm /, throws: new Error(busy) },
        { match: /^inspect --type container /, throws: new Error(deadline) },
      ];

      await expectLogged(handle.stop('sweep-kill'), { containerName: 'ncl-spike-s1' }, deadline);
    });

    it('logs a retried rm that fails for another reason', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: new Error(inProgress), once: true },
        { match: /^rm /, throws: new Error(busy) },
        { match: /^inspect --type container /, output: 'dead\n' },
      ];

      await expectLogged(handle.stop('sweep-kill'), { containerName: 'ncl-spike-s1' }, busy);
    });

    it('logs a removal that outlasts the wait budget', async () => {
      const handle = await driver().prepare(fixtureSpec());
      await handle.start();
      cli.responses = [
        { match: /^rm /, throws: new Error(inProgress) },
        { match: /^inspect --type container /, output: 'removing\n' },
      ];

      const logged = expectLogged(handle.stop('sweep-kill'), { containerName: 'ncl-spike-s1' }, inProgress);
      await vi.advanceTimersByTimeAsync(16_000);
      await logged;
    });

    it('names the auxiliary container whose removal failed', async () => {
      const handle = await driver().prepare(fixtureSpecWithAux());
      await handle.start();
      cli.responses = [
        { match: /^rm --force b{64}$/, throws: new Error(busy) },
        { match: /^inspect --type container .* b{64}$/, output: 'running\n' },
      ];

      await expectLogged(handle.stop('sweep-kill'), { containerName: 'ncl-spike-s1-egress-proxy' }, busy);
    });

    it('names the session network when its removal fails', async () => {
      const handle = await driver().prepare(fixtureSpecWithAux());
      await handle.start();
      const inUse =
        'Error response from daemon: error while removing network: network ncl-spike-s1-private has active endpoints';
      cli.responses = [{ match: /^network rm /, throws: new Error(inUse) }];

      await expectLogged(handle.stop('sweep-kill'), { networkName: 'ncl-spike-s1-private' }, inUse);
    });
  });

  it('kills the attach process when docker stop fails, so supervision cannot hang', async () => {
    const handle = await driver().prepare(fixtureSpec());
    await handle.start();
    cli.responses = [{ match: /^stop /, throws: new Error('daemon gone') }];

    await handle.stop('sweep-kill');

    expect(cli.started.at(-1)!.proc.killed).toBe(true);
  });

  it('start is idempotent', async () => {
    const handle = await driver().prepare(fixtureSpec());
    await handle.start();
    await handle.start();
    expect(cli.started).toHaveLength(1);
  });

  it('does not conclude status while the attach channel is alive and unresolved', async () => {
    // The events stream can outrun the attach exit: 'die' lands, the hub
    // truth-reads, and the `--rm` container is already gone — but the attach
    // process holds the only record of HOW it ended. A 'stopped' here would
    // spend the hub's at-most-once terminal delivery without the exit code.
    const handle = await driver().prepare(fixtureSpec());
    await handle.start();

    expect((await handle.status()).phase).toBe('running');

    cli.started.at(-1)!.proc.emitExit(137);
    expect(await handle.status()).toEqual({
      phase: 'failed',
      failure: { kind: 'started-then-died', retryable: false, exitCode: 137 },
    });
  });

  it('reports a dead auxiliary container as a failed session', async () => {
    const handle = await driver().prepare(fixtureSpecWithAux());
    await handle.start();
    cli.responses = [
      { match: /^inspect .* a{64}$/, output: 'running|0' },
      { match: /^inspect .* b{64}$/, output: 'exited|9' },
    ];

    expect(await handle.status()).toEqual({
      phase: 'failed',
      failure: { kind: 'started-then-died', retryable: false, exitCode: 9 },
    });
  });
});

describe('idempotency and adoption', () => {
  it('associates every auxiliary with its full session key using one ps -a', async () => {
    const agents = Array.from({ length: 20 }, (_, i) => {
      const id = (i + 1).toString(16).padStart(64, '0');
      return `agent-${i}|running|group-${i}|s${i % 5}|agent|${id}`;
    });
    const extras = Array.from({ length: 5 }, (_, i) => {
      const id = (i + 21).toString(16).padStart(64, '0');
      return `extra-${i}|running|group-${i}|s${i}|egress-proxy|${id}`;
    });
    cli.responses = [
      {
        match: /^ps -a/,
        output: [...extras, ...agents, `gateway|running|||gateway|${auxiliaryId}`].join('\n'),
      },
    ];
    const snapshots = await driver().listSessions('spike');
    expect(cli.calls).toHaveLength(1);
    expect(cli.calls[0].args).toContain('--no-trunc');
    expect(snapshots).toHaveLength(20);
    for (const [index, { handle }] of snapshots.entries()) {
      const before = cli.calls.length;
      await handle.stop('test');
      const stopped = cli.calls
        .slice(before)
        .filter(({ args }) => args[0] === 'stop')
        .map(({ args }) => args.at(-1));
      const owned = [index + 1, ...(index < 5 ? [index + 21] : [])];
      expect(stopped).toEqual(owned.map((id) => id.toString(16).padStart(64, '0')));
    }
  });

  function conflict(labels = 'spike|g1|s1|agent'): void {
    cli.responses = [
      { match: /^create /, throws: nameConflict, once: true },
      { match: /^inspect .*Config.Labels/, output: `${labels}|${agentId}\n` },
    ];
  }

  it('returns the existing session after a conflict without creating a second one', async () => {
    conflict();
    const handle = await driver().prepare(fixtureSpec());
    expect(handle.name).toBe('ncl-spike-s1');
    expect(cli.calls.map(({ args }) => args[0])).toEqual(['create', 'inspect']);
    expect(handle.execSpec(['true']).argsPlain).toContain(agentId);
  });

  it('can still adopt a bound session after a mount source disappears', async () => {
    conflict();
    vi.mocked(fs.existsSync).mockReturnValueOnce(false);
    const handle = await driver().prepare(fixtureSpec());
    expect(handle.name).toBe('ncl-spike-s1');
    expect(cli.calls.map(({ args }) => args[0])).toEqual(['inspect']);
  });

  it.each([
    { condition: 'is off policy', output: '/ncl-spike-s1|{"bridge":{}}' },
    { condition: 'has unreadable networks', throws: 'Error response from daemon' },
  ])('replaces an existing session that $condition after rechecking the spawn network', async (response) => {
    conflict();
    cli.responses.push({ match: /^inspect .*NetworkSettings.Networks/, ...response });
    const nextNetworkId = 'd'.repeat(64);
    const nextAgentId = 'e'.repeat(64);
    cli.responses.push({ match: /^create /, output: nextAgentId });
    const networkArgsFor = vi
      .fn()
      .mockResolvedValueOnce(['--network', networkId])
      .mockResolvedValueOnce(['--network', nextNetworkId]);
    const handle = await driver({
      networkArgsFor,
      reconcileNetworkAccess: async (_access, networks) => {
        const [container] = await networks();
        return 'bridge' in container.networks ? 'restart' : 'kept';
      },
    }).prepare(fixtureSpec());
    expect(cli.calls.map(({ args }) => args[0])).toEqual(['create', 'inspect', 'inspect', 'rm', 'create']);
    expect(cli.calls[0].args).toContain(networkId);
    expect(cli.calls[2].args.at(-1)).toBe(agentId);
    expect(cli.calls[3].args).toEqual(['rm', '--force', agentId]);
    expect(cli.calls[4].args).toContain(nextNetworkId);
    expect(handle.execSpec(['true']).argsPlain).toContain(nextAgentId);
  });

  it.each([true, false])(
    'reclaims the surviving agent and only its own private network after gateway loss (attached=%s)',
    async (attached) => {
      cli.responses = [
        { match: /^inspect /, output: `spike|g1|s1|agent|${agentId}`, once: true },
        { match: /^inspect /, throws: 'No such object' },
        { match: /^ps -a/, output: `ncl-spike-s1|running|g1|s1|agent|${agentId}` },
        { match: /^network inspect /, output: `${networkId}|${attached ? agentId : 'e'.repeat(64)}` },
      ];
      const runtime = driver();
      await expect(runtime.prepare(fixtureSpecWithAux())).rejects.toMatchObject({
        kind: 'runtime-unavailable',
        retryable: true,
      });
      expect(cli.started).toHaveLength(0);
      expect(cli.joined()).toContain(`rm --force ${agentId}`);
      expect(cli.joined().includes(`network rm ${networkId}`)).toBe(attached);
      if (attached) {
        expect(cli.joined().at(-1)).toBe(`network rm ${networkId}`);
        await expect(runtime.prepare(fixtureSpecWithAux())).resolves.toMatchObject({ name: 'ncl-spike-s1' });
      }
    },
  );

  it('reuses an existing session the network policy keeps', async () => {
    conflict();
    const reconcile = vi.fn(async () => 'kept' as const);
    await driver({ reconcileNetworkAccess: reconcile }).prepare(fixtureSpec());
    expect(reconcile).toHaveBeenCalledOnce();
    expect(cli.calls.map(({ args }) => args[0])).toEqual(['create', 'inspect']);
  });

  it.each(['other-install|g9|s1|agent', 'spike|g1|s1|proxy'])(
    'leaves a foreign name collision untouched (%s)',
    async (labels) => {
      conflict(labels);
      await expect(driver().prepare(fixtureSpec())).rejects.toMatchObject({ kind: 'unknown', retryable: false });
      expect(cli.calls.map(({ args }) => args[0])).toEqual(['create', 'inspect']);
      expect(log.warn).toHaveBeenCalledWith(
        'Container name collision: existing container is not this session',
        expect.objectContaining({ containerName: 'ncl-spike-s1' }),
      );
    },
  );

  it('scopes the container name by install, truncating-then-hashing over-length identities', async () => {
    // Two peer installs holding the same session id must never alias one
    // runtime object; distinct keys sharing a truncated prefix must not either.
    const longA = fixtureSpec({ key: { installSlug: 'x'.repeat(60), agentGroupId: 'g1', sessionId: 'same' } });
    const longB = fixtureSpec({ key: { installSlug: 'x'.repeat(61), agentGroupId: 'g1', sessionId: 'same' } });
    await driver().prepare(longA);
    const first = createArgs()[3];
    cli = new FakeCli('docker');
    cli.responses = [{ match: /^inspect /, throws: new Error('No such object') }];
    await driver().prepare(longB);
    const second = createArgs()[3];

    expect(first).not.toBe(second);
    expect(first.length).toBeLessThanOrEqual(52); // 'ncl-' + 48
    expect(second.length).toBeLessThanOrEqual(52);
  });

  it('rebuilds handles from labels alone, filtered to this install and sessions', async () => {
    cli.responses = [
      {
        match: /^ps -a/,
        output: `ncl-spike-s1|running|g1|s1|agent|${'a'.repeat(64)}\nncl-spike-s2|running|g2|s2|agent|${'b'.repeat(64)}\n`,
      },
    ];

    const snapshots = await driver().listSessions('spike');

    const psArgs = cli.callMatching(/^ps -a/)!.args.join(' ');
    // Scoped by install label so a crash-looping peer install cannot reap our
    // containers, and we cannot reap theirs.
    expect(psArgs).toContain(`label=${LABELS.install}=spike`);
    expect(psArgs).toContain(`label=${LABELS.session}`);
    expect(psArgs).toContain(`{{.Label "${LABELS.role}"}}`);
    expect(snapshots.map((s) => s.handle.key)).toEqual([
      { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's1' },
      { installSlug: 'spike', agentGroupId: 'g2', sessionId: 's2' },
    ]);
  });

  it('phases the listing itself: exited is a corpse, created is not', async () => {
    // `ps -a` sees exited and created containers; the `{{.State}}` column is
    // what lets adoption tell them apart without a status() per handle. A
    // 'created' container is a prepared-not-started incarnation — calling it
    // terminal would have adoption tear down freshly-prepared sessions.
    cli.responses = [
      {
        match: /^ps -a/,
        output: `ncl-spike-s1|exited|g1|s1|agent|${'a'.repeat(64)}\nncl-spike-s2|created|g2|s2|agent|${'b'.repeat(64)}\nncl-spike-s3|running|g3|s3|agent|${'c'.repeat(64)}\n`,
      },
    ];

    const snapshots = await driver().listSessions('spike');

    expect(snapshots.map((s) => [s.handle.key.sessionId, s.phase])).toEqual([
      ['s1', 'terminal'],
      ['s2', 'starting'],
      ['s3', 'running'],
    ]);
  });

  it('stops pre-seam containers but preserves a gateway-owned role', async () => {
    // Containers spawned before the seam cannot be adopted (no session label to
    // rebuild a handle from) and cannot be matched to a session — left running
    // they would race a freshly-named replacement for the same session
    // directory. The old cleanupOrphans() stopped them on every start; this is
    // that behavior, scoped to exactly the containers adoption cannot claim.
    cli.responses = [
      {
        match: /^ps --no-trunc --filter/,
        output: `nanoclaw-v2-agent-one-1700000000000|||${'e'.repeat(64)}\nnanoclaw-gateway||gateway|${'f'.repeat(64)}\nncl-spike-s1|s1|agent|${agentId}\nbare-proxy||proxy|${auxiliaryId}\n`,
      },
    ];

    await driver().reapResidue('spike');

    expect(cli.joined()).toContain(`rm --force ${'e'.repeat(64)}`);
    // Only GATEWAY_ROLE is spared: the running pass matches the exited pass.
    expect(cli.joined()).toContain(`rm --force ${auxiliaryId}`);
    expect(cli.joined().some((c) => c === `rm --force ${'f'.repeat(64)}`)).toBe(false);
    expect(cli.joined().some((c) => c === `rm --force ${agentId}`)).toBe(false);
  });

  it('removes exited session residue but keeps a stopped gateway-owned container', async () => {
    // Removing the gateway leaves nothing to recreate it; every later spawn
    // would fail until the gateway's setup is re-run.
    cli.responses = [
      {
        match: /^ps -a/,
        output: `ncl-spike-s1-aux|s1|mcp|${agentId}\ngateway-spike||gateway|${'f'.repeat(64)}\nold-residue|||${'e'.repeat(64)}\nbare-proxy||proxy|${auxiliaryId}\n`,
      },
    ];

    await driver().reapResidue('spike');

    expect(cli.joined()).toContain(`rm --force ${agentId}`);
    expect(cli.joined()).toContain(`rm --force ${'e'.repeat(64)}`);
    expect(cli.joined()).toContain(`rm --force ${auxiliaryId}`);
    expect(cli.joined().some((c) => c === `rm --force ${'f'.repeat(64)}`)).toBe(false);
  });

  it('reaps install-owned networks whose containers are gone', async () => {
    cli.responses = [
      { match: /^network ls/, output: `nc-spike-a-session|${networkId}\nnc-spike-a-uplink|${'d'.repeat(64)}\n` },
    ];

    await driver().reapResidue('spike');

    expect(cli.joined()).toContain(`network rm ${networkId}`);
    expect(cli.joined()).toContain(`network rm ${'d'.repeat(64)}`);
    expect(log.info).toHaveBeenCalledWith('Removed orphaned networks', expect.objectContaining({ count: 2 }));
  });

  it('refuses a network name it did not shape', async () => {
    cli.responses = [{ match: /^network ls/, output: `network$(id)|${networkId}\n` }];

    await driver().reapResidue('spike');

    expect(cli.joined().some((c) => c.startsWith('network rm'))).toBe(false);
  });
});

describe('watchSessions', () => {
  function dieEvent(sessionId: string, action = 'die', role = 'agent'): string {
    return JSON.stringify({
      status: action,
      Type: 'container',
      Action: action,
      Actor: {
        ID: 'abc123',
        Attributes: {
          name: `ncl-${sessionId}`,
          [LABELS.install]: 'spike',
          [LABELS.group]: 'g1',
          [LABELS.session]: sessionId,
          [LABELS.role]: role,
        },
      },
    });
  }

  it('is ONE lazy driver-level `docker events` subscription per install, shared by every subscriber', async () => {
    const d = driver();
    expect(cli.started.filter((s) => s.args[0] === 'events')).toHaveLength(0); // lazy

    const seen: SessionEvent[] = [];
    d.watchSessions('spike', (e) => seen.push(e));
    d.watchSessions('spike', () => {});

    // One subscription for the whole install — never a per-session process.
    const events = cli.started.filter((s) => s.args[0] === 'events');
    expect(events).toHaveLength(1);
    const argv = events[0].args.join(' ');
    expect(argv).toContain(`label=${LABELS.install}=spike`);
    expect(argv).not.toContain(`label=${LABELS.role}=agent`);
  });

  it('emits terminal hints keyed from the labels the event carries', async () => {
    const d = driver();
    const seen: SessionEvent[] = [];
    d.watchSessions('spike', (e) => seen.push(e));

    const proc = cli.started.find((s) => s.args[0] === 'events')!.proc;
    proc.emitStdout(`${dieEvent('s1')}\n${dieEvent('s2', 'start')}\n${dieEvent('s3', 'die', 'egress-proxy')}\n`);

    expect(seen).toEqual([
      { key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's1' }, kind: 'terminal' },
      { key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's2' }, kind: 'phase' },
      { key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's3' }, kind: 'terminal' },
    ]);
  });

  it('stop() unsubscribes one listener without tearing down the shared stream', async () => {
    const d = driver();
    const seen: SessionEvent[] = [];
    const kept: SessionEvent[] = [];
    const watch = d.watchSessions('spike', (e) => seen.push(e));
    d.watchSessions('spike', (e) => kept.push(e));

    watch.stop();
    cli.started.find((s) => s.args[0] === 'events')!.proc.emitStdout(`${dieEvent('s1')}\n`);

    expect(seen).toHaveLength(0);
    expect(kept).toHaveLength(1);
  });

  it('reconnects with bounded backoff when the subscription process dies', async () => {
    vi.useFakeTimers();
    try {
      const d = driver();
      const seen: SessionEvent[] = [];
      d.watchSessions('spike', (e) => seen.push(e));

      cli.started.find((s) => s.args[0] === 'events')!.proc.emitExit(1);
      await vi.advanceTimersByTimeAsync(1_000);

      const procs = cli.started.filter((s) => s.args[0] === 'events');
      expect(procs).toHaveLength(2);
      // The reconnected stream serves the same subscribers: supervision has no gap.
      procs.at(-1)!.proc.emitStdout(`${dieEvent('s1')}\n`);
      expect(seen).toEqual([{ key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's1' }, kind: 'terminal' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the gap on reconnect: corpses and vanished known keys get synthetic terminal hints', async () => {
    // A terminal that happens while the subscription is down was never emitted,
    // and the fresh `docker events` stream starts from now. For an adopted
    // session the stream is the ONLY terminal source (no attach backstop), so
    // an unreconciled gap would leave it 'active' forever.
    vi.useFakeTimers();
    try {
      const d = driver();
      // Two keys the driver knows: during the gap s1 dies and `--rm` removes
      // it (absent from the re-list); s2 dies and sits exited (a corpse).
      cli.responses = [
        {
          match: /^ps -a/,
          output: `ncl-spike-s1|running|g1|s1|agent|${'a'.repeat(64)}\nncl-spike-s2|running|g1|s2|agent|${'b'.repeat(64)}\n`,
        },
      ];
      await d.listSessions('spike');

      const seen: SessionEvent[] = [];
      d.watchSessions('spike', (e) => seen.push(e));
      expect(seen).toEqual([]); // the first connect is not a gap — nothing to replay

      cli.responses = [{ match: /^ps -a/, output: `ncl-spike-s2|exited|g1|s2|agent|${'b'.repeat(64)}\n` }];
      cli.started.find((s) => s.args[0] === 'events')!.proc.emitExit(1);
      await vi.advanceTimersByTimeAsync(1_000);

      // Hints, not transitions: the hub still truth-reads each one.
      expect(seen).toEqual([
        { key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's2' }, kind: 'terminal' },
        { key: { installSlug: 'spike', agentGroupId: 'g1', sessionId: 's1' }, kind: 'terminal' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hints nothing when the daemon is still down at reconnect — no false terminals', async () => {
    // With the daemon down, inspect cannot tell removed from unreachable, so a
    // synthetic hint could fire a terminal for a live-restored container. The
    // gate is the re-list: if `ps -a` fails, skip — that same dead daemon
    // exits the events process too, and the next reconnect retries.
    vi.useFakeTimers();
    try {
      const d = driver();
      cli.responses = [{ match: /^ps -a/, output: `ncl-spike-s1|running|g1|s1|agent|${'a'.repeat(64)}\n` }];
      await d.listSessions('spike');
      const seen: SessionEvent[] = [];
      d.watchSessions('spike', (e) => seen.push(e));

      cli.responses = [{ match: /^ps -a/, throws: new Error('Cannot connect to the Docker daemon') }];
      cli.started.find((s) => s.args[0] === 'events')!.proc.emitExit(1);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(seen).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('dockerEventToSessionEvent', () => {
  it('drops label-less documents and unknown actions — hints may drop', () => {
    expect(dockerEventToSessionEvent({ Action: 'die', Actor: { Attributes: { name: 'x' } } }, 'spike')).toBeNull();
    expect(
      dockerEventToSessionEvent(
        { Action: 'exec_create: bash', Actor: { Attributes: { [LABELS.group]: 'g1', [LABELS.session]: 's1' } } },
        'spike',
      ),
    ).toBeNull();
    expect(dockerEventToSessionEvent('not an object', 'spike')).toBeNull();
  });
});

describe('ensureDockerRunning', () => {
  it('passes when the daemon answers', async () => {
    await expect(ensureDockerRunning(cli)).resolves.toBeUndefined();
    expect(cli.joined()).toContain('info');
  });

  it('throws a fatal startup error when it does not', async () => {
    cli.responses = [{ match: /^info$/, throws: new Error('Cannot connect to the Docker daemon') }];
    await expect(ensureDockerRunning(cli)).rejects.toThrow('Container runtime is required but failed to start');
    expect(log.error).toHaveBeenCalled();
  });
});

it('refuses a session-container target without its auxiliary before creating containers', async () => {
  const spec = fixtureSpec();
  spec.networkAccess = { endpoint: 'gateway', target: { kind: 'session-container', role: 'egress-sidecar' } };
  await expect(driver().prepare(spec)).rejects.toThrow('must name an auxiliary');
  expect(cli.callMatching(/^create /)).toBeUndefined();
});

it('does not report successful teardown when the Docker daemon refuses removal', async () => {
  const handle = await driver().prepare(fixtureSpec());
  cli.responses.unshift({ match: /^(stop|rm|inspect) /, throws: new Error('Cannot connect to the Docker daemon') });
  await expect(handle.stop('shutdown')).rejects.toMatchObject({ kind: 'runtime-unavailable' });
});
