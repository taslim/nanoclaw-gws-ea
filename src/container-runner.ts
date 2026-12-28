/**
 * Container Runner v2
 *
 * Composes a fully-resolved `SessionSpec` for each session and hands it to the
 * selected `SessionDriver`. Everything runtime-specific — argv, kill/stop,
 * orphan listing — lives behind the driver seam in `src/drivers/`. What stays
 * here is composition and lifecycle policy: which mounts, which env, restart
 * ordering, exit bookkeeping.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import {
  CONTAINER_CPU_LIMIT,
  CONTAINER_IMAGE,
  CONTAINER_IMAGE_BASE,
  CONTAINER_MEMORY_LIMIT,
  CONTAINER_PIDS_LIMIT,
  DATA_DIR,
  GROUPS_DIR,
  INSTALL_SLUG,
  TIMEZONE,
} from './config.js';
import { CONVERSATION_CONTEXT_CAPABILITY, skillsWithinCapabilities, teachesGateway } from './capabilities.js';
import {
  CONTAINER_PLUGINS_DIR,
  materializeContainerJson,
  validateAptPackageName,
  validateNpmPackageName,
} from './container-config.js';
import { composeContainerEnv } from './container-env.js';
import { getAllContainerConfigs, getContainerConfig, updateContainerConfigScalars } from './db/container-configs.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { composeGroupProjectDoc, DEFAULT_PROJECT_DOC } from './project-doc-compose.js';
import { getAgentGroup } from './db/agent-groups.js';
import {
  getLiveHostInstance,
  getSessionClaim,
  listSessionsWithStopIntent,
  releaseSessionClaim,
  setStopIntent,
  shadowWrite,
  tryClaimSession,
  type SessionClaimRow,
} from './db/coordination.js';
import { getHostInstanceId } from './host-instance.js';
import { getDb, hasTable } from './db/connection.js';
import { deletePendingQuestionsForSession, getSession } from './db/sessions.js';
import { getSessionDriver, isSessionEventsDriver } from './drivers/index.js';
import type { SupervisedHandle, SupervisedSnapshot } from './drivers/session-events.js';
import { GROUP_FOLDER_LABEL, labelValueLegal, specInvalid } from './drivers/types.js';
import type { ContainerSpec, MountSpec, SessionFailure, SessionSpec } from './drivers/types.js';
import {
  gatewayRuntimeIdentity,
  getGatewayProvider,
  selectGatewayAgentSkills,
  type GatewayContribution,
  type GatewaySessionInput,
  type GatewaySessionLease,
} from './gateway-providers/index.js';
import { releaseGatewaySession, type GatewaySessionControl } from './gateway-session-lifecycle.js';
import { initGroupFilesystem } from './group-init.js';
import { getAgentMailbox } from './mailbox/index.js';
import { startSessionWakeWatcher, stopSessionWakeWatcher } from './delivery.js';
import { consumeNextWakeRequiresDue, currentWakeAbortVersion, isWakeVetoed, trackInflightWake } from './wake-guard.js';
import { stopTypingRefresh } from './modules/typing/index.js';
import { log } from './log.js';
import { retriedWork, type RetriedWork } from './retried-work.js';
import { notifyContainerStopped } from './host-lifecycle.js';
import { validateAdditionalMounts } from './modules/mount-security/index.js';
// Provider contracts use a separate barrel so update-skills identity detection
// remains tied to src/providers/index.ts.
import './provider-contracts/index.js';
import {
  getProviderHostContract,
  sealedSessionContract,
  type ProviderHostContract,
} from './provider-contracts/registry.js';
import { resolveProviderName } from './providers/provider-name.js';
import {
  initializeFile,
  providerStateVolumePath,
  realizeProviderSpawnSurfaces,
  sanitizeShellFreeClaudeState,
  syncSharedSkillLinks,
  type ProviderSpawnRealization,
} from './provider-contracts/realize.js';
// Provider host-side config barrel — each provider that needs host-side
// container setup self-registers on import.
import './providers/index.js';
import {
  getProviderContainerConfig,
  providerProvidesAgentSurfaces,
  type ProviderContainerContribution,
  type VolumeMount,
} from './providers/provider-container-registry.js';
import {
  heartbeatPath,
  markContainerRunning,
  markContainerStopped,
  sessionContextPath,
  sessionDir,
  withExistingMailboxSession,
  writeSessionContext,
  writeSessionRouting,
} from './session-manager.js';
import type { AgentGroup, Session } from './types.js';

/**
 * Docker defaults /dev/shm to 64m, which silently short-writes past that size.
 * agent-browser passes --disable-dev-shm-usage, but a third-party puppeteer or
 * Playwright launcher may not.
 */
const SHM_SIZE_MB = 1024;
/** Grace before SIGKILL. One second, as `docker stop -t 1` has always been. */
const STOP_GRACE_SECONDS = 1;

/** Active sessions tracked by session ID. */
interface ActiveSessionRuntime {
  /**
   * The realized session. Was `process: ChildProcess` — a session that is not
   * a child process of the host could not be represented at all, and that
   * single field was what made every runtime other than a locally-spawned
   * docker CLI inexpressible.
   */
  handle: SupervisedHandle;
  gateway: GatewaySessionControl;
  containerName: string;
  /**
   * When this host started tracking the runtime. Backs the sweep's ceiling
   * check when no heartbeat file exists yet (see `host-sweep.ts`): a container
   * that finishes its turn without ever reaching an SDK event never writes one,
   * and without this it would sit alive-but-idle forever, immune to the check.
   * An adopted runtime records the adoption, which is the honest answer — this
   * host has no spawn time for a container a previous host started, and leaving
   * it unset would exempt every adopted session from the ceiling.
   */
  startedAtMs: number;
  /** True when this runtime was adopted at startup rather than spawned here. */
  adopted: boolean;
  /**
   * When this host began materializing the runtime's container.json, before
   * reading the configuration it carries. Unset for an adopted runtime: a
   * previous host read its configuration, at a time this host cannot know.
   */
  configReadAtMs?: number;
  exitCallbacks: Array<() => void>;
  finished: boolean;
  finishedPromise: Promise<void>;
  resolveFinished: () => void;
  stopReason?: string;
  teardownIncomplete?: boolean;
  /** Incarnation this process shadow-claimed in session_claims, if the write landed. */
  claimIncarnation?: number;
  /** A deferred fenced finalization is already queued for this runtime. */
  deferredFinishScheduled?: boolean;
}

const activeContainers = new Map<string, ActiveSessionRuntime>();

/** Whether sessions may start. While it is closed, whatever else fails with the gateway is not a fault of its own. */
export type GatewayAdmission =
  { readonly state: 'open' } | { readonly state: 'closed'; readonly since: string; readonly reason: string };

let gatewayAdmission: GatewayAdmission = { state: 'open' };
let gatewayAdmissionGeneration = 0;

export function getGatewayAdmission(): GatewayAdmission {
  return gatewayAdmission;
}

// Claimant identity for the session_claims rows: the host's durable lease
// instance id when the lease is running, else a process-scoped fallback
// (tests, tools). The lease id is what makes claims answerable against
// host_instances liveness below.
function claimantId(): string {
  return getHostInstanceId() ?? `${os.hostname()}:${process.pid}`;
}

/**
 * Claim a session this process is about to run (spawn or adopt). The
 * `session_claims` row is the authority for which process/incarnation owns a
 * session: losing the compare-and-set means another live claimant got there
 * first, and the caller must not start or adopt a container for it. Returns
 * the claimed incarnation, or null when the claim was lost. Throws on a
 * failed write — a claim that cannot be recorded is a claim not held.
 *
 * A claim held by a LIVE peer host (a host_instances row that is not stopped
 * and whose lease is unexpired) is refused outright — two live hosts must
 * never trade a session back and forth. A claim whose holder is stopped,
 * lease-expired, or unknown (older claimant-id schemes) stays takeover-able:
 * a crashed claimant must never wedge a session.
 */
async function claimSessionRun(sessionId: string, containerRef: string): Promise<number | null> {
  const current = await getSessionClaim(sessionId);
  const self = claimantId();
  if (current?.claimed_by && current.claimed_by !== self) {
    const holder = await getLiveHostInstance(current.claimed_by, new Date().toISOString());
    if (holder) {
      log.warn('Refusing session claim held by a live peer host', {
        sessionId,
        holder: current.claimed_by,
        claimant: self,
      });
      return null;
    }
  }
  return tryClaimSession({
    sessionId,
    instanceId: self,
    expectedIncarnation: current?.incarnation ?? 0,
    containerRef,
    now: new Date().toISOString(),
  });
}

/** Release our claim at this incarnation. Never throws — a failed release is
 *  self-healing (the next claimant's CAS supersedes it). */
async function releaseClaimQuietly(sessionId: string, incarnation: number): Promise<void> {
  await shadowWrite('session-claim-release', () =>
    releaseSessionClaim({
      sessionId,
      instanceId: claimantId(),
      incarnation,
      now: new Date().toISOString(),
    }),
  );
}

/**
 * In-flight wake promises, keyed by session id. Deduplicates concurrent
 * `wakeContainer` calls while the first spawn is still mid-setup — otherwise a
 * second wake in that window passes the `activeContainers.has` check and spawns
 * a duplicate container against the same session directory, producing racy
 * double-replies.
 */
const wakePromises = new Map<string, Promise<boolean>>();

/**
 * Spawns in flight that have begun reading their configuration and are not
 * registered yet, with when each began. Between the read and registration a
 * session is not running, yet it will run on what it read.
 */
const spawningConfigReads = new Map<string, number>();

/**
 * Sweep-run deferred-adoption retries in flight, keyed by session id (see
 * `retryPendingAdoptions`). Resolves false when the retry failed.
 */
const adoptionRetries = new Map<string, Promise<boolean>>();

export function getActiveContainerCount(): number {
  return activeContainers.size;
}

export function isContainerRunning(sessionId: string): boolean {
  return activeContainers.has(sessionId);
}

export function getContainerStartedAtMs(sessionId: string): number | undefined {
  return activeContainers.get(sessionId)?.startedAtMs;
}

/** Undefined when no runtime is registered or this host did not spawn it. */
export function getContainerConfigReadAtMs(sessionId: string): number | undefined {
  return activeContainers.get(sessionId)?.configReadAtMs;
}

/** Undefined unless the session's container is starting here and has not registered yet. */
export function getSpawningConfigReadAtMs(sessionId: string): number | undefined {
  return spawningConfigReads.get(sessionId);
}

/** Stop host-local observation without revoking resources that may survive restart. */
export async function abortGatewaySessionObservers(reason = 'host-shutdown'): Promise<void> {
  await Promise.all(
    [...activeContainers.values()].map(async (runtime) => {
      try {
        await releaseGatewaySession(runtime.gateway, { kind: 'host-detached', reason });
      } catch (err) {
        log.warn('Gateway session detachment failed', { containerName: runtime.containerName, err });
      }
    }),
  );
}

