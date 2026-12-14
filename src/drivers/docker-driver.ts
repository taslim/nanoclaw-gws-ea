/**
 * Docker driver — the permanent OSS/dev realization.
 *
 * Everything an orchestrator-backed driver would get for free (ordering, GC,
 * admission) is done here explicitly, in code. That asymmetry is the point:
 * same spec in, same observable semantics out, different amount of
 * choreography.
 *
 * This file is where `container-runtime.ts`'s helpers and the runtime half of
 * `container-runner.ts` (argv assembly, kill/stop, orphan listing) end up.
 * `container-runner.ts` keeps composition and lifecycle policy only.
 *
 * Network topology note: on Docker the containers of a session do NOT share a
 * network namespace. Auxiliary containers keep the ordinary bridge as their
 * uplink and join one per-session internal network; the agent joins only that
 * internal network. This preserves the gateway-only topology without exposing
 * any runtime flags through the public spec.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';

import type { NetworkAttachment } from '../egress-lockdown.js';
import { log } from '../log.js';

import { realCli, validateRuntimeName, type Cli, type SupervisedProcess } from './cli.js';
import { JsonDocumentStream } from './json-stream.js';
import {
  LABELS,
  isGatewayOwned,
  asFailureError,
  labelsForKey,
  specInvalid,
  validateSpec,
  type ContainerSpec,
  type DriverCapabilities,
  type MountPolicy,
  type NetworkAccessIntent,
  type NetworkReconcile,
  type MountSpec,
  type SessionDriver,
  type SessionEvent,
  type SessionExecSpec,
  type SessionFailure,
  type SessionHandle,
  type SessionKey,
  type SessionPhase,
  type SessionSnapshot,
  type SessionSpec,
  type SessionStatus,
  type SessionWatch,
} from './types.js';

export interface DockerDriverOptions extends MountPolicy {
  cli?: Cli;
  /** Docker network the session's containers attach to, resolved by the overlay. */
  networkArgsFor?: (spec: SessionSpec) => Promise<string[]>;
  /** `attachedNetworks` lists the adopted container's networks, read only when called. */
  reconcileNetworkAccess?: (
    access: NetworkAccessIntent,
    attachedNetworks: (gateway?: string) => Promise<NetworkAttachment[]>,
  ) => Promise<NetworkReconcile>;
}

interface DockerObject {
  name: string;
  id: string;
}

type PreparationCleanup =
  | { kind: 'lost-response'; lineage: string }
  | { kind: 'rollback'; auxiliaries: DockerObject[]; network: DockerObject }
  | { kind: 'missing-auxiliary'; handle: DockerHandle };

function dockerObject(name: string, output: string): DockerObject {
  const id = output.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker did not return a full object ID');
  return { name: validateRuntimeName(name, 'runtime object'), id };
}

/** Watch reconnection: bounded backoff, never give up (see `watchSessions`). */
const WATCH_RECOVERY_BASE_MS = 1_000;
const WATCH_RECOVERY_MAX_MS = 30_000;

/**
 * Docker rejects `docker rm --force` while its own `--rm` auto-removal is still
 * running ("removal of container X is already in progress"). Only that error
 * is waited out: sleep between probes (budget below), then give up.
 * The budget is elapsed time on a monotonic clock, counted from Docker's first
 * "already in progress" reply. Each probe and retry call inside it gets the time
 * left as its timeout, but never under REMOVAL_PROBE_FLOOR_MS (1s), so the probe
 * at the deadline still runs. A Docker that honours timeouts therefore ends the
 * wait at most about two floors past the budget (a last inspect, then one
 * `rm --force`). The first `rm` before that reply keeps the normal CLI timeout,
 * and a Docker process that ignores its timeout signal can still overrun.
 */
const NAME_CONFLICT = /container name .+ is already in use/i;
const REMOVAL_IN_PROGRESS = /removal of container .+ is already in progress/i;
const CONTAINER_NOT_FOUND = /No such (container|object)/i;
const NETWORK_NOT_FOUND = /No such network|network .* not found/i;
const REMOVAL_WAIT_BUDGET_MS = 15_000;
const REMOVAL_WAIT_INTERVALS_MS = [200, 400, 800, 1_000];
/** Minimum timeout for any Docker call inside the removal wait, so the probe at the deadline still runs (`execFile` treats 0 as no timeout). */
const REMOVAL_PROBE_FLOOR_MS = 1_000;

interface InstallWatch {
  subscribers: Set<(event: SessionEvent) => void>;
  attempt: number;
}

export class DockerSessionDriver implements SessionDriver {
  readonly kind = 'docker' as const;
  readonly #cli: Cli;
  readonly #policy: MountPolicy;
  /** One `docker events` subscription per install slug — never per session. */
  readonly #watches = new Map<string, InstallWatch>();
  /**
   * Every key this driver ever handed out (prepare or list), per install.
   * `#reconcileWatchGap` hints these on watch reconnect: a `--rm` container
   * that died while the subscription was down is gone from `ps -a` too, so
   * the re-list alone cannot name it — only this registry can.
   */
  readonly #knownKeys = new Map<string, Map<string, SessionKey>>();
  /** Failed preparations have no supervisor to retry an interrupted cleanup. */
  readonly #pendingCleanup = new Map<string, PreparationCleanup>();

  constructor(private readonly opts: DockerDriverOptions) {
    this.#cli = opts.cli ?? realCli('docker');
    this.#policy = opts;
  }

  capabilities(): DriverCapabilities {
    return {
      isolationTiers: ['container'],
      admissionEnforced: false, // mount pinning is enforced in code, not structurally
      networkPolicy: 'topology',
      encryptedVolumes: false,
      unrealized: [],
      sharedNetworkNamespace: false,
      auxiliaryContainers: true,
      // The daemon this driver shells for sessions is the same one
      // buildAgentGroupImage builds against; rebuild-in-place is real here.
      imageBuild: true,
    };
  }

  async ensureReady(): Promise<void> {
    await ensureDockerRunning(this.#cli);
  }

  async reconcileNetworkAccess(access: NetworkAccessIntent, handle: SessionHandle): Promise<NetworkReconcile | void> {
    if (!(handle instanceof DockerHandle)) throw specInvalid('Docker network check requires a Docker handle');
    return this.opts.reconcileNetworkAccess?.(access, (gateway) =>
      attachedNetworks(this.#cli, handle.agent.id, gateway),
    );
  }

  async prepare(spec: SessionSpec): Promise<SessionHandle> {
    validateSpec(spec, this.#policy, this.capabilities());

    const extra = spec.containers.filter((c) => c.role !== 'agent');
    const agent = spec.containers.find((c) => c.role === 'agent')!;
    const name = validateRuntimeName(agentContainerName(spec), 'container');
    if (extra.length > 0 && spec.networkAccess.target.kind !== 'session-container') {
      throw specInvalid('a session cannot use both a central gateway network and an auxiliary gateway container');
    }
    const target = spec.networkAccess.target;
    if (target.kind === 'session-container' && !extra.some((c) => c.role === target.role)) {
      throw specInvalid('session-container network target must name an auxiliary container');
    }
    this.#remember(spec.key);
    const cleanup = this.#pendingCleanup.get(keyId(spec.key));
    if (cleanup) await this.#cleanup(spec.key, cleanup);

    // Multi-container preparation allocates the network and proxy first. A
    // conflict at that point cannot establish whether the agent already exists.
    if (extra.length) {
      const existing = await this.#existingSession(name, spec);
      if (existing) return existing;
    }
    let networkArgs = extra.length ? [] : ((await this.opts.networkArgsFor?.(spec)) ?? []);
    try {
      for (const container of spec.containers) assertMountSourcesExist(container.mounts);
    } catch (error) {
      // A source deleted after a successful bind must not prevent adoption.
      if (!extra.length) {
        const existing = await this.#existingSession(name, spec);
        if (existing) return existing;
      }
      throw error;
    }

    const auxiliaries: DockerObject[] = [];
    let network: DockerObject | undefined;
    if (extra.length) {
      try {
        network = await this.#createNetwork(spec);
        for (const container of extra) {
          const auxiliaryName = auxiliaryContainerName(spec, container.role);
          const auxiliary = await this.#create(spec, container, auxiliaryName, auxiliaryNetworkArgs());
          auxiliaries.push(auxiliary);
          const alias =
            target.kind === 'session-container' && target.role === container.role
              ? spec.networkAccess.endpoint
              : container.role;
          await this.#cli.run(['network', 'connect', '--alias', alias, network.id, auxiliary.id]);
        }
      } catch (error) {
        if (network) await this.#cleanup(spec.key, { kind: 'rollback', auxiliaries, network }).catch(() => {});
        throw preparationFailure(error);
      }
    }

    for (let attempt = 0; ; attempt++) {
      try {
        if (network) networkArgs = ['--network', network.id];
        const agentObject = await this.#create(spec, agent, name, networkArgs);
        return new DockerHandle(spec.key, agentObject, this.#cli, spec, auxiliaries, network, this.#emit);
      } catch (error) {
        if (!network && attempt === 0 && NAME_CONFLICT.test(errorMessage(error))) {
          const existing = await this.#existingSession(name, spec);
          if (existing) return existing;
          networkArgs = (await this.opts.networkArgsFor?.(spec)) ?? [];
          assertMountSourcesExist(agent.mounts);
          continue;
        }
        if (network) await this.#cleanup(spec.key, { kind: 'rollback', auxiliaries, network }).catch(() => {});
        throw preparationFailure(error);
      }
    }
  }

  async #createNetwork(spec: SessionSpec): Promise<DockerObject> {
    const name = sessionNetworkName(spec);
    try {
      const output = await this.#cli.run([
        'network',
        'create',
        '--internal',
        ...labelArgs(labelsForKey(spec.key, 'session-network', spec.labels)),
        name,
      ]);
      return dockerObject(name, output);
    } catch (error) {
      const lineage = spec.labels['nanoclaw-container-name'];
      if (lineage && !/already exists/i.test(errorMessage(error))) {
        await this.#cleanup(spec.key, { kind: 'lost-response', lineage }).catch(() => {});
      }
      throw error;
    }
  }

  // A timeout can occur after Docker allocated the network. Retry on the
  // next prepare if the daemon cannot yet confirm which allocation survived.
  async #recoverNetwork(key: SessionKey, lineage: string): Promise<void> {
    const name = sessionNetworkName({ key });
    const labels = [LABELS.install, LABELS.group, LABELS.session, LABELS.role].map(
      (label) => `{{index .Labels "${label}"}}`,
    );
    try {
      const result = await this.#cli.run([
        'network',
        'inspect',
        name,
        '--format',
        [...labels, '{{.Id}}', '{{index .Labels "nanoclaw-container-name"}}', '{{len .Containers}}'].join('|'),
      ]);
      const [installSlug, agentGroupId, sessionId, role, id, attempt, endpoints] = result.trim().split('|');
      if (
        keyId({ installSlug, agentGroupId, sessionId }) === keyId(key) &&
        role === 'session-network' &&
        attempt === lineage &&
        endpoints === '0'
      ) {
        await this.#cli.run(['network', 'rm', dockerObject(name, id).id]);
      }
    } catch (error) {
      if (!NETWORK_NOT_FOUND.test(errorMessage(error))) throw normalizeDockerError(error);
    }
  }

  async #create(
    spec: SessionSpec,
    container: ContainerSpec,
    name: string,
    networkArgs: string[],
  ): Promise<DockerObject> {
    if (spec.containers.length > 1) assertMountSourcesExist(container.mounts);
    try {
      return dockerObject(name, await this.#cli.run(containerCreateArgs(spec, container, name, networkArgs)));
    } catch (error) {
      // A timeout can lose the response to a successful create. Reclaim only
      // this attempt's pending allocation. A non-forced rm preserves a
      // container that began running between our inspect and cleanup.
      const lineage = spec.labels['nanoclaw-container-name'];
      if (lineage && !NAME_CONFLICT.test(errorMessage(error))) {
        try {
          const entry = await this.#inspectContainer(name);
          if (
            entry &&
            entry.status === 'created' &&
            entry.lineage === lineage &&
            entry.role === container.role &&
            keyId(entry.key) === keyId(spec.key)
          ) {
            await this.#cli.run(['rm', entry.container.id]);
          }
        } catch {
          /* startup residue cleanup owns an unconfirmed allocation */
        }
      }
      throw error;
    }
  }

  // Preserve the original diagnostic on a failed prepare. If the daemon is
  // unavailable during cleanup, finish it before reusing any of the names.
  async #cleanup(key: SessionKey, cleanup: PreparationCleanup): Promise<void> {
    const id = keyId(key);
    this.#pendingCleanup.set(id, cleanup);
    switch (cleanup.kind) {
      case 'missing-auxiliary':
        await cleanup.handle.stop('missing-auxiliary', 'private');
        break;
      case 'lost-response':
        await this.#recoverNetwork(key, cleanup.lineage);
        break;
      case 'rollback':
        for (const auxiliary of [...cleanup.auxiliaries].reverse()) {
          try {
            await this.#cli.run(['rm', '--force', auxiliary.id]);
          } catch (error) {
            if (!CONTAINER_NOT_FOUND.test(errorMessage(error))) throw normalizeDockerError(error);
          }
        }
        try {
          await this.#cli.run(['network', 'rm', cleanup.network.id]);
        } catch (error) {
          if (!NETWORK_NOT_FOUND.test(errorMessage(error))) throw normalizeDockerError(error);
        }
        break;
    }
    if (this.#pendingCleanup.get(id) === cleanup) this.#pendingCleanup.delete(id);
  }

  async listSessions(installSlug: string): Promise<SessionSnapshot[]> {
    // One snapshot carries phase and role for every session container. Group
    // by the full canonical key; ps may list auxiliaries before their agent.
    const agents: Array<{ key: SessionKey; agent: DockerObject; phase: SessionPhase }> = [];
    const auxiliaries = new Map<string, DockerObject[]>();
    try {
      const out = await this.#cli.run([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        `label=${LABELS.install}=${installSlug}`,
        '--filter',
        `label=${LABELS.session}`,
        '--format',
        `{{.Names}}|{{.State}}|{{.Label "${LABELS.group}"}}|{{.Label "${LABELS.session}"}}|{{.Label "${LABELS.role}"}}|{{.ID}}`,
      ]);
      for (const line of out.trim().split('\n')) {
        const [name, state, agentGroupId, sessionId, role, id] = line.split('|');
        if (!sessionId || !agentGroupId || !role) continue;
        const key: SessionKey = { installSlug, agentGroupId, sessionId };
        const container = dockerObject(name, id);
        if (role === 'agent') {
          agents.push({ key, agent: container, phase: dockerStatePhase(state) });
        } else {
          const index = keyId(key);
          const group = auxiliaries.get(index) ?? [];
          group.push(container);
          auxiliaries.set(index, group);
        }
      }
    } catch (error) {
      throw normalizeDockerError(error);
    }
    return agents.map(({ key, agent, phase }) => {
      this.#remember(key);
      return {
        handle: new DockerHandle(key, agent, this.#cli, null, auxiliaries.get(keyId(key)) ?? [], undefined, this.#emit),
        phase,
      };
    });
  }

  watchSessions(installSlug: string, onEvent: (event: SessionEvent) => void): SessionWatch {
    let watch = this.#watches.get(installSlug);
    if (!watch) {
      // Lazy: the subscription process exists only once someone is listening.
      watch = { subscribers: new Set(), attempt: 0 };
      this.#watches.set(installSlug, watch);
      this.#connectWatch(installSlug, watch);
    }
    watch.subscribers.add(onEvent);
    return {
      stop: () => {
        watch.subscribers.delete(onEvent);
      },
    };
  }

  /**
   * The one driver-level watch: a `docker events` subscription filtered by the
   * install label. Auxiliary ends are session ends too, so every role emits
   * best-effort hints for every observed
   * transition — including ends the host itself requested; intent filtering is
   * the session-events hub's job, not this driver's.
   */
  #connectWatch(installSlug: string, watch: InstallWatch, reconnected = false): void {
    const stream = new JsonDocumentStream();
    const proc = this.#cli.start(
      [
        'events',
        '--filter',
        'type=container',
        '--filter',
        `label=${LABELS.install}=${installSlug}`,
        '--format',
        '{{json .}}',
      ],
      { captureStdout: true },
    );
    proc.onStdout((chunk) => {
      // Data flowing means the subscription is healthy again.
      watch.attempt = 0;
      for (const doc of stream.push(chunk)) {
        const event = dockerEventToSessionEvent(doc, installSlug);
        if (!event) continue;
        for (const subscriber of watch.subscribers) subscriber(event);
      }
    });
    proc.onExit(() => {
      if (this.#watches.get(installSlug) !== watch) return;
      // Bounded backoff, never give up: an unrecovered drop would end
      // supervision for every session of the install at once.
      const delay = Math.min(WATCH_RECOVERY_BASE_MS * 2 ** watch.attempt, WATCH_RECOVERY_MAX_MS);
      watch.attempt += 1;
      const timer = setTimeout(() => this.#connectWatch(installSlug, watch, true), delay);
      timer.unref?.();
    });
    if (reconnected) void this.#reconcileWatchGap(installSlug, watch);
  }

  /**
   * A dropped subscription is a gap: the fresh `docker events` stream starts
   * from now, so a terminal that happened while it was down was never emitted
   * — and for an adopted session the stream is the ONLY terminal source (no
   * attach process backstop). Close the gap with synthetic hints: re-list
   * once, hint every corpse the list shows and every known key it no longer
   * shows (`--rm` already removed it), and let the hub's truth reads sort
   * spurious from real — hints may duplicate, never fire directly. Gated on
   * the re-list succeeding so a daemon that is still down (where inspect
   * cannot tell removed from unreachable) produces no false terminals; that
   * same dead daemon exits the events process too, and the next reconnect
   * retries this.
   */
  async #reconcileWatchGap(installSlug: string, watch: InstallWatch): Promise<void> {
    if (this.#watches.get(installSlug) !== watch) return;
    let snapshots: SessionSnapshot[];
    try {
      snapshots = await this.listSessions(installSlug);
    } catch {
      return;
    }
    const listed = new Set(snapshots.map((s) => keyId(s.handle.key)));
    const gapKeys = snapshots.filter((s) => s.phase === 'terminal').map((s) => s.handle.key);
    for (const [id, key] of this.#knownKeys.get(installSlug) ?? []) {
      if (!listed.has(id)) gapKeys.push(key);
    }
    for (const key of gapKeys) this.#emit({ key, kind: 'terminal' });
  }

  #remember(key: SessionKey): void {
    let known = this.#knownKeys.get(key.installSlug);
    if (!known) {
      known = new Map();
      this.#knownKeys.set(key.installSlug, known);
    }
    known.set(keyId(key), key);
  }

  /** Handle-observed transitions (the `start --attach` exit) ride the same stream. */
  readonly #emit = (event: SessionEvent): void => {
    const watch = this.#watches.get(event.key.installSlug);
    if (!watch) return;
    for (const subscriber of watch.subscribers) subscriber(event);
  };

  async #removeResidue(installSlug: string, kind: 'inactive' | 'pre-seam'): Promise<string[]> {
    const args = ['ps'];
    if (kind === 'inactive') args.push('-a');
    args.push('--no-trunc', '--filter', `label=${LABELS.install}=${installSlug}`);
    if (kind === 'inactive')
      args.push('--filter', 'status=exited', '--filter', 'status=created', '--filter', 'status=dead');
    const out = await this.#cli.run([
      ...args,
      '--format',
      `{{.Names}}|{{.Label "${LABELS.session}"}}|{{.Label "${LABELS.role}"}}|{{.ID}}`,
    ]);
    const stale = out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('|'))
      .filter(([, sessionId, role]) => (kind === 'inactive' || !sessionId) && !isGatewayOwned(sessionId, role))
      .map(([name, , , id]) => dockerObject(name, id));
    for (const { id } of stale) {
      try {
        await this.#cli.run(['rm', '--force', id]);
      } catch {
        /* already gone */
      }
    }
    return stale.map(({ name }) => name);
  }

  /**
   * Residue a stopped session cannot clean up itself: install-labeled networks
   * whose containers are already gone. `stop()` is full teardown for a live
   * session; this covers a host that died between the two.
   */
  async reapResidue(installSlug: string): Promise<void> {
    // A stopped gateway is kept: removing it leaves nothing to recreate it.
    try {
      const names = await this.#removeResidue(installSlug, 'inactive');
      if (names.length > 0) log.info('Removed orphaned containers', { count: names.length, names });
    } catch (err) {
      log.warn('Failed to clean up orphaned containers', { err });
    }

    // Session-less residue: pre-seam containers carry only the install label.
    // Gateway-owned containers are the one session-less kind that must survive
    // driver reconciliation.
    try {
      const names = await this.#removeResidue(installSlug, 'pre-seam');
      if (names.length > 0) log.info('Stopped pre-seam containers', { count: names.length, names });
    } catch (err) {
      log.warn('Failed to clean up pre-seam containers', { err });
    }

    let networks: DockerObject[];
    try {
      const out = await this.#cli.run([
        'network',
        'ls',
        '--no-trunc',
        '--filter',
        `label=${LABELS.install}=${installSlug}`,
        '--format',
        '{{.Name}}|{{.ID}}',
      ]);
      networks = out
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [name, id] = line.split('|');
          return dockerObject(name, id);
        });
    } catch (err) {
      log.warn('Failed to list install-owned networks', { err });
      return;
    }
    const removed: string[] = [];
    for (const { name, id } of networks) {
      try {
        await this.#cli.run(['network', 'rm', id]);
        removed.push(name);
      } catch {
        /* still in use by a live session, or already gone */
      }
    }
    if (removed.length > 0) log.info('Removed orphaned networks', { count: removed.length, names: removed });
  }

  async #inspectContainer(name: string) {
    try {
      const labels = [LABELS.install, LABELS.group, LABELS.session, LABELS.role].map(
        (label) => `{{index .Config.Labels "${label}"}}`,
      );
      const out = await this.#cli.run([
        'inspect',
        '--type',
        'container',
        '--format',
        [...labels, '{{.Id}}', '{{index .Config.Labels "nanoclaw-container-name"}}', '{{.State.Status}}'].join('|'),
        name,
      ]);
      const [installSlug, agentGroupId, sessionId, role, id, lineage, status] = out.trim().split('|');
      return {
        key: { installSlug, agentGroupId, sessionId },
        role,
        container: dockerObject(name, id),
        lineage,
        status,
      };
    } catch (error) {
      if (CONTAINER_NOT_FOUND.test(errorMessage(error))) return undefined;
      throw normalizeDockerError(error);
    }
  }

  /** Never adopt or remove a name collision without proving ownership. */
  async #existingSession(name: string, spec: SessionSpec): Promise<SessionHandle | undefined> {
    const entry = await this.#inspectContainer(name);
    if (!entry) return undefined;
    const key = spec.key;
    if (keyId(entry.key) !== keyId(key) || entry.role !== 'agent') {
      log.warn('Container name collision: existing container is not this session', {
        containerName: name,
        wanted: key,
        found: { ...entry.key, role: entry.role },
      });
      throw asFailureError({ kind: 'unknown', retryable: false, opaqueRef: `name-collision-${name}` });
    }
    if (spec.containers.length > 1) {
      const all = await this.listSessions(key.installSlug);
      const existing = all.find(
        ({ handle }) => handle instanceof DockerHandle && handle.agent.id === entry.container.id,
      )?.handle;
      if (!(existing instanceof DockerHandle)) return undefined;
      const available = new Set(existing.auxiliaries.map((auxiliary) => auxiliary.name));
      for (const { role } of spec.containers) {
        if (role !== 'agent' && !available.has(auxiliaryContainerName(spec, role))) {
          await this.#cleanup(key, { kind: 'missing-auxiliary', handle: existing });
          throw asFailureError({ kind: 'runtime-unavailable', retryable: true });
        }
      }
      return existing;
    }
    const handle = new DockerHandle(key, entry.container, this.#cli, null, [], undefined, this.#emit);
    try {
      if ((await this.reconcileNetworkAccess(spec.networkAccess, handle)) !== 'restart') return handle;
    } catch (error) {
      log.warn('Network check failed for existing container', { containerName: name, error });
    }
    log.warn('Replacing existing container that is not on the required network', { containerName: name });
    try {
      await this.#cli.run(['rm', '--force', handle.agent.id]);
    } catch (error) {
      if (!CONTAINER_NOT_FOUND.test(errorMessage(error))) throw normalizeDockerError(error);
    }
    return undefined;
  }
}