/** Fail closed when the selected gateway can no longer authorize requests. */
export function stopGatewaySessionsForUnavailability(reason: string): void {
  const since = gatewayAdmission.state === 'closed' ? gatewayAdmission.since : new Date().toISOString();
  gatewayAdmission = { state: 'closed', since, reason };
  gatewayAdmissionGeneration++;
  // A lasting closure is reported from the admission state; the log only has to show one that keeps coming back.
  log.warn('Gateway unavailable; stopping active sessions', { reason, sessions: activeContainers.size });
  for (const sessionId of activeContainers.keys()) killContainer(sessionId, 'gateway-unavailable');
}

/**
 * Reopen admission once the gateway can authorize again. Closure is a
 * fail-closed state, not a terminal one: without this the host stays up while
 * silently refusing every session, and only a service restart clears it.
 */
export function resumeGatewaySessionAdmission(): void {
  if (gatewayAdmission.state === 'open') return;
  log.info('Gateway available again; reopening session admission', { previousReason: gatewayAdmission.reason });
  gatewayAdmission = { state: 'open' };
}

/**
 * Sessions whose running container could not be claim-fenced at adoption (the
 * store was unreachable). They are deliberately NOT in the registry — nothing
 * supervises them yet — but they are alive, so the wake path must reclaim them
 * instead of spawning a duplicate. Cleared on a successful retry, on
 * discovering the container gone, or on losing the claim to another live host.
 */
const pendingAdoptions = new Set<string>();

/** Whether startup adoption for `sessionId` was deferred (e.g. failed claim write) and has not settled yet. */
export function isAdoptionPending(sessionId: string): boolean {
  return pendingAdoptions.has(sessionId);
}
/**
 * Pending sessions whose container a retry decided to stop but could not.
 * Later retries only re-attempt that stop: the handle keeps its stop intent,
 * so adopting it would leave its exit unobserved.
 */
const pendingStops = new Map<
  string,
  {
    readonly reason: string;
    readonly gatewaySession?: GatewaySessionControl;
    readonly claimIncarnation?: number;
  }
>();

export function _resetAdoptionRetryStateForTesting(): void {
  pendingAdoptions.clear();
  pendingStops.clear();
  adoptionRetries.clear();
}

/**
 * Retry the claim-fenced adoption of a container that survived a failed claim
 * write. Re-lists from the driver (fresher truth than any cached handle):
 * container gone → false, a fresh spawn is correct; claim lost to a live
 * host → throws, no spawn either; store still down → throws, wake retries.
 * Otherwise it follows startup adoption: a closed or deleted session's
 * container, or one the gateway cannot adopt, is stopped.
 */
async function retryPendingAdoption(sessionId: string): Promise<boolean> {
  const driver = getSessionDriver();
  const snapshots = await driver.listSessions(INSTALL_SLUG);
  const snapshot = snapshots.find(({ handle, phase }) => handle.key.sessionId === sessionId && phase === 'running');
  if (!snapshot) {
    const pendingStop = pendingStops.get(sessionId);
    pendingAdoptions.delete(sessionId);
    pendingStops.delete(sessionId);
    try {
      if (pendingStop?.gatewaySession) {
        await releaseGatewaySession(pendingStop.gatewaySession, { kind: 'session-ended', reason: pendingStop.reason });
      }
    } finally {
      if (pendingStop?.claimIncarnation !== undefined) {
        await releaseClaimQuietly(sessionId, pendingStop.claimIncarnation);
      }
    }
    return false;
  }
  // Throws while the stop keeps failing, so neither path spawns beside it.
  const stopUnadopted = async (
    reason: string,
    gatewaySession?: GatewaySessionControl,
    claimIncarnation?: number,
  ): Promise<void> => {
    try {
      await snapshot.handle.stop(reason);
    } catch (err) {
      pendingStops.set(sessionId, {
        reason,
        ...(gatewaySession ? { gatewaySession } : {}),
        ...(claimIncarnation !== undefined ? { claimIncarnation } : {}),
      });
      throw new Error(`session ${sessionId}: surviving container could not be stopped (${reason})`, { cause: err });
    }
    pendingStops.delete(sessionId);
    pendingAdoptions.delete(sessionId);
  };
  const pendingStop = pendingStops.get(sessionId);
  if (pendingStop) {
    // Re-fence first: a live peer may have claimed the session since, making the container its own.
    const incarnation = await claimSessionRun(sessionId, snapshot.handle.name);
    if (incarnation === null) {
      pendingAdoptions.delete(sessionId);
      pendingStops.delete(sessionId);
      if (pendingStop.gatewaySession) {
        await releaseGatewaySession(pendingStop.gatewaySession, { kind: 'host-detached', reason: pendingStop.reason });
      }
      throw new Error(`session ${sessionId} is claimed by another live host process — leaving its container alone`);
    }
    await stopUnadopted(pendingStop.reason, pendingStop.gatewaySession, incarnation);
    try {
      if (pendingStop.gatewaySession) {
        await releaseGatewaySession(pendingStop.gatewaySession, { kind: 'session-ended', reason: pendingStop.reason });
      }
    } finally {
      await releaseClaimQuietly(sessionId, incarnation);
    }
    return false;
  }
  const abortVersion = currentWakeAbortVersion(sessionId);
  const session = await getSession(sessionId);
  if (!session || session.status !== 'active') {
    await stopUnadopted('orphan-at-startup');
    return false;
  }
  const claimIncarnation = await claimSessionRun(session.id, snapshot.handle.name);
  if (claimIncarnation === null) {
    pendingAdoptions.delete(session.id);
    throw new Error(
      `session ${session.id} is claimed by another live host process — not adopting or spawning a duplicate`,
    );
  }
  if (currentWakeAbortVersion(session.id) !== abortVersion || (await isWakeVetoed(session))) {
    await stopUnadopted('session-closed-during-adoption', undefined, claimIncarnation);
    await releaseClaimQuietly(session.id, claimIncarnation);
    return false;
  }
  let gatewaySession: GatewaySessionControl;
  try {
    const group = await getAgentGroup(session.agent_group_id);
    if (!group) throw new Error(`Agent group ${session.agent_group_id} no longer exists`);
    gatewaySession = await ensureGatewaySession({
      disposition: 'adopt',
      key: snapshot.handle.key,
      runtimeIdentity: gatewayRuntimeIdentity(snapshot.handle.key),
      groupName: group.name,
      containerName: snapshot.handle.name,
      capabilities: driver.capabilities(),
    });
  } catch (err) {
    try {
      await stopUnadopted('gateway-adoption-failed');
    } finally {
      await releaseClaimQuietly(session.id, claimIncarnation);
    }
    throw err;
  }
  const fresh = await getSession(session.id);
  if (
    currentWakeAbortVersion(session.id) !== abortVersion ||
    !fresh ||
    fresh.status !== 'active' ||
    (await isWakeVetoed(fresh)) ||
    currentWakeAbortVersion(session.id) !== abortVersion
  ) {
    await stopUnadopted('session-closed-during-adoption', gatewaySession, claimIncarnation);
    try {
      await releaseGatewaySession(gatewaySession, { kind: 'session-ended', reason: 'session-closed-during-adoption' });
    } finally {
      await releaseClaimQuietly(session.id, claimIncarnation);
    }
    return false;
  }
  const runtime = registerRuntime(
    session.agent_group_id,
    session.id,
    snapshot.handle,
    gatewaySession,
    snapshot.handle.name,
    true,
  );
  runtime.claimIncarnation = claimIncarnation;
  runtime.stopReason = undefined;
  snapshot.handle.onTerminal((failure) => {
    void finishAndResolve(session.id, runtime, failure);
  });
  if (await stopIfOffNetworkPolicy(session.id, runtime)) {
    pendingAdoptions.delete(session.id);
    // A stop still being retried keeps the runtime registered; a spawn now would race its teardown.
    if (activeContainers.get(session.id) === runtime) {
      throw new Error(`session ${session.id} is still stopping — not spawning a replacement yet`);
    }
    return false;
  }
  if (armGatewayAvailability(session.id, gatewaySession)) {
    await runtime.finishedPromise;
    return false;
  }
  await markContainerRunning(session.id);
  pendingAdoptions.delete(session.id);
  log.info('Adopted surviving container on retry after a failed claim write', { sessionId: session.id });
  return true;
}

const containerStart = retriedWork('Container did not start');
const sessionTeardown = retriedWork('Session teardown incomplete');
const sessionAdoption = retriedWork('Running session not adopted');

/** While the gateway is closed, that alone is why work that needs it fails, and the admission state already says so. */
export function failedUnlessGatewayClosed(
  work: RetriedWork,
  item: string,
  data: Readonly<Record<string, unknown>>,
): void {
  if (gatewayAdmission.state === 'closed') {
    work.over(item);
    log.info('Work waits for the gateway', data);
  } else {
    work.failed(data, item);
  }
}

class WakeSuppressedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WakeSuppressedError';
  }
}

/**
 * Wake up a container for a session. If already running or mid-spawn, no-op
 * (the in-flight wake promise is reused).
 *
 * Contract: never throws. Returns `true` on successful spawn, `false` on
 * transient spawn failure (e.g. the selected gateway is unreachable). Callers don't
 * need to wrap — the inbound row stays pending and host-sweep retries on its
 * next tick.
 */
export function wakeContainer(session: Session): Promise<boolean> {
  // The sweep is re-fencing this session's survivor (checked first: it may be
  // registered and mid-stop). Once it settles cleanly, wake again from a fresh
  // read, so a container it stopped or found gone is replaced now, not a tick
  // later; a failed retry or a closed session is not.
  const retry = adoptionRetries.get(session.id);
  if (retry) {
    return retry
      .then(async (settled) => {
        if (!settled) return false;
        const current = await getSession(session.id);
        return current?.status === 'active' ? wakeContainer(current) : false;
      })
      .catch((err: unknown) => {
        failedUnlessGatewayClosed(containerStart, session.id, { sessionId: session.id, err });
        return false;
      });
  }
  if (activeContainers.has(session.id)) {
    log.debug('Container already running', { sessionId: session.id });
    return Promise.resolve(true);
  }
  const existing = wakePromises.get(session.id);
  if (existing) {
    log.debug('Container wake already in-flight — joining existing promise', { sessionId: session.id });
    return existing;
  }
  const promise = spawnContainer(session)
    .then(() => {
      containerStart.over(session.id);
      sessionAdoption.over(session.id);
      return true;
    })
    .catch((err) => {
      if (err instanceof WakeSuppressedError) {
        containerStart.over(session.id);
        log.debug('Container wake suppressed', { sessionId: session.id, reason: err.message });
        return false;
      }
      if (!logPolicyRefusal(session.id, err))
        failedUnlessGatewayClosed(containerStart, session.id, { sessionId: session.id, err });
      return false;
    })
    .finally(() => {
      spawningConfigReads.delete(session.id);
      wakePromises.delete(session.id);
    });
  wakePromises.set(session.id, promise);
  trackInflightWake(session.id, promise);
  return promise;
}

/** A start the driver refuses on policy fails the same way on every retry; say so at error level. */
function logPolicyRefusal(sessionId: string, err: unknown): boolean {
  const failure = err as { kind?: unknown; detail?: unknown } | null;
  if (failure?.kind !== 'denied-by-policy' && failure?.kind !== 'spec-invalid') return false;
  log.error('Container start refused — every retry fails the same way until the cause is fixed', {
    sessionId,
    kind: failure.kind,
    detail: failure.detail,
  });
  return true;
}

async function spawnContainer(session: Session): Promise<void> {
  const abortVersion = currentWakeAbortVersion(session.id);
  const requireDue = consumeNextWakeRequiresDue(session.id);
  if (pendingAdoptions.has(session.id)) {
    // A running container is waiting to be re-fenced after a failed adoption
    // claim. Reclaim it rather than spawning a duplicate; its poll loop picks
    // up any pending mail the moment it is ours again.
    if (await retryPendingAdoption(session.id)) return;
    // The retry stops a closed session's survivor; never respawn it from a stale snapshot.
    if ((await getSession(session.id))?.status !== 'active') return;
  }
  const currentSession = await getSession(session.id);
  if (currentWakeAbortVersion(session.id) !== abortVersion) {
    throw new WakeSuppressedError('wake cancelled before spawn');
  }
  if (!currentSession || currentSession.status !== 'active') {
    throw new WakeSuppressedError('session is no longer active');
  }
  if (await isWakeVetoed(currentSession)) {
    throw new WakeSuppressedError('wake vetoed by module lifecycle');
  }
  if (requireDue) {
    const dueCount = await withExistingMailboxSession(currentSession.agent_group_id, currentSession.id, (mailbox) =>
      mailbox.countDueMessages(),
    );
    if (dueCount === undefined || dueCount <= 0) {
      throw new WakeSuppressedError('detached inbound wake has no due messages');
    }
  }
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    log.error('Agent group not found', { agentGroupId: session.agent_group_id });
    return;
  }

  // Refresh the destination map and current-thread routing so any admin
  // changes take effect on wake. Destinations come from the agent-to-agent
  // module — skip when the module isn't installed (table absent).
  if (await hasTable(getDb(), 'agent_destinations')) {
    const { writeDestinations } = await import('./modules/agent-to-agent/write-destinations.js');
    await writeDestinations(agentGroup.id, session.id);
  }
  await writeSessionRouting(agentGroup.id, session.id);
  const mailboxKey = { agentGroupId: agentGroup.id, sessionId: session.id };
  const mailbox = getAgentMailbox();
  writeSessionContext(agentGroup.id, session.id, await mailbox.runnerContext(mailboxKey));

  // Materialize container.json from DB — writes fresh file and returns
  // the config object, threaded through provider resolution, buildMounts,
  // and buildContainerArgs so we don't re-read.
  const configReadAtMs = Date.now();
  spawningConfigReads.set(session.id, configReadAtMs);
  const containerConfig = await materializeContainerJson(agentGroup.id);
  // Not awaited: a rebuild can take minutes, and callers (the sweep, inbound
  // routing) wait on this spawn. This container may start on the old image;
  // the next spawn gets the new one.
  void refreshStaleGroupImage(agentGroup.id, containerConfig.imageTag);

  const providerName = resolveProviderName(session.agent_provider, containerConfig.provider);
  await initGroupFilesystem(agentGroup, { provider: providerName });

  // Resolve the effective provider + any host-side contribution it declares
  // (extra mounts, env passthrough). Computed once and threaded through both
  // buildMounts and buildContainerArgs so side effects (mkdir, etc.) fire once.
  const { provider, contribution, surfaces } = await resolveProviderContribution(session, agentGroup, containerConfig);

  const containerName = `nanoclaw-v2-${agentGroup.folder}-${Date.now()}`;
  const mounts = await buildMounts(agentGroup, session, containerConfig, provider, contribution, surfaces);
  const mailboxEnvironment = await mailbox.runnerEnvironment(mailboxKey);

  const driver = getSessionDriver();
  // Core calls the same idempotent provider operation for new and surviving
  // sessions. The returned typed contribution enters driver validation whole.
  const gatewaySession = await ensureGatewaySession({
    disposition: 'create',
    key: { installSlug: INSTALL_SLUG, agentGroupId: agentGroup.id, sessionId: session.id },
    runtimeIdentity: gatewayRuntimeIdentity({
      installSlug: INSTALL_SLUG,
      agentGroupId: agentGroup.id,
      sessionId: session.id,
    }),
    groupName: agentGroup.name,
    provider,
    containerName,
    capabilities: driver.capabilities(),
  });
  const admissionGeneration = gatewayAdmissionGeneration;
  const gateway = gatewaySession.lease.contribution;
  let spec: SessionSpec;
  let claimIncarnation: number | null = null;
  try {
    if (gateway.containers?.length && !driver.capabilities().auxiliaryContainers) {
      // Named at composition, where the error can say which side to change —
      // not left for the driver's refusal backstop to discover.
      throw specInvalid(
        `gateway provider composed auxiliary containers, but driver '${driver.kind}' does not manage them ` +
          `(capabilities().auxiliaryContainers is false)`,
      );
    }

    spec = composeSessionSpec({
      agentGroup,
      session,
      containerName,
      mounts,
      containerConfig,
      contribution,
      gateway,
      mailboxEnvironment,
    });

    log.info('Spawning session', { sessionId: session.id, agentGroup: agentGroup.name, containerName });

    // Claim before touching runtime state. Another host may already own the session.
    claimIncarnation = await claimSessionRun(session.id, containerName);
    if (claimIncarnation === null) {
      throw new Error(`session ${session.id} is claimed by another live host process — not spawning a duplicate`);
    }

    // Clear any orphan heartbeat from a previous container instance — the sweep's
    // ceiling check treats a missing file as "fresh spawn, give grace". Without
    // this, the stale mtime can trigger an immediate kill before the new container
    // touches the file itself.
    fs.rmSync(heartbeatPath(agentGroup.id, session.id), { force: true });
  } catch (err) {
    if (claimIncarnation !== null) await releaseClaimQuietly(session.id, claimIncarnation);
    await releaseGatewaySession(gatewaySession, {
      kind: claimIncarnation === null ? 'host-detached' : 'session-ended',
      reason: 'spawn-failed',
    });
    throw err;
  }

  let handle: SupervisedHandle;
  try {
    handle = await driver.prepare(spec);
  } catch (err) {
    await releaseClaimQuietly(session.id, claimIncarnation);
    await releaseGatewaySession(gatewaySession, { kind: 'session-ended', reason: 'driver-prepare-failed' });
    throw err;
  }
  const runtime = registerRuntime(session.agent_group_id, session.id, handle, gatewaySession, containerName, false);
  runtime.claimIncarnation = claimIncarnation;
  runtime.configReadAtMs = configReadAtMs;
  spawningConfigReads.delete(session.id);

  await armSessionLifecycle({
    handle,
    onTerminal: (failure) => {
      void finishAndResolve(session.id, runtime, failure);
    },
    afterStart: () => {
      return markContainerRunning(session.id);
    },
    beforeStart: async () => {
      if (
        gatewayAdmission.state === 'closed' ||
        admissionGeneration !== gatewayAdmissionGeneration ||
        gatewaySession.controller.signal.aborted
      ) {
        throw new Error('Gateway session admission closed before agent start');
      }
      if (armGatewayAvailability(session.id, gatewaySession)) {
        throw new Error('Gateway session became unavailable before agent start');
      }
      const fresh = await getSession(session.id);
      if (
        currentWakeAbortVersion(session.id) !== abortVersion ||
        !fresh ||
        fresh.status !== 'active' ||
        runtime.stopReason ||
        (await isWakeVetoed(fresh))
      ) {
        throw new WakeSuppressedError('Session closed, vetoed, or stopped before agent start');
      }
    },
    confirmBeforeStart: () => {
      if (currentWakeAbortVersion(session.id) !== abortVersion || runtime.stopReason) {
        throw new WakeSuppressedError('Session closed, vetoed, or stopped before agent start');
      }
    },
    onFailure: async () => {
      if (!runtime.stopReason) {
        runtime.stopReason = 'start-failed';
        try {
          await handle.stop('start-failed');
        } catch (err) {
          runtime.teardownIncomplete = true;
          log.warn('Failed to clean up session after start failure', { sessionId: session.id, err });
        }
      }
      if (!runtime.finished) await finishAndResolve(session.id, runtime);
      await runtime.finishedPromise;
    },
  });
}

/**
 * Wire a session's lifecycle in the one order that is safe, as executable code
 * rather than as a comment a refactor can silently invert.
 *
 * Terminal handling is armed before the session starts, so a failure that lands
 * during startup finds a runtime that already knows how to finalize. If
 * `start()` throws, the post-start bookkeeping never runs — there is nothing
 * running for it to record.
 */
export async function armSessionLifecycle(deps: {
  handle: Pick<SupervisedHandle, 'onTerminal' | 'start'>;
  onTerminal: (failure?: SessionFailure) => void;
  beforeStart?: () => void | Promise<void>;
  confirmBeforeStart?: () => void;
  afterStart?: () => void | Promise<void>;
  onFailure?: () => void | Promise<void>;
}): Promise<void> {
  deps.handle.onTerminal(deps.onTerminal);
  try {
    await deps.beforeStart?.();
    deps.confirmBeforeStart?.();
    await deps.handle.start();
    await deps.afterStart?.();
  } catch (err) {
    await deps.onFailure?.();
    throw err;
  }
}

function registerRuntime(
  agentGroupId: string,
  sessionId: string,
  handle: SupervisedHandle,
  gateway: GatewaySessionControl,
  containerName: string,
  adopted: boolean,
): ActiveSessionRuntime {
  let resolveFinished!: () => void;
  const finishedPromise = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const runtime: ActiveSessionRuntime = {
    handle,
    gateway,
    containerName,
    startedAtMs: Date.now(),
    adopted,
    exitCallbacks: [],
    finished: false,
    finishedPromise,
    resolveFinished,
  };
  activeContainers.set(sessionId, runtime);
  startSessionWakeWatcher(agentGroupId, sessionId);
  return runtime;
}

/**
 * Stop an adopted runtime that is not on the network a new session would get
 * (egress lockdown turned on while it ran), or whose network cannot be checked.
 * The ordinary kill path ends it, so an in-flight turn is retried as after any
 * other stop, and the next wake spawns it under the current policy.
 */