type DockerLifecycle =
  | { phase: 'prepared' | 'started' | 'incomplete' | 'stopped' }
  | { phase: 'starting' | 'stopping'; task: Promise<void> };

class DockerHandle implements SessionHandle {
  #proc: SupervisedProcess | null = null;
  #state: DockerLifecycle = { phase: 'prepared' };
  /** Remove the main container first, then auxiliaries in reverse order. */
  readonly #remaining: DockerObject[];
  /** Exit code the attach process observed; undefined until it exits. */
  #attachExitCode: number | null | undefined;
  readonly #stderrTail: string[] = [];

  constructor(
    readonly key: SessionKey,
    readonly agent: DockerObject,
    private readonly cli: Cli,
    /** Present only between prepare and start; null for an adopted handle. */
    private readonly pendingSpec: SessionSpec | null,
    readonly auxiliaries: readonly DockerObject[],
    private privateNetwork: DockerObject | undefined,
    private readonly emit: (event: SessionEvent) => void,
  ) {
    this.#remaining = [agent, ...[...auxiliaries].reverse()];
  }

  get name(): string {
    return this.agent.name;
  }

  get #stopping(): boolean {
    return this.#state.phase === 'stopping' || this.#state.phase === 'incomplete' || this.#state.phase === 'stopped';
  }

  start(): Promise<void> {
    if (this.#state.phase === 'starting') return this.#state.task;
    if (this.#state.phase === 'started') return Promise.resolve();
    if (this.#stopping) return Promise.reject(new Error('Session stopped before agent start'));
    const task = Promise.resolve()
      .then(() => this.#start())
      .finally(() => {
        if (this.#state.phase === 'starting') this.#state = { phase: this.#proc ? 'started' : 'prepared' };
      });
    this.#state = { phase: 'starting', task };
    return task;
  }

  async #start(): Promise<void> {
    for (const auxiliary of this.auxiliaries) {
      if (this.#stopping) throw new Error('Session stopped before auxiliary start');
      try {
        await this.cli.run(['start', auxiliary.id]);
      } catch (error) {
        throw normalizeDockerError(error);
      }
    }
    if (this.#stopping) throw new Error('Session stopped before agent start');
    // `start --attach` is the supervision channel: it exits with the container's
    // exit code and streams the stderr that explains a boot failure. A container
    // that dies at boot (unknown provider, missing binary, bad config) explains
    // itself only here, so keep a tail and surface it at warn on a non-zero exit.
    const proc = this.cli.start(['start', '--attach', this.agent.id]);
    this.#proc = proc;
    proc.onStderr((line) => {
      log.debug(line, { container: this.name });
      this.#stderrTail.push(line);
      if (this.#stderrTail.length > 10) this.#stderrTail.shift();
    });
    proc.onExit((code) => {
      this.#attachExitCode = code;
      if (!this.#stopping && code !== 0 && code !== null && this.#stderrTail.length > 0) {
        log.warn('Container exited non-zero', { containerName: this.name, code, stderrTail: this.#stderrTail });
      }
      // Every observed terminal transition rides the driver-level stream —
      // even ends the host requested. Intent filtering is the hub's job.
      this.emit({ key: this.key, kind: 'terminal' });
    });
  }

  async status(): Promise<SessionStatus> {
    let state: string;
    try {
      state = (
        await this.cli.run(['inspect', '--format', '{{.State.Status}}|{{.State.ExitCode}}', this.agent.id])
      ).trim();
    } catch {
      // `--rm` means an exited container has already been removed; the attach
      // exit code is the only record of how it ended. A host-requested stop is
      // not a failure, whatever code the runtime used to end the process.
      if (!this.#stopping && typeof this.#attachExitCode === 'number' && this.#attachExitCode !== 0) {
        return {
          phase: 'failed',
          failure: { kind: 'started-then-died', retryable: false, exitCode: this.#attachExitCode },
        };
      }
      if (!this.#stopping && this.#proc && this.#attachExitCode === undefined) {
        // The container is gone but the attach process has not exited yet —
        // and that process holds the only record of HOW the session ended. The
        // events stream can outrun it (a 'die' event lands before the attach
        // exit), and concluding 'stopped' here would let the hub spend its
        // at-most-once terminal delivery without the exit code. Report running:
        // the attach exit always emits its own hint, so deferral converges
        // within one process exit.
        return { phase: 'running' };
      }
      return this.pendingSpec && !this.#proc ? { phase: 'ready' } : { phase: 'stopped' };
    }
    const [status, exit] = state.split('|');
    if (status === 'running') {
      for (const auxiliary of this.auxiliaries) {
        try {
          const [auxStatus, auxExit] = (
            await this.cli.run(['inspect', '--format', '{{.State.Status}}|{{.State.ExitCode}}', auxiliary.id])
          )
            .trim()
            .split('|');
          if (auxStatus !== 'running') {
            return {
              phase: 'failed',
              failure: {
                kind: 'started-then-died',
                retryable: false,
                ...(auxExit ? { exitCode: Number(auxExit) } : {}),
              },
            };
          }
        } catch {
          return { phase: 'failed', failure: { kind: 'started-then-died', retryable: false } };
        }
      }
      return { phase: 'running' };
    }
    if (status === 'created') return { phase: 'ready' };
    if (status === 'exited' && exit !== '0') {
      return { phase: 'failed', failure: { kind: 'started-then-died', retryable: false, exitCode: Number(exit) } };
    }
    return { phase: 'stopped' };
  }

  /**
   * Claim stop before awaiting an auxiliary start. That start checks the
   * intent before launching the agent, and teardown waits for its last
   * command before removing anything. Independent handles use immutable IDs
   * so a late stop cannot touch a successor that reused the name.
   */
  stop(reason: string, network: 'private' | 'shared' = this.auxiliaries.length ? 'private' : 'shared'): Promise<void> {
    if (this.#state.phase === 'stopping') {
      log.info('Stopping session container', { containerName: this.name, reason, joined: true });
      return this.#state.task;
    }
    log.info('Stopping session container', { containerName: this.name, reason });
    // A previous attempt removed the agent, but its attach helper may linger.
    if (this.#remaining[0] !== this.agent && this.#proc && this.#attachExitCode === undefined) this.#proc.kill();
    if (this.#state.phase === 'stopped') return Promise.resolve();
    const starting = this.#state.phase === 'starting' ? this.#state.task : Promise.resolve();
    const task = starting
      .catch(() => {})
      .then(() => this.#teardown(network))
      .then(
        () => {
          this.#state = { phase: 'stopped' };
        },
        (error: unknown) => {
          this.#state = { phase: 'incomplete' };
          throw error;
        },
      );
    this.#state = { phase: 'stopping', task };
    return task;
  }

  async #teardown(network: 'private' | 'shared'): Promise<void> {
    // A ps snapshot has no network IDs. Before ending an adopted session,
    // pin its network by checking for one of this handle's exact endpoints.
    let networkFailure: Error | undefined;
    if (!this.privateNetwork && network === 'private' && this.#remaining.length) {
      const name = sessionNetworkName(this);
      try {
        const output = await this.cli.run([
          'network',
          'inspect',
          name,
          '--format',
          '{{.Id}}|{{range $id, $_ := .Containers}}{{$id}} {{end}}',
        ]);
        const [id, endpoints] = output.trim().split('|');
        const owners = new Set(endpoints?.split(/\s+/));
        if (this.#remaining.some((container) => owners.has(container.id))) this.privateNetwork = dockerObject(name, id);
      } catch (error) {
        // Stop the agent even on failure. Preserve an endpoint so the host's
        // next teardown attempt can still establish which network we own.
        if (!NETWORK_NOT_FOUND.test(errorMessage(error))) {
          networkFailure = this.#teardownError(error, { networkName: name });
          // With a missing gateway the isolated agent is the only proof
          // left. Keep it until a retry can identify the private network.
          if (!this.auxiliaries.length) throw networkFailure;
        }
      }
    }

    for (let container = this.#remaining[0]; container; container = this.#remaining[0]) {
      if (networkFailure && container !== this.agent) throw networkFailure;
      const grace = container === this.agent ? (this.pendingSpec?.stopGraceSeconds ?? 1) : 1;
      try {
        await this.cli.run(['stop', '-t', String(grace), container.id]);
      } catch {
        if (container === this.agent) this.#proc?.kill();
      }
      try {
        await this.cli.run(['rm', '--force', container.id]);
      } catch (error) {
        await this.#removeAfterFailure(container, error);
      }
      this.#remaining.shift();
    }
    if (this.privateNetwork) {
      try {
        await this.cli.run(['network', 'rm', this.privateNetwork.id]);
      } catch (error) {
        if (!NETWORK_NOT_FOUND.test(errorMessage(error))) {
          throw this.#teardownError(error, { networkName: this.privateNetwork.name });
        }
      }
    }
  }

  /** Container status by full ID. A missing container returns `null`, other failures throw. */
  async #probeStatus(container: DockerObject, timeoutMs?: number): Promise<string | null> {
    try {
      return (
        await this.cli.run(['inspect', '--type', 'container', '--format', '{{.State.Status}}', container.id], {
          timeoutMs,
        })
      ).trim();
    } catch (probeError) {
      if (CONTAINER_NOT_FOUND.test(errorMessage(probeError))) return null;
      throw this.#teardownError(probeError, { containerName: container.name });
    }
  }

  /**
   * `rm --force` failed. Only Docker's "removal already in progress" error is
   * waited out; anything else gets a single existence probe and no sleep.
   */
  async #removeAfterFailure(container: DockerObject, error: unknown): Promise<void> {
    const message = errorMessage(error);
    if (CONTAINER_NOT_FOUND.test(message)) return;
    if (!REMOVAL_IN_PROGRESS.test(message)) {
      if ((await this.#probeStatus(container)) === null) return;
      throw this.#teardownError(error, { containerName: container.name });
    }
    // Monotonic elapsed-time deadline: Docker call latency counts against the budget, not just the sleeps.
    const deadline = performance.now() + REMOVAL_WAIT_BUDGET_MS;
    const callTimeoutMs = () => Math.max(Math.ceil(deadline - performance.now()), REMOVAL_PROBE_FLOOR_MS);
    for (let step = 0; ; step++) {
      const status = await this.#probeStatus(container, callTimeoutMs());
      if (status === null) return;
      if (status !== 'removing') {
        try {
          await this.cli.run(['rm', '--force', container.id], { timeoutMs: callTimeoutMs() });
          return;
        } catch (retryError) {
          const retryMessage = errorMessage(retryError);
          if (CONTAINER_NOT_FOUND.test(retryMessage)) return;
          if (!REMOVAL_IN_PROGRESS.test(retryMessage))
            throw this.#teardownError(retryError, { containerName: container.name });
        }
      }
      // The loop also probes once at the full budget, so a removal that finishes during the last sleep is seen.
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) break;
      const scheduledInterval = REMOVAL_WAIT_INTERVALS_MS[Math.min(step, REMOVAL_WAIT_INTERVALS_MS.length - 1)]!;
      await new Promise((resolve) => setTimeout(resolve, Math.min(scheduledInterval, remainingMs)));
    }
    throw this.#teardownError(error, { containerName: container.name });
  }

  /**
   * `unknown` drops Docker's words from the error, so log them under the same
   * opaqueRef, naming the container or network that failed.
   */
  #teardownError(
    error: unknown,
    resource: { containerName: string } | { networkName: string },
  ): Error & SessionFailure {
    const failure = normalizeDockerError(error);
    if (failure.kind === 'unknown') {
      log.warn('Docker teardown failed', {
        ...resource,
        opaqueRef: failure.opaqueRef,
        dockerError: errorMessage(error).trim(),
      });
    }
    return failure;
  }

  /** `docker exec` against this session's container — see `SessionExecSpec`. */
  execSpec(command: string[]): SessionExecSpec {
    return {
      bin: 'docker',
      argsTty: ['exec', '-it', this.agent.id, ...command],
      argsPlain: ['exec', '-i', this.agent.id, ...command],
    };
  }
}

/** Collision-proof key identity for driver-internal maps (NUL cannot appear in a key part). */
function keyId(key: SessionKey): string {
  return `${key.installSlug}\u0000${key.agentGroupId}\u0000${key.sessionId}`;
}

// ---------- realization helpers (absorbed from container-runtime.ts) ----------

/**
 * `docker ps` state → seam phase. 'created' is prepared-not-started — an
 * adoption-adjacent incarnation, NOT a corpse; treating it as terminal would
 * have adoption tear down freshly-prepared sessions.
 */
export function dockerStatePhase(state: string): SessionPhase {
  if (state === 'running' || state === 'paused' || state === 'restarting') return 'running';
  if (state === 'created') return 'starting';
  // exited, dead, removing — self-ended corpses awaiting cleanup.
  return 'terminal';
}

interface DockerEventDoc {
  Action?: string;
  Actor?: { Attributes?: Record<string, string> };
}

/**
 * One `docker events` document → one best-effort hint, keyed from the labels
 * the event carries (the adoption contract, again: labels are the identity).
 * Unknown actions and label-less events are dropped — hints may drop.
 */
export function dockerEventToSessionEvent(doc: unknown, installSlug: string): SessionEvent | null {
  const event = doc as DockerEventDoc;
  const attrs = event.Actor?.Attributes ?? {};
  const agentGroupId = attrs[LABELS.group];
  const sessionId = attrs[LABELS.session];
  if (!agentGroupId || !sessionId) return null;
  const action = event.Action ?? '';
  const kind =
    action === 'die' || action === 'destroy'
      ? ('terminal' as const)
      : action === 'create' || action === 'start' || action === 'restart'
        ? ('phase' as const)
        : action === 'kill' || action === 'stop' || action === 'oom' || action === 'pause' || action === 'unpause'
          ? ('hint' as const)
          : null;
  if (!kind) return null;
  return { key: { installSlug, agentGroupId, sessionId }, kind };
}

/**
 * Derived from the key, never from a timestamp.
 *
 * `prepare` is idempotent on key, and it cannot be if the name it allocates
 * changes between calls. The install slug is part of the derivation because
 * the daemon is a shared namespace: two peer installs holding the same session
 * id must never alias one runtime object (`#existingSession` verifies labels
 * as the backstop). Over-length identities truncate-then-hash over the FULL
 * identity, so distinct keys that share a 39-byte prefix still get distinct
 * names, deterministically. The human-readable, timestamped name the host used
 * to generate survives as the `nanoclaw-container-name` lineage label.
 */
export function agentContainerName(spec: Pick<SessionSpec, 'key'>): string {
  const raw = `${spec.key.installSlug}-${spec.key.sessionId}`.replaceAll(/[^a-zA-Z0-9_.-]/g, '-');
  if (raw.length <= 48) return `ncl-${raw}`;
  const hash = createHash('sha256')
    .update(`${spec.key.installSlug}\u0000${spec.key.sessionId}`)
    .digest('hex')
    .slice(0, 8);
  return `ncl-${raw.slice(0, 39)}-${hash}`;
}

export function sessionNetworkName(spec: Pick<SessionSpec, 'key'>): string {
  return `${agentContainerName(spec)}-private`;
}

export function auxiliaryContainerName(spec: SessionSpec, role: string): string {
  const raw = `${agentContainerName(spec)}-${role}`;
  if (raw.length <= 63) return validateRuntimeName(raw, 'container');
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return validateRuntimeName(`${raw.slice(0, 54)}-${hash}`, 'container');
}

/** Linux Docker does not provide this standard host alias unless it is explicit. */
export function auxiliaryNetworkArgs(platform: NodeJS.Platform = os.platform()): string[] {
  return ['--network', 'bridge', ...(platform === 'linux' ? ['--add-host=host.docker.internal:host-gateway'] : [])];
}

/** A single container inspect can verify both sides of the gateway hop. */
async function attachedNetworks(cli: Cli, id: string, gateway?: string): Promise<NetworkAttachment[]> {
  try {
    const out = await cli.run([
      'inspect',
      '--type',
      'container',
      '--format',
      '{{.Name}}|{{json .NetworkSettings.Networks}}',
      id,
      ...(gateway ? [validateRuntimeName(gateway, 'gateway')] : []),
    ]);
    return out
      .trim()
      .split('\n')
      .map((row) => {
        const [name, networks] = row.split('|');
        return { name: name.replace(/^\//, ''), networks: JSON.parse(networks) as NetworkAttachment['networks'] };
      });
  } catch (error) {
    throw normalizeDockerError(error);
  }
}

function containerCreateArgs(
  spec: SessionSpec,
  container: ContainerSpec,
  name: string,
  networkArgs: readonly string[],
): string[] {
  const args = ['create', '--rm', '--name', name];
  args.push(...labelArgs(labelsForKey(spec.key, container.role, { ...spec.labels, ...(container.labels ?? {}) })));
  args.push(...resourceArgs(spec));
  args.push(...hardeningArgs(spec));
  if (container.role !== 'agent') args.push('--read-only');
  args.push(...userArgs(spec));
  args.push(...envArgs(container.env));
  args.push(...envArgs(container.contributedEnv ?? {}));
  args.push(...mountArgs(container.mounts));
  args.push(...networkArgs);
  if (container.command && container.command.length > 0) {
    args.push('--entrypoint', container.command[0]);
    args.push(container.image, ...container.command.slice(1), ...(container.args ?? []));
  } else {
    args.push(container.image, ...(container.args ?? []));
  }
  return args;
}

/**
 * 'standard' posture, Docker dialect.
 *
 * cap-drop and no-new-privileges are inert while containers run under the
 * `--user` mapping (the capability sets are already empty and the image carries
 * no file capabilities) — they are depth against a root-in-container path.
 * `--init` is not optional: overriding the entrypoint defeats the image's tini,
 * leaving the runtime as PID 1 with no signal handler, and Linux discards
 * default-action signals to PID 1. Without docker-init, SIGTERM is ignored and
 * every stop ends in SIGKILL after the full grace period.
 */
export function hardeningArgs(spec: SessionSpec): string[] {
  const args = ['--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--init'];
  // Test >0, not truthiness: cgroups v2 rejects `--pids-limit 0` with EINVAL.
  const pids = spec.resources.pidsLimit;
  if (typeof pids === 'number' && Number.isFinite(pids) && pids > 0) {
    args.push('--pids-limit', String(Math.floor(pids)));
  }
  return args;
}

/**
 * Per-container resource caps. Undefined stays unbounded — the operator opts
 * in, and a default cap here would OOM-kill workloads that run fine today.
 * Whether `--memory` is a hard cap depends on the host having no swap, which
 * is a deployment concern and not managed from here.
 */
export function resourceArgs(spec: SessionSpec): string[] {
  const args: string[] = [];
  if (spec.resources.cpus) args.push('--cpus', spec.resources.cpus);
  if (spec.resources.memoryMb) args.push('--memory', `${spec.resources.memoryMb}m`);
  // Docker defaults /dev/shm to 64m, which silently short-writes past that size.
  if (spec.resources.shmSizeMb) args.push(`--shm-size=${spec.resources.shmSizeMb}m`);
  return args;
}

export function userArgs(spec: SessionSpec): string[] {
  return spec.runAs ? ['--user', `${spec.runAs.uid}:${spec.runAs.gid}`] : [];
}

export function mountArgs(mounts: readonly MountSpec[]): string[] {
  return mounts.flatMap((m) => [
    '-v',
    m.mode === 'ro' ? `${m.hostPath}:${m.containerPath}:ro` : `${m.hostPath}:${m.containerPath}`,
  ]);
}

export function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
}

export function labelArgs(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function preparationFailure(error: unknown): Error {
  // A host-side mount check can fail even after Docker created the network.
  if (error instanceof Error && 'kind' in error && error.kind === 'spec-invalid') return error;
  return normalizeDockerError(error);
}

export function normalizeDockerError(error: unknown): Error & SessionFailure {
  const msg = error instanceof Error ? error.message : String(error);
  const failure: SessionFailure = /manifest unknown|pull access denied|not found: manifest|No such image/i.test(msg)
    ? { kind: 'image-unavailable', retryable: true }
    : /Cannot connect to the Docker daemon|daemon is not running/i.test(msg)
      ? { kind: 'runtime-unavailable', retryable: true }
      : /no space left|cannot allocate memory/i.test(msg)
        ? { kind: 'resources-exhausted', retryable: true }
        : // Raw runtime errors never cross the seam.
          { kind: 'unknown', retryable: false, opaqueRef: `docker-${Date.now()}` };
  return asFailureError(failure);
}

/**
 * Docker mounts a missing hostPath as a fresh empty directory, which silently
 * turns a typo'd file mount into an empty dir inside the container. Composition
 * already existsSync-gates these; the driver re-checks so a realization
 * cannot silently invent a mount source that composition never saw.
 */
export function assertMountSourcesExist(mounts: readonly MountSpec[]): void {
  for (const mount of mounts) {
    if (!fs.existsSync(mount.hostPath)) {
      throw asFailureError({
        kind: 'spec-invalid',
        retryable: false,
        detail: `mount source missing: ${mount.hostPath}`,
      });
    }
  }
}

/** Ensure the container runtime is reachable. Fatal at startup — agents cannot run without it. */
export async function ensureDockerRunning(cli: Cli = realCli('docker')): Promise<void> {
  try {
    await cli.run(['info'], { timeoutMs: 10_000 });
    log.debug('Container runtime already running');
  } catch (err) {
    log.error('Failed to reach container runtime', { err });
    console.error('\n╔════════════════════════════════════════════════════════════════╗');
    console.error('║  FATAL: Container runtime failed to start                      ║');
    console.error('║                                                                ║');
    console.error('║  Agents cannot run without a container runtime. To fix:        ║');
    console.error('║  1. Ensure Docker is installed and running                     ║');
    console.error('║  2. Run: docker info                                           ║');
    console.error('║  3. Restart NanoClaw                                           ║');
    console.error('╚════════════════════════════════════════════════════════════════╝\n');
    throw new Error('Container runtime is required but failed to start', { cause: err });
  }
}

export type { ContainerSpec };