async function stopIfOffNetworkPolicy(sessionId: string, runtime: ActiveSessionRuntime): Promise<boolean> {
  let reason: string;
  /* eslint-disable no-catch-all/no-catch-all -- fail closed: a network that cannot be checked is stopped, never kept */
  try {
    const access = runtime.gateway.lease.contribution.networkAccess;
    if ((await getSessionDriver().reconcileNetworkAccess?.(access, runtime.handle)) !== 'restart') return false;
    reason = 'network-policy-changed';
    log.warn('Stopping adopted session: it is not on the network the current policy requires', {
      sessionId,
      containerName: runtime.containerName,
    });
  } catch (err) {
    reason = 'network-reconcile-failed';
    log.warn('Network could not be reconciled for adopted session; stopping it', { sessionId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
  killContainer(sessionId, reason);
  await runtime.finishedPromise;
  return true;
}

/** Returns true when registration reports an already-unavailable lease synchronously. */
function armGatewayAvailability(sessionId: string, gateway: GatewaySessionControl): boolean {
  return watchGatewayAvailability(gateway.lease, gateway.controller.signal, (reason) => {
    if (gatewayAdmission.state === 'closed') {
      log.info('Gateway session ended with the gateway; stopping agent runtime', { sessionId, reason });
    } else {
      log.warn('Gateway session became unavailable; stopping agent runtime', { sessionId, reason });
    }
    killContainer(sessionId, 'gateway-unavailable');
  });
}

/** Returns true when a lease reports unavailability during callback registration. */
export function watchGatewayAvailability(
  gateway: GatewaySessionLease,
  signal: AbortSignal,
  onUnavailable: (reason: string) => void,
): boolean {
  let unavailable = false;
  gateway.onUnavailable?.((reason) => {
    if (signal.aborted) return;
    unavailable = true;
    onUnavailable(reason);
  });
  return unavailable;
}

/** Every session start, spawned or adopted, is judged before the gateway is asked and before anything runs. */
export interface SessionAdmissionInput {
  readonly disposition: 'create' | 'adopt';
  readonly key: GatewaySessionInput['key'];
}

/** Refuses a session by throwing. */
export type SessionAdmissionPolicy = (input: SessionAdmissionInput) => void | Promise<void>;

const sessionAdmissionPolicies = new Map<string, SessionAdmissionPolicy>();
const SESSION_ADMISSION_POLICY_ID = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/u;

/** For an invariant on every session start, such as a group whose configuration must not drift. */
export function registerSessionAdmissionPolicy(id: string, policy: SessionAdmissionPolicy): void {
  if (!SESSION_ADMISSION_POLICY_ID.test(id)) throw new Error(`Invalid session admission policy ID: ${id}`);
  if (sessionAdmissionPolicies.has(id)) throw new Error(`Session admission policy already registered: ${id}`);
  sessionAdmissionPolicies.set(id, policy);
}

export async function assertSessionAdmitted(input: SessionAdmissionInput): Promise<void> {
  for (const policy of sessionAdmissionPolicies.values()) await policy(input);
}

async function ensureGatewaySession(input: GatewaySessionInput): Promise<GatewaySessionControl> {
  if (gatewayAdmission.state === 'closed') {
    throw new Error(`Gateway session admission is closed: ${gatewayAdmission.reason}`);
  }
  // Before the gateway is asked: no session starts that a registered
  // admission policy refuses.
  const gatewayProvider = getGatewayProvider();
  await assertSessionAdmitted({ disposition: input.disposition ?? 'create', key: input.key });
  const controller = new AbortController();
  const generation = gatewayAdmissionGeneration;
  try {
    const session = { lease: await gatewayProvider.sessions.ensure(input, controller.signal), controller };
    // Asked afresh: it may have closed while the lease was being acquired.
    if (getGatewayAdmission().state === 'closed' || generation !== gatewayAdmissionGeneration) {
      await releaseGatewaySession(session, { kind: 'host-detached', reason: 'admission-closed' });
      throw new Error('Gateway session admission closed while acquiring lease');
    }
    return session;
  } catch (err) {
    controller.abort('ensure-failed');
    throw err;
  }
}

/**
 * Single-shot finalization: only the first terminal event resolves shutdown,
 * and only for the runtime the event belongs to. A terminal event is always
 * bound to the runtime that armed it — a late event from a runtime that a
 * fresh spawn has already replaced resolves its own waiters and touches
 * nothing else (the in-process half of the stale-finish fence).
 */
async function finishAndResolve(
  sessionId: string,
  runtime: ActiveSessionRuntime,
  failure?: SessionFailure,
): Promise<void> {
  if (runtime.finished) return;
  runtime.finished = true;
  if (activeContainers.get(sessionId) !== runtime) {
    log.warn('Ignoring stale session finish — a newer runtime is registered', {
      sessionId,
      containerName: runtime.containerName,
    });
    runtime.resolveFinished();
    return;
  }
  try {
    await finish(sessionId, runtime, failure);
  } finally {
    runtime.resolveFinished();
  }
}

// Fence-read schedule: brief in-line retries (~30s), then the whole
// finalization defers to the resync cadence. A store outage never forces a
// choice between clobbering a newer incarnation and leaking the runtime.
let fenceRetryDelaysMs = [5_000, 10_000, 15_000];
let deferredFinishDelayMs = 60_000;
export function _setFinishFenceScheduleForTesting(retryDelaysMs?: number[], deferDelayMs?: number): void {
  fenceRetryDelaysMs = retryDelaysMs ?? [5_000, 10_000, 15_000];
  deferredFinishDelayMs = deferDelayMs ?? 60_000;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/** Re-run finalization once the store may be back. One timer per runtime. */
function scheduleDeferredFinish(sessionId: string, runtime: ActiveSessionRuntime, failure?: SessionFailure): void {
  if (runtime.deferredFinishScheduled) return;
  runtime.deferredFinishScheduled = true;
  const timer = setTimeout(() => {
    runtime.deferredFinishScheduled = false;
    finish(sessionId, runtime, failure).catch((err: unknown) => {
      log.error('Deferred finalization failed', { sessionId, err });
    });
  }, deferredFinishDelayMs);
  timer.unref?.();
}

async function finish(sessionId: string, runtime: ActiveSessionRuntime, failure?: SessionFailure): Promise<void> {
  const { containerName } = runtime;

  // Durable fence: the claim row is the authority for which incarnation owns
  // this session. A finish racing a fresh spawn — possibly from another
  // process — must not stomp the fresh incarnation's bookkeeping (the status
  // write, the exit callbacks, the claim release are all skipped; only this
  // runtime's own registry entry is dropped).
  if (runtime.claimIncarnation !== undefined) {
    let fenced: boolean | 'unreadable' = 'unreadable';
    /* eslint-disable no-catch-all/no-catch-all -- an unreadable fence defers finalization; it never licenses unfenced writes */
    for (let attempt = 0; attempt <= fenceRetryDelaysMs.length; attempt++) {
      if (attempt > 0) await sleep(fenceRetryDelaysMs[attempt - 1]);
      try {
        const claim = await getSessionClaim(sessionId);
        fenced = claim !== undefined && claim.incarnation !== runtime.claimIncarnation;
        break;
      } catch (err) {
        log.warn('Claim fence check failed', { sessionId, attempt: attempt + 1, err });
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
    if (fenced === 'unreadable') {
      // Fail closed: no status write, no claim release, no exit callbacks —
      // none of it may happen unfenced. The registry entry stays, so wakes
      // see the session as occupied and nothing double-spawns; an unref'd
      // timer re-runs finalization at the resync cadence until the store
      // answers. Exit callbacks are deferred, not dropped — and a pending
      // respawn is carried by its durable stop-intent row even if this
      // process dies first.
      log.warn('Claim fence unreadable — deferring finalization until the store answers', {
        sessionId,
        containerName,
        incarnation: runtime.claimIncarnation,
      });
      scheduleDeferredFinish(sessionId, runtime, failure);
      return;
    }
    if (fenced) {
      log.warn('Ignoring stale session finish — a newer incarnation holds the claim', {
        sessionId,
        containerName,
        staleIncarnation: runtime.claimIncarnation,
      });
      if (activeContainers.get(sessionId) === runtime) {
        activeContainers.delete(sessionId);
      }
      return;
    }
  }

  try {
    await runtime.handle.stop(runtime.stopReason ?? 'runtime-ended');
    runtime.teardownIncomplete = false;
    sessionTeardown.over(sessionId);
  } catch (err) {
    // The claim and the gateway lease stay held until the container is gone.
    runtime.teardownIncomplete = true;
    failedUnlessGatewayClosed(sessionTeardown, sessionId, { sessionId, err });
    scheduleDeferredFinish(sessionId, runtime, failure);
    return;
  }

  try {
    await markContainerStopped(sessionId);
  } catch (err) {
    log.error('Failed to record stopped container', { sessionId, containerName, err });
  }
  try {
    stopSessionWakeWatcher(sessionId);
    /* eslint-disable-next-line no-catch-all/no-catch-all -- best-effort watcher cleanup during container exit */
  } catch (err) {
    log.error('Failed to stop session wake watcher', { sessionId, containerName, err });
  }
  try {
    stopTypingRefresh(sessionId);
  } catch (err) {
    log.error('Failed to stop typing refresh', { sessionId, containerName, err });
  }
  // Nothing waits for the session's questions once its container is gone,
  // so none of them takes an answer any more.
  try {
    await deletePendingQuestionsForSession(sessionId);
  } catch (err) {
    log.error("Failed to drop the session's open questions", { sessionId, containerName, err });
  }

  if (failure && failure.kind !== 'started-then-died') {
    const details = { sessionId, containerName, kind: failure.kind };
    // What waits in the session starts it again; a start that keeps failing is reported there.
    if (failure.retryable) log.warn('Session failed; it can be started again', details);
    else log.error('Session failed', details);
  } else {
    log.info('Session ended', {
      sessionId,
      containerName,
      exitCode: failure && failure.kind === 'started-then-died' ? failure.exitCode : undefined,
    });
  }

  if (activeContainers.get(sessionId) === runtime) {
    activeContainers.delete(sessionId);
  }
  if (runtime.claimIncarnation !== undefined) {
    await releaseClaimQuietly(sessionId, runtime.claimIncarnation);
  }
  try {
    await releaseGatewaySession(runtime.gateway, {
      kind: runtime.teardownIncomplete ? 'host-detached' : 'session-ended',
      reason: runtime.stopReason ?? (failure ? `runtime-${failure.kind}` : 'runtime-ended'),
    });
  } catch (err) {
    log.error('Gateway session release failed', { sessionId, containerName, err });
  }
  void notifyContainerStopped(sessionId);
  for (const callback of runtime.exitCallbacks) {
    try {
      callback();
    } catch (err) {
      log.error('Container exit callback failed', { sessionId, containerName, err });
    }
  }
}

/** Kill a container for a session. */
export function killContainer(sessionId: string, reason: string, onExit?: () => void): void {
  const entry = activeContainers.get(sessionId);
  if (!entry) return;

  if (onExit) {
    entry.exitCallbacks.push(onExit);
  }

  entry.stopReason = reason;
  log.info('Killing container', { sessionId, reason, containerName: entry.containerName });
  void entry.handle.stop(reason).then(
    () => {
      // A handle whose supervision channel is gone (an adopted handle whose
      // attach process belonged to the previous host) would otherwise never
      // finalize, and the session would stay in the registry forever.
      if (!entry.finished) void finishAndResolve(sessionId, entry, undefined);
    },
    (err: unknown) => {
      entry.teardownIncomplete = true;
      log.warn('Failed to stop session; its teardown tries again', { sessionId, reason, err });
      if (!entry.finished) void finishAndResolve(sessionId, entry, undefined);
    },
  );
}

/**
 * Startup reconciliation: adopt what is still alive, stop what is not ours.
 *
 * This replaces the old reap-everything `cleanupOrphans()`. A surviving session
 * used to be destroyed on every host restart and its work recovered only
 * through the DB; now the host re-registers it and delivery resumes. The
 * gateway resolves credentials per request on the host side, so an adopted
 * session's egress keeps working without any per-process state to rebuild.
 */
export async function adoptRunningSessions(): Promise<{ adopted: number; stopped: number }> {
  const driver = getSessionDriver();
  let snapshots: SupervisedSnapshot[];
  try {
    snapshots = await driver.listSessions(INSTALL_SLUG);
  } catch (err) {
    log.warn('Failed to list existing sessions for adoption', { err });
    return { adopted: 0, stopped: 0 };
  }

  let adopted = 0;
  let stopped = 0;
  for (const { handle, phase } of snapshots) {
    const session = handle.key.sessionId ? await getSession(handle.key.sessionId) : undefined;
    const agentGroup = session ? await getAgentGroup(session.agent_group_id) : undefined;
    // The snapshot's phase is the listing's own truth: a corpse arrives as
    // 'terminal' (or not at all), so telling adoptable sessions apart needs
    // no per-handle status() round trip. `stop()` on a corpse is still full
    // teardown — a self-exited runtime needs its residue cleaned up.
    if (!session || !agentGroup || session.status !== 'active' || phase !== 'running') {
      await handle.stop('orphan-at-startup').catch(() => {});
      stopped += 1;
      continue;
    }
    // Claim before adopting: a lost CAS means another live process already
    // owns this session — leave its container strictly alone. A failed claim
    // WRITE also fails closed: an unfenced adoption could stomp a newer
    // claimant's session, while an unadopted-but-running container is safe to
    // leave — the spawn path is claim-first fail-closed too, so nothing can
    // start a duplicate while the store is down, and the wake path reclaims
    // the container (`retryPendingAdoption`) once the store answers.
    let claimIncarnation: number | null;
    /* eslint-disable no-catch-all/no-catch-all -- fail closed: leave the container unadopted and let the wake path retry, never adopt unfenced */
    try {
      claimIncarnation = await claimSessionRun(session.id, handle.name);
    } catch (err) {
      failedUnlessGatewayClosed(sessionAdoption, session.id, { sessionId: session.id, err });
      pendingAdoptions.add(session.id);
      continue;
    }
    /* eslint-enable no-catch-all/no-catch-all */
    if (claimIncarnation === null) {
      log.warn('Session adoption skipped — another live host process holds the claim', { sessionId: session.id });
      continue;
    }
    pendingAdoptions.delete(session.id);
    let gatewaySession: GatewaySessionControl;
    try {
      gatewaySession = await ensureGatewaySession({
        disposition: 'adopt',
        key: handle.key,
        runtimeIdentity: gatewayRuntimeIdentity(handle.key),
        groupName: agentGroup.name,
        containerName: handle.name,
        capabilities: driver.capabilities(),
      });
    } catch (err) {
      log.warn('Gateway could not adopt running session; stopping it', { sessionId: session.id, err });
      await handle.stop('gateway-adoption-failed').catch((stopErr: unknown) => {
        log.error('Surviving container could not be stopped', { sessionId: session.id, err: stopErr });
      });
      await releaseClaimQuietly(session.id, claimIncarnation);
      stopped += 1;
      continue;
    }
    const runtime = registerRuntime(session.agent_group_id, session.id, handle, gatewaySession, handle.name, true);
    runtime.claimIncarnation = claimIncarnation;
    runtime.stopReason = undefined;
    handle.onTerminal((failure) => {
      void finishAndResolve(session.id, runtime, failure);
    });
    if (await stopIfOffNetworkPolicy(session.id, runtime)) {
      stopped += 1;
      continue;
    }
    if (armGatewayAvailability(session.id, gatewaySession)) {
      await runtime.finishedPromise;
      stopped += 1;
      continue;
    }
    await markContainerRunning(session.id);
    adopted += 1;
  }

  await getGatewayProvider().sessions.reapOrphans?.();
  await driver.reapResidue?.(INSTALL_SLUG).catch?.(() => {});
  // Reconcile terminals the watch stream missed while no host was listening —
  // adoption is the one place a full re-list is already cheap, so the hub's
  // resync wires here rather than into new periodic machinery.
  if (isSessionEventsDriver(driver)) await driver.resync(INSTALL_SLUG).catch(() => {});

  if (adopted > 0 || stopped > 0) {
    log.info('Reconciled sessions at startup', { adopted, stopped });
  }

  await honorPendingStopIntents();

  return { adopted, stopped };
}

/**
 * Stop the sessions this process supervises whose session row or agent group
 * no longer exists. The per-session reconcile only visits live rows, so a
 * delete (setup cleanup, `ncl groups delete`) would otherwise leave the
 * container up until the next host restart, where adoption stops it the same
 * way. Containers no process supervises are adoption's job, not this sweep's.
 *
 * Not racy against a legitimate spawn: a runtime is registered only after its
 * session row was read (`spawnContainer`) or checked (adoption), and the rows
 * are read after that, so a missing row was deleted. A spawn still in flight
 * is left for the next tick, once `start()` has returned.
 */
export async function stopOrphanedSessions(): Promise<number> {
  let stopped = 0;
  for (const [sessionId, runtime] of [...activeContainers]) {
    if (wakePromises.has(sessionId) || runtime.stopReason) continue;
    const session = await getSession(sessionId);
    if (session && (await getAgentGroup(session.agent_group_id))) continue;
    log.warn('Stopping container whose session or agent group was deleted', {
      sessionId,
      containerName: runtime.containerName,
    });
    killContainer(sessionId, 'orphaned');
    stopped += 1;
  }
  return stopped;
}

/**
 * Retry adoptions a failed claim write deferred. Without this an idle session's
 * surviving container stays unadopted, and unchecked against the network
 * policy, until a message wakes it. Never spawns; a wake that arrives meanwhile
 * waits on `adoptionRetries`, then wakes as usual.
 */
export async function retryPendingAdoptions(): Promise<void> {
  for (const sessionId of [...pendingAdoptions]) {
    if (activeContainers.has(sessionId) || wakePromises.has(sessionId)) continue;
    const retry = retryPendingAdoption(sessionId)
      .then(
        () => {
          sessionAdoption.over(sessionId);
          containerStart.over(sessionId);
          return true;
        },
        (err: unknown) => {
          failedUnlessGatewayClosed(sessionAdoption, sessionId, { sessionId, err });
          return false;
        },
      )
      .finally(() => adoptionRetries.delete(sessionId));
    adoptionRetries.set(sessionId, retry);
    trackInflightWake(sessionId, retry);
    await retry;
  }
}

/**
 * Honor stop intents that outlived their process. A kill-with-respawn used to
 * live only in a volatile onExit callback: a host dying between the kill and
 * the respawn forgot the restart entirely ("rebuild applied" and nothing came
 * back). The durable `respawn_after_stop` row is consumed here at startup —
 * a session whose container is still up gets its kill re-issued with the
 * respawn re-armed; one without a container gets the respawn directly. The
 * intent clears only once the respawn wake actually succeeds, so a failed
 * wake is retried at the next startup while the sweep retries it sooner.
 */
export async function honorPendingStopIntents(
  wake: (session: Session) => Promise<boolean> = wakeContainer,
): Promise<void> {
  let intents: SessionClaimRow[];
  try {
    intents = await listSessionsWithStopIntent();
  } catch (err) {
    log.warn('Failed to read pending stop intents', { err });
    return;
  }
  for (const intent of intents) {
    if (intent.stop_intent !== 'respawn_after_stop') continue;
    if (pendingAdoptions.has(intent.session_id)) {
      // The session's container is alive but not yet re-fenced; acting on the
      // intent now could kill or respawn the wrong incarnation. The row stays
      // for the next recovery pass.
      log.warn('Deferring stop intent — session awaits claim-fenced adoption', { sessionId: intent.session_id });
      continue;
    }
    const session = await getSession(intent.session_id);
    if (!session || session.status !== 'active') {
      await shadowWrite('stop-intent-clear', () => setStopIntent(intent.session_id, null, new Date().toISOString()));
      continue;
    }
    const respawn = async (): Promise<void> => {
      const woke = await wake(session);
      if (woke) {
        await shadowWrite('stop-intent-clear', () => setStopIntent(session.id, null, new Date().toISOString()));
      }
    };
    if (activeContainers.has(session.id)) {
      // The kill never completed — the container outlived the host that
      // ordered it. Re-issue the kill with the respawn re-armed.
      log.info('Re-issuing interrupted restart', { sessionId: session.id });
      killContainer(session.id, 'restart-intent-recovery', () => void respawn());
    } else {
      await respawn();
    }
  }
}

/**
 * Resolve the provider name for a session:
 *
 *   sessions.agent_provider → container_configs.provider → 'claude'
 *
 * The rule lives in providers/provider-name.ts so host commands that validate
 * against the group's provider (e.g. `--speed`) share it; re-exported here for
 * the spawn path's existing callers.
 */
export { resolveProviderName };

export async function resolveProviderContribution(
  session: Session,
  agentGroup: AgentGroup,
  containerConfig: import('./container-config.js').ContainerConfig,
): Promise<{ provider: string; contribution: ProviderContainerContribution; surfaces?: ProviderSpawnRealization }> {
  const provider = resolveProviderName(session.agent_provider, containerConfig.provider);
  const fn = getProviderContainerConfig(provider);
  const contract = sessionHostContract(provider, containerConfig.capabilities);
  if (!contract && !fn) {
    // Same as before contracts existed: the group spawns with the default
    // (Claude) surfaces. Say so once per spawn so an operator can spot it.
    log.warn('Provider has no registered host contract or adapter; spawning with default surfaces', {
      provider,
      agentGroupId: agentGroup.id,
    });
  }
  const context = {
    sessionDir: sessionDir(agentGroup.id, session.id),
    agentGroupId: agentGroup.id,
    groupDir: path.resolve(GROUPS_DIR, agentGroup.folder),
    selectedSkills: selectedSkillNames(containerConfig),
    hostEnv: process.env,
  };
  if (!contract) return { provider, contribution: fn ? await fn(context) : {} };
  if (contract.legacyHostAdapter === 'required' && !fn) {
    throw new Error(`Provider '${provider}' host contract requires a legacy host adapter`);
  }

  const surfaces = await realizeSessionSurfaces(
    provider,
    contract,
    agentGroup.id,
    context.groupDir,
    context.sessionDir,
    context.selectedSkills,
    {
      legacyOverlay: () => Promise.resolve(fn?.({ ...context, coreOwnsProviderSurfaces: true as const }) ?? {}),
      // The selection the skills are mounted from, so the document inlines
      // exactly the mounted skills' instructions.
      composeProjectDocument: (spec) =>
        composeGroupProjectDoc(agentGroup, context.groupDir, spec, context.selectedSkills),
    },
    Array.isArray(containerConfig.capabilities) && !containerConfig.capabilities.includes('shell'),
  );
  return { provider, contribution: surfaces.contribution, surfaces };
}

/**
 * A group without `conversation-context` keeps its sessions sealed: nothing
 * of one session reaches another, so each state volume that holds
 * conversation state (`ProviderStateVolume.sealedScope`) is realized per
 * session.
 */
function sessionHostContract(provider: string, capabilities: readonly string[]): ProviderHostContract | undefined {
  const contract = getProviderHostContract(provider);
  // A missing list holds nothing, as the runner reads one: the sessions are sealed.
  if (!contract || new Set(capabilities).has(CONVERSATION_CONTEXT_CAPABILITY)) return contract;
  return sealedSessionContract(contract);
}

/**
 * A session that holds a volume on its own also gets its own copy of each
 * file the provider prepares there at group init: written when the session
 * first starts, then reconciled at each start as a group's copy is.
 */
async function realizeSessionSurfaces(
  provider: string,
  contract: ProviderHostContract,
  agentGroupId: string,
  groupDir: string,
  sessionDirectory: string,
  selectedSkills: readonly string[],
  actions: Parameters<typeof realizeProviderSpawnSurfaces>[6],
  shellFree = false,
): Promise<ProviderSpawnRealization> {
  const realization = await realizeProviderSpawnSurfaces(
    provider,
    contract,
    agentGroupId,
    groupDir,
    sessionDirectory,
    selectedSkills,
    actions,
    { shellFree },
  );
  // Through the volume directory's descriptor, as at group init: the session
  // folder is the container's, so a symlink or FIFO planted at a file's name
  // is refused, never followed.
  const volumes = new Map(contract.stateVolumes.map((volume) => [volume.id, volume]));
  for (const file of contract.files) {
    if (file.prepare.operation !== 'create-if-missing') continue;
    if (volumes.get(file.volumeId)?.scope !== 'session') continue;
    initializeFile(provider, file, volumes, agentGroupId, [], sessionDirectory);
  }
  return realization;
}

export async function buildMounts(
  agentGroup: AgentGroup,
  session: Session,
  containerConfig: import('./container-config.js').ContainerConfig,
  provider: string,
  providerContribution: ProviderContainerContribution,
  providerSurfaces?: ProviderSpawnRealization,
): Promise<VolumeMount[]> {
  const projectRoot = process.cwd();

  const contract = sessionHostContract(provider, containerConfig.capabilities);
  // Undeclared payloads stay on the legacy capability gate. Declared payloads
  // are realized below from their contract.
  const defaultSurfaces = !contract && !providerProvidesAgentSurfaces(provider);

  const groupDir = path.resolve(GROUPS_DIR, agentGroup.folder);
  const claudeDir = path.join(DATA_DIR, 'v2-sessions', agentGroup.id, '.claude-shared');
  const sessDir = sessionDir(agentGroup.id, session.id);
  const projectDocument = contract?.projectDocument;
  let lateProjectDocumentMount: VolumeMount | undefined;
  const lateStateVolumeMounts = new Map<string, VolumeMount>();
  const lateSkillViewMounts = new Map<string, VolumeMount[]>();
  const shellFree = Array.isArray(containerConfig.capabilities) && !containerConfig.capabilities.includes('shell');
  let skillBackingPaths = new Map<string, string>();
  if (contract) {
    providerSurfaces ??= await realizeSessionSurfaces(
      provider,
      contract,
      agentGroup.id,
      groupDir,
      sessDir,
      selectedSkillNames(containerConfig),
      {
        legacyOverlay: async () => providerContribution,
        composeProjectDocument: (spec) =>
          composeGroupProjectDoc(agentGroup, groupDir, spec, selectedSkillNames(containerConfig)),
      },
      shellFree,
    );
    skillBackingPaths = providerSurfaces.skillBackingPaths;
  } else if (defaultSurfaces) {
    const selected = selectedSkillNames(containerConfig);
    if (shellFree) {
      sanitizeShellFreeClaudeState(path.join(DATA_DIR, 'v2-sessions', agentGroup.id), ['.claude-shared'], selected);
    }
    syncSkillSymlinks(claudeDir, containerConfig);

    // Compose CLAUDE.md fresh every spawn: every instruction source inlined
    // into one flat file. See `project-doc-compose.ts`.
    await composeGroupProjectDoc(agentGroup, groupDir, DEFAULT_PROJECT_DOC, selected);
  }

  const mounts: VolumeMount[] = [];
  const scope = agentGroup.id;

  // Session workspace: mailbox-selected state plus outbox and heartbeat files.
  mounts.push({ hostPath: sessDir, containerPath: '/workspace', readonly: false, mountClass: 'group-state', scope });
  mounts.push({
    hostPath: sessionContextPath(agentGroup.id, session.id),
    containerPath: '/app/.nanoclaw-session.json',
    readonly: true,
    mountClass: 'group-state',
    scope,
  });
  const appManifestsDir = path.join(DATA_DIR, 'v2-sessions', agentGroup.id, '.app-manifests');
  if (fs.existsSync(appManifestsDir)) {
    mounts.push({
      hostPath: appManifestsDir,
      containerPath: '/app/.app-manifests',
      readonly: true,
      mountClass: 'group-state',
      scope,
    });
  }

  // Agent group folder at /workspace/agent (RW for working files + shared memory)
  mounts.push({
    hostPath: groupDir,
    containerPath: '/workspace/agent',
    readonly: false,
    mountClass: 'group-state',
    scope,
  });

  // container.json — nested RO mount on top of RW group dir so the agent can
  // read its config but cannot modify it. Composed per group, so 'group-state'
  // read-only rather than 'install-surface': the install-surface rule is an
  // enumerated release-surface allowlist, and this path is under the group.
  const containerJsonPath = path.join(groupDir, 'container.json');
  if (fs.existsSync(containerJsonPath)) {
    mounts.push({
      hostPath: containerJsonPath,
      containerPath: '/workspace/agent/container.json',
      readonly: true,
      mountClass: 'group-state',
      scope,
    });
  }

  // Stamped plugin content is immutable at runtime (the Agent Plugins
  // contract: writes go to plugin-data/, which stays RW via the group mount).
  // Same nested-RO pattern as container.json; initGroupFilesystem creates the
  // dir before mounts are built, so the mount is unconditional.
  //
  // Classed 'install-surface' rather than 'group-state' because what is stamped
  // here is code the agent EXECUTES, and install-surface is the only class
  // whose read-only rule is enforced instead of chosen. It lives under the
  // group folder rather than an install root, so the mount policy pins it
  // through the group-folder label — see `stampedPluginsRoot`.
  mounts.push({
    hostPath: path.join(groupDir, 'plugins'),
    containerPath: CONTAINER_PLUGINS_DIR,
    readonly: true,
    mountClass: 'install-surface',
    scope,
  });

  // The composed project document — one nested RO mount on top of the RW group
  // dir, holding the full text of every instruction source. `container/CLAUDE.md`
  // is read on the host at compose time, so nothing needs it inside the container.
  const composedProjectDocument = path.join(groupDir, projectDocument?.fileName ?? DEFAULT_PROJECT_DOC.fileName);
  if ((projectDocument || defaultSurfaces) && fs.existsSync(composedProjectDocument)) {
    const mount = {
      hostPath: composedProjectDocument,
      containerPath: projectDocument?.containerPath ?? '/workspace/agent/CLAUDE.md',
      readonly: true,
      mountClass: projectDocument?.mountClass ?? 'group-state',
      scope,
    } satisfies VolumeMount;
    if (mount.mountClass === 'allowlisted-extra') lateProjectDocumentMount = mount;
    else mounts.push(mount);
  }

  // Per-group .claude-shared at /home/node/.claude (provider state, settings,
  // skill symlinks). Per agent group, not per session, except for a group
  // whose sessions are sealed (see `sessionHostContract`).
  if (contract) {
    for (const volume of contract.stateVolumes) {
      const hostPath = providerStateVolumePath(volume, agentGroup.id, sessDir);
      const mount = {
        hostPath,
        containerPath: volume.containerPath,
        readonly: volume.mode === 'ro',
        mountClass: volume.mountClass,
        scope,
      } satisfies VolumeMount;
      if (mount.mountClass === 'allowlisted-extra') lateStateVolumeMounts.set(volume.id, mount);
      else mounts.push(mount);
    }
    for (const view of contract.skillViews) {
      const hostPath = skillBackingPaths.get(view.backingId);
      if (!hostPath)
        throw new Error(`Provider '${provider}' skill view references unknown backing '${view.backingId}'`);
      const mount = {
        hostPath,
        containerPath: view.containerPath,
        readonly: view.mode === 'ro',
        mountClass: view.mountClass,
        scope,
      } satisfies VolumeMount;
      if (mount.mountClass === 'allowlisted-extra') {
        const backingMounts = lateSkillViewMounts.get(view.backingId) ?? [];
        backingMounts.push(mount);
        lateSkillViewMounts.set(view.backingId, backingMounts);
      } else {
        mounts.push(mount);
      }
    }
  } else if (defaultSurfaces) {
    mounts.push({
      hostPath: claudeDir,
      containerPath: '/home/node/.claude',
      readonly: false,
      mountClass: 'group-state',
      scope,
    });
  }

  // Shared agent-runner source — read-only, same code for all groups.
  const agentRunnerSrc = path.join(projectRoot, 'container', 'agent-runner', 'src');
  mounts.push({
    hostPath: agentRunnerSrc,
    containerPath: '/app/src',
    readonly: true,
    mountClass: 'install-surface',
    scope,
  });

  // Shared skills — read-only, symlinks in .claude-shared/skills/ point here.
  const skillsSrc = path.join(projectRoot, 'container', 'skills');
  if (fs.existsSync(skillsSrc)) {
    mounts.push({
      hostPath: skillsSrc,
      containerPath: '/app/skills',
      readonly: true,
      mountClass: 'install-surface',
      scope,
    });
  }

  // Additional mounts from container config — already vetted by the allowlist.
  if (containerConfig.additionalMounts && containerConfig.additionalMounts.length > 0) {
    const validated = validateAdditionalMounts(containerConfig.additionalMounts, agentGroup.name);
    mounts.push(...validated.map((m) => ({ ...m, mountClass: 'allowlisted-extra' as const, scope })));
  }

  // Declared allowlisted-extra surfaces replace the old callback contribution
  // at the same late slot, in the spawn order derived from resource kinds.
  if (contract) {
    for (const volume of contract.stateVolumes) {
      const mount = lateStateVolumeMounts.get(volume.id);
      if (mount) mounts.push(mount);
    }
    for (const backing of contract.skillBackings) {
      mounts.push(...(lateSkillViewMounts.get(backing.id) ?? []));
    }
    if (lateProjectDocumentMount) mounts.push(lateProjectDocumentMount);
  }

  // Provider-contributed mounts (e.g. opencode-xdg). Vetted upstream by the
  // in-tree provider registration, which is exactly the 'allowlisted-extra'
  // contract — classing them group-state would deny any provider whose state
  // root sits outside the group subtree.
  if (!contract && providerContribution.mounts) {
    mounts.push(...providerContribution.mounts.map((m) => ({ ...m, mountClass: 'allowlisted-extra' as const, scope })));
  }

  return mounts;
}

/** VolumeMount (host vocabulary) → MountSpec (seam vocabulary). */
export function toMountSpecs(mounts: readonly VolumeMount[], defaultScope: string): MountSpec[] {
  return mounts.map((mount) => ({
    class: mount.mountClass ?? 'allowlisted-extra',
    hostPath: mount.hostPath,
    containerPath: mount.containerPath,
    mode: mount.readonly ? ('ro' as const) : ('rw' as const),
    groupScope: mount.scope ?? defaultScope,
  }));
}

export interface ComposeSessionSpecInput {
  agentGroup: AgentGroup;
  session: Session;
  containerName: string;
  mounts: VolumeMount[];
  containerConfig: import('./container-config.js').ContainerConfig;
  contribution: ProviderContainerContribution;
  /**
   * The gateway provider's typed per-session contribution. No argv-shaped
   * input reaches composition anymore: network selection is driver-private,
   * and everything the gateway used to append as raw flags arrives here as
   * env, mounts, and (capability-gated) auxiliary containers.
   */
  gateway: GatewayContribution;
  /** Non-secret configuration supplied by the selected mailbox implementation. */
  mailboxEnvironment: Record<string, string>;
}

/**
 * One source per target: contributed mounts shadow composed mounts on a
 * containerPath collision (a gateway-served stub landing inside a composed
 * tree replaces that path's source — the effect Docker's last-wins `-v` rule
 * used to produce, resolved here so the spec a driver sees is collision-free
 * and `validateSpec` can refuse ambiguity outright).
 */
export function mergeMounts(composed: MountSpec[], contributed: MountSpec[]): MountSpec[] {
  const contributedTargets = new Set(contributed.map((m) => m.containerPath));
  return [...composed.filter((m) => !contributedTargets.has(m.containerPath)), ...contributed];
}

/**
 * Compose the session spec. This is the tail of the old `buildContainerArgs`,
 * with argv assembly removed: the host says what a session *is*, the driver
 * says how it is realized.
 */
export function composeSessionSpec(input: ComposeSessionSpecInput): SessionSpec {
  const { agentGroup, session, containerName, mounts, containerConfig, contribution, gateway, mailboxEnvironment } =
    input;

  const env: Record<string, string> = {
    TZ: containerConfig.timezone ?? TIMEZONE,
    ...mailboxEnvironment,
  };
  // The contributed lane (ContainerSpec.contributedEnv): registry-sourced env,
  // exempt from the credential-NAME check and still refused credential VALUES.
  // The model provider's contribution fills first, the gateway's second — a
  // gateway wins a key collision, the override the old raw-argv append got
  // from Docker's last-wins rule.
  const contributedEnv: Record<string, string> = {
    ...(contribution.env ?? {}),
    ...(gateway.env ?? {}),
  };
  // Modules' settings for this group (src/container-env.ts) join the lane
  // last, and only add: one that would override a key composed above, or the
  // HOME set below, refuses the spawn rather than silently winning.
  Object.assign(
    contributedEnv,
    composeContainerEnv(
      { agentGroupId: agentGroup.id, capabilities: new Set(containerConfig.capabilities) },
      new Set(['HOME', ...Object.keys(env), ...Object.keys(contributedEnv)]),
    ),
  );

  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  // The spec contract (drivers/types.ts, `runAs`): the identity that must read
  // 0600 host-owned material is explicit in the spec for every non-root host,
  // never inherited from an image USER. uid 1000 matches the agent image's
  // node user, so the Docker realization is a no-op there — but a driver whose
  // auxiliary image runs as 65532 needs it said, or that container cannot open
  // its own 0600 session material. uid 0 stays excluded: the hardened posture pins
  // non-root, and Docker's root behavior is unchanged trunk behavior.
  // HOME travels with the mapping, exactly as it did in the old argv: a uid
  // the image has no passwd entry for resolves HOME to '/', and the provider
  // SDK's `mkdir ~/.claude` dies EACCES; /home/node is chmod 777 in the agent
  // image, so it is writable by any uid under both drivers.
  const runAs = hostUid != null && hostUid !== 0 ? { uid: hostUid, gid: hostGid ?? hostUid } : undefined;
  if (runAs) env.HOME = '/home/node';

  const agent: ContainerSpec = {
    role: 'agent',
    // Composition resolves the image; drivers never build and never resolve.
    image: containerConfig.imageTag || CONTAINER_IMAGE,
    env,
    // Run the v2 entry point directly (no tsc, no stdin). The driver maps the
    // 'standard' posture's PID-1 requirement onto this: Docker adds `--init`.
    command: ['bash', '-c'],
    args: ['cd /app && exec bun --config=/dev/null run /app/src/index.ts'],
    mounts: mergeMounts(toMountSpecs(mounts, agentGroup.id), gateway.mounts ?? []),
    contributedEnv,
  };

  // The folder label (D9) rides the spec so an admission-side check can pin
  // the `groups/<folder>` mount subtree to the session that carries it — the
  // id→folder mapping lives only in the central DB, which no admission-side
  // check can read. It is VERBATIM by contract, deliberately the opposite of
  // the projection lineage labels get: the policy pins hostPaths by
  // concatenating this label into the required prefix
  // (`path.startsWith(GROUPS + '/' + label + '/')` shape), and no
  // admission-side check can invert a hash-suffix projection — a projected
  // value would have the policy compare the real folder against a truncated
  // stand-in and deny every session of the group while naming the wrong
  // culprit. So a folder no driver can carry verbatim refuses HERE, loudly
  // and non-retryably, where the error can say what is actually wrong.
  if (!labelValueLegal(agentGroup.folder)) {
    throw specInvalid(
      `group folder '${agentGroup.folder}' cannot be carried verbatim as the ${GROUP_FOLDER_LABEL} label ` +
        `(label values: <=63 bytes of [A-Za-z0-9._-], alphanumeric at both ends); admission joins ` +
        `on this label verbatim so it is never projected — rename the group folder ` +
        `(\`bun scripts/detect-driver-migration.ts\` enumerates affected groups and the fix)`,
    );
  }

  return {
    key: { installSlug: INSTALL_SLUG, agentGroupId: agentGroup.id, sessionId: session.id },
    labels: { ...gateway.labels, 'nanoclaw-container-name': containerName, [GROUP_FOLDER_LABEL]: agentGroup.folder },
    // The gateway's auxiliary containers ride beside the agent; capability-
    // gated in the spawn path before composition ever runs.
    containers: [agent, ...(gateway.containers ?? [])],
    network: 'shared-private',
    networkAccess: gateway.networkAccess,
    hardening: 'standard',
    resources: {
      cpus: CONTAINER_CPU_LIMIT || undefined,
      memoryMb: parseMemoryMb(CONTAINER_MEMORY_LIMIT),
      pidsLimit: parsePidsLimit(CONTAINER_PIDS_LIMIT),
      shmSizeMb: SHM_SIZE_MB,
    },
    // The group's configured tier; the driver refuses one it cannot realize
    // (validateSpec, against capabilities().isolationTiers).
    runtimeTier: containerConfig.runtimeTier ?? 'container',
    runAs,
    stopGraceSeconds: STOP_GRACE_SECONDS,
  };
}

/**
 * `CONTAINER_MEMORY_LIMIT` is an operator-facing docker size string ("8g",
 * "512m"). Empty stays undefined — no cap, today's behavior.
 *
 * A bare number is bytes, which is Docker's own rule and therefore what an
 * operator's existing value already means. It is preserved rather than
 * reinterpreted as megabytes: guessing the friendlier meaning would quietly
 * multiply a limit by a million.
 */
export function parseMemoryMb(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(value.trim());
  if (!match) {
    // Fail-closed, like the raw pass-through this replaced: an invalid value
    // used to make Docker reject the spawn, and returning undefined here would
    // silently REMOVE the operator's cap instead — the one wrong direction for
    // a resource limit to fail in.
    throw specInvalid(`CONTAINER_MEMORY_LIMIT '${value}' is not a docker size string ("8g", "512m", "1073741824")`);
  }
  const size = Number(match[1]);
  if (!Number.isFinite(size)) {
    throw specInvalid(`CONTAINER_MEMORY_LIMIT '${value}' is not a docker size string ("8g", "512m", "1073741824")`);
  }
  if (size === 0) return undefined; // Docker's own meaning for 0: no cap.
  switch (match[2].toLowerCase()) {
    case 'g':
      return Math.floor(size * 1024);
    case 'k':
      return Math.max(1, Math.floor(size / 1024));
    case 'b':
    case '':
      return Math.max(1, Math.floor(size / (1024 * 1024)));
    default:
      return Math.floor(size);
  }
}

/** cgroups v2 rejects a pids limit of 0 with EINVAL, so blank/0/garbage means no cap. */
export function parsePidsLimit(value: string): number | undefined {
  const pids = Number(value);
  return Number.isFinite(pids) && pids > 0 ? Math.floor(pids) : undefined;
}

/**
 * Sync skill symlinks in .claude-shared/skills/ to match the container.json
 * selection. Each symlink points to a container path (/app/skills/<name>) so
 * it's dangling on the host but valid inside the container.
 *
 * Not the mechanism the composer stopped using: skill discovery is a directory
 * scan that follows a link wherever it lands, and only `@` imports are gated on
 * resolving inside the project directory.
 */
export function syncSkillSymlinks(
  claudeDir: string,
  containerConfig: import('./container-config.js').ContainerConfig,
): string[] {
  // Same body as the declared-contract path; real (non-symlink) entries are
  // either a template overlay (intentional; see src/group-skills.ts) or a stale
  // pre-refactor skill copy that shadows the shared skill (#3001), so the
  // skip is surfaced as a warning.
  const selected = selectedSkillNames(containerConfig);
  syncSharedSkillLinks(claudeDir, ['skills'], selected, true);
  return selected;
}

/**
 * Resolve the group's skill selection to concrete names — `'all'` recomputes
 * from `container/skills/` so newly-added upstream skills appear automatically.
 */
function selectedSkillNames(containerConfig: import('./container-config.js').ContainerConfig): string[] {
  const sharedSkillsDir = path.join(process.cwd(), 'container', 'skills');
  const available = fs.existsSync(sharedSkillsDir)
    ? fs.readdirSync(sharedSkillsDir).filter((e) => {
        try {
          return fs.statSync(path.join(sharedSkillsDir, e)).isDirectory();
        } catch {
          return false;
        }
      })
    : [];
  const selected = containerConfig.skills === 'all' ? available : containerConfig.skills;
  // Capabilities bound the selection: a group is never handed a skill for a
  // tool it does not hold, nor the gateway's skill without a way to use it.
  const grants = new Set(containerConfig.capabilities);
  return selectGatewayAgentSkills(skillsWithinCapabilities(selected, grants), teachesGateway(grants));
}

// Argument lists, not shell strings: DATA_DIR is the install folder, which may hold spaces.
const execFileAsync = promisify(execFile);

// One image job per group at a time: the stale check, `--rebuild` and
// install_packages all write the same tag through the same Dockerfile path.
const groupImageJobs = new Map<string, Promise<void>>();

function runGroupImageJob(agentGroupId: string, job: () => Promise<void>): Promise<void> {
  const next = (groupImageJobs.get(agentGroupId) ?? Promise.resolve()).catch(() => undefined).then(job);
  groupImageJobs.set(agentGroupId, next);
  void next
    .finally(() => {
      if (groupImageJobs.get(agentGroupId) === next) groupImageJobs.delete(agentGroupId);
    })
    .catch(() => undefined);
  return next;
}

/** Build a per-agent-group Docker image with custom packages. */
export function buildAgentGroupImage(agentGroupId: string): Promise<void> {
  return runGroupImageJob(agentGroupId, () => buildAgentGroupImageNow(agentGroupId));
}

const DERIVED_FROM_LABEL = 'dev.nanoclaw.derived-from';

/** Agent image id a group's rebuild last failed on, so each spawn does not retry the same failing build. */
const failedGroupImageRefreshes = new Map<string, string>();
const queuedGroupImageRefreshes = new Map<string, Promise<void>>();

async function inspectImage(ref: string, format: string): Promise<string | null> {
  try {
    // Bounded: a hung daemon must not hold the group's job queue forever.
    const { stdout } = await execFileAsync(CONTAINER_RUNTIME_BIN, ['image', 'inspect', '--format', format, ref], {
      timeout: 30_000,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

let autoGroupImageRefresh = true;

/** Control automatic background rebuilds of stale per-group images on startup and spawn. */
export function setAutoGroupImageRefresh(enabled: boolean): void {
  autoGroupImageRefresh = enabled;
}

/**
 * Rebuild a group's own image when it was layered onto an older agent image.
 * Updates and setup rebuild only the agent image, and spawn prefers the group's
 * pin, so the group would keep the old tools and agent-runner dependencies
 * under new agent-runner source. Never throws: on failure the group keeps its
 * current image, as it did before this check existed.
 */
export function refreshStaleGroupImage(agentGroupId: string, imageTag: string | null | undefined): Promise<void> {
  if (!autoGroupImageRefresh) return Promise.resolve();
  const derivedTag = `${CONTAINER_IMAGE_BASE}:${agentGroupId}`;
  // A pin to any other image is the operator's choice, not something this host built.
  if (imageTag !== derivedTag) return Promise.resolve();
  // A check that has not started yet reads the newest state anyway, so share it.
  const queued = queuedGroupImageRefreshes.get(agentGroupId);
  if (queued) return queued;
  const refresh = refreshGroupImageNow(agentGroupId, derivedTag).finally(() => {
    if (queuedGroupImageRefreshes.get(agentGroupId) === refresh) queuedGroupImageRefreshes.delete(agentGroupId);
  });
  queuedGroupImageRefreshes.set(agentGroupId, refresh);
  return refresh;
}

async function refreshGroupImageNow(agentGroupId: string, derivedTag: string): Promise<void> {
  try {
    if (!getSessionDriver().capabilities().imageBuild) return;
    await runGroupImageJob(agentGroupId, async () => {
      queuedGroupImageRefreshes.delete(agentGroupId);
      // Re-read: a queued job can run after the operator re-pinned the group.
      const row = await getContainerConfig(agentGroupId);
      if (row?.image_tag !== derivedTag) return;
      // All packages removed but the pin kept: the build would refuse on every
      // agent image change, so the group keeps its image as before this check.
      if (
        (JSON.parse(row.packages_apt) as string[]).length === 0 &&
        (JSON.parse(row.packages_npm) as string[]).length === 0
      ) {
        return;
      }
      const baseId = await inspectImage(CONTAINER_IMAGE, '{{.Id}}');
      if (!baseId) return;
      const builtOn = await inspectImage(derivedTag, `{{index .Config.Labels "${DERIVED_FROM_LABEL}"}}`);
      if (builtOn === baseId || failedGroupImageRefreshes.get(agentGroupId) === baseId) return;
      log.info('Group image was built on an older agent image, rebuilding it', {
        agentGroupId,
        imageTag: derivedTag,
        builtOn,
        baseId,
      });
      try {
        // The pin already names this tag; writing it again could undo a re-pin made during the build.
        await buildAgentGroupImageNow(agentGroupId, { pin: false });
        failedGroupImageRefreshes.delete(agentGroupId);
      } catch (err) {
        failedGroupImageRefreshes.set(agentGroupId, baseId);
        throw err;
      }
    });
  } catch (err) {
    log.warn('Could not rebuild the group image on the current agent image; the group keeps its old image', {
      agentGroupId,
      fix: `ncl groups restart --id ${agentGroupId} --rebuild`,
      err,
    });
  }
}

/** Startup pass, so groups are usually current before their first message after an update. */
export async function refreshStaleGroupImages(): Promise<void> {
  if (!autoGroupImageRefresh) return;
  let rows: Awaited<ReturnType<typeof getAllContainerConfigs>>;
  try {
    rows = await getAllContainerConfigs();
  } catch (err) {
    log.warn('Could not list group images to check', { err });
    return;
  }
  for (const row of rows) await refreshStaleGroupImage(row.agent_group_id, row.image_tag);
}

async function buildAgentGroupImageNow(agentGroupId: string, { pin = true } = {}): Promise<void> {
  const agentGroup = await getAgentGroup(agentGroupId);
  if (!agentGroup) throw new Error('Agent group not found');

  const configRow = await getContainerConfig(agentGroup.id);
  if (!configRow) throw new Error('Container config not found');
  const aptPackages = JSON.parse(configRow.packages_apt) as string[];
  const npmPackages = JSON.parse(configRow.packages_npm) as string[];
  if (aptPackages.length === 0 && npmPackages.length === 0) {
    throw new Error('No packages to install. Use install_packages first.');
  }
  for (const pkg of aptPackages) validateAptPackageName(pkg);
  for (const pkg of npmPackages) validateNpmPackageName(pkg);

  // Image building is not on the runtime path (drivers never build) and shells
  // the local Docker daemon. Both call sites gate on the `imageBuild`
  // capability; this is the backstop for any future caller that forgets.
  if (!getSessionDriver().capabilities().imageBuild) {
    throw new Error('Per-agent-group image builds are unavailable on this runtime driver');
  }

  // Which bytes this is built on. Recorded on the derived image so an operator
  // can tell which base a group's packages were layered onto — the image id
  // rather than a RepoDigest, because a locally built base has no RepoDigest at
  // all and an id is unambiguous either way.
  // Empty is non-fatal: the build below fails on its own if the base is really absent.
  const baseId = (await inspectImage(CONTAINER_IMAGE, '{{.Id}}')) ?? '';

  let dockerfile = `FROM ${CONTAINER_IMAGE}\nUSER root\n`;
  if (aptPackages.length > 0) {
    dockerfile += `RUN apt-get update && apt-get install -y ${aptPackages.join(' ')} && rm -rf /var/lib/apt/lists/*\n`;
  }
  if (npmPackages.length > 0) {
    // pnpm skips build scripts unless packages are allowlisted. Append each
    // to /root/.npmrc (base image sets it up for agent-browser) so packages
    // with postinstall — e.g. playwright, puppeteer, native addons — don't
    // install silently broken.
    const allowlist = npmPackages.map((p) => `echo 'only-built-dependencies[]=${p}' >> /root/.npmrc`).join(' && ');
    dockerfile += `RUN ${allowlist} && pnpm install -g ${npmPackages.join(' ')}\n`;
  }
  dockerfile += 'USER node\n';

  // Overwrite the provenance label rather than letting it be inherited.
  //
  // `dev.nanoclaw.image-source` is documented as the one claim a retag cannot
  // forge, and --status treats it as the trustworthy answer. But a derived
  // build inherits the base's labels, so without this a group that has just
  // added arbitrary apt/npm packages would keep asserting `hardened` — the
  // vendor's claim, over bytes the vendor never saw. `derived` is the honest
  // answer, and `derived-from` says what it was layered onto.
  dockerfile += 'LABEL dev.nanoclaw.image-source="derived"\n';
  if (baseId) dockerfile += `LABEL dev.nanoclaw.derived-from="${baseId}"\n`;

  const imageTag = `${CONTAINER_IMAGE_BASE}:${agentGroupId}`;

  log.info('Building per-agent-group image', { agentGroupId, imageTag, apt: aptPackages, npm: npmPackages });

  const tmpDockerfile = path.join(DATA_DIR, `Dockerfile.${agentGroupId}`);
  fs.writeFileSync(tmpDockerfile, dockerfile);
  try {
    // Awaited async exec so the single-threaded host stays responsive during
    // the build (can take minutes) instead of blocking on execSync.
    await execFileAsync(CONTAINER_RUNTIME_BIN, ['build', '-t', imageTag, '-f', tmpDockerfile, '.'], {
      cwd: DATA_DIR,
      timeout: 900_000,
    });
  } finally {
    fs.unlinkSync(tmpDockerfile);
  }

  // Store the image tag in the DB
  if (pin) await updateContainerConfigScalars(agentGroup.id, { image_tag: imageTag });

  log.info('Per-agent-group image built', { agentGroupId, imageTag });
}
