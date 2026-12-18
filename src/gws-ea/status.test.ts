/**
 * `list` and `status` observe assistants built as create leaves them: a
 * registry reservation and journal, a Git checkout detached at its release
 * with its marker and runtime, the release receipt, and the OneCLI Compose
 * file. The host, service manager, Docker, and OneCLI are faked at their
 * boundaries; Git and SQLite are real.
 */
import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { writePrivate } from '../community-portal/private-file.js';
import { getInstallScopedNames } from '../install-slug.js';
import { parseIsoTimestamp } from '../mailbox/model.js';
import { formatLocalTime } from '../timezone.js';
import { parseInvocation } from './command-parser.js';
import releaseTracks from './release-tracks.json' with { type: 'json' };
import { LoginKey } from '../modules/gws-ea-browser/login-key.js';
import * as browserAvailability from '../modules/gws-ea-browser/availability.js';
import * as connectorInspection from './connector-inspection.js';
import { useAvailableBrowser } from '../modules/gws-ea-browser/testing/browser-runtime.js';
import { googleCredentialFor } from '../modules/gws-ea-google/grant.js';
import { googleSecretMetadata } from '../modules/gws-ea-google/testing/onecli.js';
import { deriveGcpClaims } from './gcp-identity.js';
import { acquireInstanceOperation, reserveInstance } from './journal.js';
import { createOnecliRuntimeLayout, renderOnecliCompose } from './onecli-compose.js';
import { wrapperImageTag } from './onecli-gateway-image.js';
import {
  advanceOperation,
  admitInstanceCommand,
  beginOperation,
  beginOperationReturn,
  closeOperationFailed,
  commitOperationRelease,
  type OperationFollowUp,
  type OperationIntent,
  type OperationKind,
  type OperationPhase,
  type SnapshotManifest,
} from './operation.js';
import { instanceRuntimeFile, resolveControlPlanePaths, type ControlPlanePaths } from './paths.js';
import { PRESENT } from './phases.js';
import type { PrincipalBinding } from './principal.js';
import { runSanitizedCommand, type SanitizedCommand } from './process.js';
import { redact } from './redact.js';
import { operationName } from './release-layout.js';
import { claimInstanceWeb, writeInstanceMarker } from './registry.js';
import type { NextAction } from './result.js';
import {
  createInstanceRuntimeConfig,
  persistInstanceRuntime,
  type HostStatusHelpers,
  type InstanceRuntimeConfig,
} from './service.js';
import type { NanoclawServiceHelpers } from './service-control.js';
import {
  PROBE_NAMES,
  runListCommand,
  runStatusCommand,
  type ReadOnlyCommandRuntime,
  type StatusObservers,
} from './status.js';
import { commitAll, git } from './testing/cutover-fixture.js';
import { expectResultContract } from './testing/result-contract.js';
import { GwsEaError, releaseOf, type InstanceReservation, type ReleaseCoordinates } from './types.js';
import { resolveUpdateIntent } from './update.js';
import type { LatestDelivery } from './verify.js';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const DOCKER = 'unix:///var/run/docker.sock';
const PINS = { gateway: '1.45.0' } as const;
const CREDENTIAL = { name: 'Anthropic', type: 'anthropic', hostPattern: 'api.anthropic.com', headerName: 'x-api-key' };
const MAIN = 'ag-main';
const EXTERNAL_EMAIL = 'ag-external-email';
const SESSION = 'sess-principal';
const NOW = new Date('2026-09-28T14:30:00.000Z');
const DELIVERED_AT = '2026-09-28T14:00:00.000Z';
const SENTINEL = 'sentinel-secret-value-7f3a9c';

/** The fields `list --json` prints for each assistant, in order, as its help documents them. */
const LIST_FIELDS = [
  'instance_id',
  'account',
  'track',
  'deployed_commit',
  'phase',
  'release',
  'service',
  'operation',
  'removal_in_progress',
] as const;

/** The fields `status --json` prints, in order, as its help documents them. */
const STATUS_FIELDS = [
  'instance_id',
  'observed_at',
  'phase',
  'registry',
  'operation',
  'removal_in_progress',
  'release',
  'connectors',
  'rollback',
  'schema',
  'main_turn',
  'connections',
  'probes',
] as const;

/** A schema fingerprint as `status` prints it. */
const FINGERPRINT = /^sha256:[0-9a-f]{64}$/u;

interface Machine {
  readonly root: string;
  readonly paths: ControlPlanePaths;
  /** The tool's checkout: every assistant here runs its first release. */
  readonly tool: string;
  readonly release: string;
}

async function machine(): Promise<Machine> {
  useAvailableBrowser();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'gws-ea-status-')));
  roots.push(root);
  const paths = resolveControlPlanePaths({
    configRoot: path.join(root, 'config'),
    stateRoot: path.join(root, 'state'),
  });
  const tool = path.join(root, 'tool');
  await mkdir(tool);
  git(tool, 'init', '--quiet', '-b', releaseTracks.dogfood);
  await writeFile(path.join(tool, '.gitignore'), 'data/\nlogs/\ngroups/\n.env\n');
  await writeFile(path.join(tool, 'release.txt'), 'first\n');
  return { root, paths, tool, release: commitAll(tool, 'first release') };
}

async function nextRelease(host: Machine): Promise<string> {
  await writeFile(path.join(host.tool, 'release.txt'), 'second\n');
  return commitAll(host.tool, 'second release');
}

interface AssistantOptions {
  readonly label: string;
  readonly port: number;
  /** The repository it was created from and the release it runs: the tool's first release unless given. */
  readonly from?: { readonly repository: string; readonly commit: string };
}

/** Each fixture assistant's machine paths, by instance ID. */
const machineOf = new Map<string, ControlPlanePaths>();

/** The assistant's live link, which the host's status and `ncl` run through. */
function liveOf(reservation: InstanceReservation): string {
  return machineOf.get(reservation.instance_id)!.checkoutRoot(reservation.instance_id);
}

/** The assistant's physical state, which holds NanoClaw's `data`. */
function stateOf(reservation: InstanceReservation): string {
  return machineOf.get(reservation.instance_id)!.instanceLayout(reservation.instance_id).state;
}

async function keepReleaseReceipt(paths: ControlPlanePaths, instanceId: string, commit: string, gateway: string) {
  const receipt = paths.releasePreflightFile(instanceId, commit);
  await writePrivate(receipt, {
    schema_version: 1,
    instance_id: instanceId,
    deployed_commit: commit,
    provider: 'claude',
    providerCredential: CREDENTIAL,
    packageManager: 'pnpm@10.34.5',
    onecli: { gateway, sdk: '0.4.0' },
  });
}

/**
 * An assistant create finished: its reservation, its release live, its marker and runtime in its state, its
 * release receipt, and its Compose file.
 */
async function assistant(
  host: Machine,
  { label, port, from = { repository: host.tool, commit: host.release } }: AssistantOptions,
): Promise<InstanceReservation> {
  const { paths } = host;
  const instanceId = randomUUID();
  const reserved = await reserveInstance(paths, {
    instance_id: instanceId,
    source_remote: from.repository,
    release_track: 'dogfood',
    deployed_commit: from.commit,
    allocated_ports: { onecli_app: port + 1, onecli_gateway: port + 2 },
    exclusive_resource_claims: {
      ...deriveGcpClaims(instanceId),
      gcp_account: 'operator@example.test',
      workspace_email: `${label}@example.test`,
      onecli_project: `gws-ea-${instanceId.replaceAll('-', '')}`,
    },
  });
  machineOf.set(instanceId, paths);
  const release = from.commit.slice(0, 8);
  const checkout = paths.instanceLayout(instanceId).release(release);
  git(host.root, 'clone', '--quiet', from.repository, checkout);
  git(checkout, 'checkout', '--quiet', '--detach', from.commit);
  await symlink(release, paths.checkoutRoot(instanceId));
  await writeInstanceMarker(paths, instanceId);
  const onecli = createOnecliRuntimeLayout({
    instanceId,
    instanceRoot: paths.instanceRoot(instanceId),
    project: reserved.exclusive_resource_claims.onecli_project,
    appPort: reserved.allocated_ports.onecli_app,
    gatewayPort: reserved.allocated_ports.onecli_gateway,
    dockerEndpoint: DOCKER,
  });
  await persistInstanceRuntime(
    createInstanceRuntimeConfig(paths, reserved, onecli, {
      nodePath: process.execPath,
      homeDirectory: host.root,
      selectedProvider: 'claude',
      dockerEndpoint: DOCKER,
    }),
    () => undefined,
  );
  await keepReleaseReceipt(paths, instanceId, from.commit, PINS.gateway);
  await mkdir(onecli.rootDirectory, { recursive: true, mode: 0o700 });
  await writeFile(onecli.composeFile, renderOnecliCompose(onecli, PINS, wrapperImageTag('0'.repeat(16))), {
    mode: 0o600,
  });
  return reserved;
}

/** The principal bind_principal bound through the DM the assistant opened. */
function principal(): PrincipalBinding {
  return {
    userId: 'gchat:users/2001',
    messagingGroupId: 'mg-principal',
    platformId: 'gchat:spaces/dm-principal',
    boundAt: new Date().toISOString(),
  };
}

/** The rollback point an update left: the release it left, and the snapshot it took, whose schema is `manifest`. */
async function keepRollbackPoint(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  commit: string,
  manifest: SnapshotManifest = MANIFEST,
  gateway: string = PINS.gateway,
): Promise<void> {
  await keepReleaseReceipt(paths, reservation.instance_id, commit, gateway);
  await writePrivate(paths.rollbackPointFile(reservation.instance_id), {
    schema_version: 1,
    instance_id: reservation.instance_id,
    release: { ...releaseOf(reservation), deployed_commit: commit },
    snapshot: operationName(NOW.toISOString()),
    manifest,
    taken_at: NOW.toISOString(),
  });
}

/** The release an update to `to` is moving this assistant towards, unfinished at `phase`. */
async function updateUnfinishedAt(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  to: ReleaseCoordinates,
  phase: Exclude<OperationPhase, 'committed'> = 'fenced',
) {
  const operation = await acquireInstanceOperation(paths, reservation.instance_id, { command: 'update', target: to });
  if (!operation) throw new Error('The test instance operation was busy');
  try {
    await beginOperation(operation, { kind: 'update', from: releaseOf(reservation), to });
    await advanceOperation(operation, phase, { stop: { at: NOW.toISOString(), graceful: true }, manifest: MANIFEST });
  } finally {
    operation.release();
  }
}

/** An update or rollback to `to` whose release is recorded, with `followUp` still to run. */
async function recordedWith(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  { kind, to, followUp }: { kind: OperationKind; to: ReleaseCoordinates; followUp: OperationFollowUp },
): Promise<void> {
  const intent: OperationIntent = kind === 'update' ? { command: 'update', target: to } : { command: 'rollback' };
  const operation = await acquireInstanceOperation(paths, reservation.instance_id, intent);
  if (!operation) throw new Error('The test instance operation was busy');
  try {
    await beginOperation(operation, { kind, from: releaseOf(reservation), to });
    await advanceOperation(operation, 'verified', {
      stop: { at: NOW.toISOString(), graceful: true },
      manifest: MANIFEST,
      ...(kind === 'rollback' ? { mode: 'code_only' as const } : {}),
      follow_ups: [followUp],
    });
    await commitOperationRelease(operation);
  } finally {
    operation.release();
  }
}

/** A removal cut short: its receipt, which removal writes before it removes anything. */
async function removalStarted(paths: ControlPlanePaths, reservation: InstanceReservation): Promise<void> {
  await writePrivate(paths.removalFile(reservation.instance_id), {
    instance_id: reservation.instance_id,
    reservation,
    started_at: NOW.toISOString(),
  });
}

/** An update to `to` with no release to return to, whose release started and failed: closed for fix-forward. */
async function updateFailedWithoutReturn(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  to: ReleaseCoordinates,
): Promise<void> {
  const operation = await acquireInstanceOperation(paths, reservation.instance_id, { command: 'update', target: to });
  if (!operation) throw new Error('The test instance operation was busy');
  try {
    await beginOperation(operation, { kind: 'update', from: releaseOf(reservation), to, no_rollback_target: true });
    await advanceOperation(operation, 'started', { stop: { at: NOW.toISOString(), graceful: true } });
    await closeOperationFailed(operation);
  } finally {
    operation.release();
  }
}

/** A rollback of the release the registry names whose return to that release failed too. */
async function rollbackFailedReturning(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  to: ReleaseCoordinates,
): Promise<void> {
  const operation = await acquireInstanceOperation(paths, reservation.instance_id, { command: 'rollback' });
  if (!operation) throw new Error('The test instance operation was busy');
  try {
    await beginOperation(operation, { kind: 'rollback', from: releaseOf(reservation), to });
    await advanceOperation(operation, 'fenced', { stop: { at: NOW.toISOString(), graceful: true } });
    await advanceOperation(operation, 'snapshotted', { mode: 'code_only' });
    await advanceOperation(operation, 'switched');
    await beginOperationReturn(operation);
    await closeOperationFailed(operation);
  } finally {
    operation.release();
  }
}

/** NanoClaw's install slug for an assistant: its instance ID without dashes. */
function installOf(reservation: InstanceReservation): string {
  return reservation.instance_id.replaceAll('-', '');
}

/** The agent image the release an assistant was created on runs, `<base>:r-<release>`. */
function liveImageOf(reservation: InstanceReservation): string {
  return `${getInstallScopedNames(installOf(reservation)).containerImageBase}:r-${reservation.deployed_commit.slice(0, 8)}`;
}

/** What each fake boundary reports, and what reached it. */
interface World {
  /** Installs with a NanoClaw service defined, by install slug. */
  readonly installed: ReadonlySet<string>;
  /** Installs whose service runs. */
  readonly active: Set<string>;
  /** Installs whose service the operator turned off in launchd. */
  readonly disabled: Set<string>;
  /** Checkouts whose host answers on its socket and `ncl`. */
  readonly serving: Set<string>;
  /** The agent image tags Docker holds. */
  readonly images: Set<string>;
  readonly commands: SanitizedCommand[];
  readonly serviceEnvironments: NodeJS.ProcessEnv[];
}

function world(...assistants: readonly InstanceReservation[]): World {
  const checkouts = assistants.map(liveOf);
  return {
    installed: new Set(assistants.map(installOf)),
    active: new Set(assistants.map(installOf)),
    disabled: new Set(),
    serving: new Set(checkouts),
    images: new Set(assistants.map(liveImageOf)),
    commands: [],
    serviceEnvironments: [],
  };
}

function unused(): never {
  throw new Error('list and status never change a service');
}

/**
 * NanoClaw's service helpers, faked as its detection finds a service: by the
 * install slug and the home its definition lives under, which name launchd's
 * label and plist, never by the checkout.
 */
function serviceHelpers(state: World, home: string): NanoclawServiceHelpers {
  return {
    createCommandRunner: ({ env }) => {
      state.serviceEnvironments.push(env);
      return {
        // launchd's own record of which jobs are turned off, as `print-disabled` lists it.
        run: (command, args) => {
          if (command !== 'launchctl' || args.join(' ') !== 'print-disabled gui/501') return unused();
          const rows = [...state.installed].map(
            (slug) => `\t"com.nanoclaw-v2-${slug}" => ${state.disabled.has(slug) ? 'disabled' : 'enabled'}`,
          );
          return ['disabled services = {', ...rows, '}'].join('\n');
        },
        tryRun: unused,
      };
    },
    detectService: (_root, env) => {
      if (env.home !== home || !state.installed.has(env.installSlug)) return { mode: 'none', active: false };
      const label = `com.nanoclaw-v2-${env.installSlug}`;
      return {
        mode: 'launchd',
        name: label,
        definition: path.join(env.home, 'Library', 'LaunchAgents', `${label}.plist`),
        active: state.active.has(env.installSlug),
      };
    },
    stopService: async () => unused(),
    startService: unused,
    drainContainers: async () => unused(),
    verifyServiceHealth: async () => unused(),
  };
}

function hostStatus(state: World): HostStatusHelpers {
  return {
    queryHost: async (root) => {
      if (!state.serving.has(root)) throw new Error('NanoClaw is not running; see logs/nanoclaw.error.log');
      return { pid: 4242, channels: [{ instance: 'gchat', connected: true }] };
    },
    waitForHost: async () => unused(),
  };
}

function ncl(state: World): StatusObservers['ncl'] {
  return async (runtime, args) => {
    if (!state.serving.has(runtime.checkout_root)) {
      throw new GwsEaError('command_failed', 'ncl exited with code 1', { details: { exitCode: 1 } });
    }
    switch (args.join(' ')) {
      case 'gws-ea-alias get':
        return { alias: 'web@example.test', candidate: null };
      case 'gws-ea-browser-health':
        return { schemaVersion: 1, available: true, proxy: { state: 'stopped' }, chrome: { state: 'stopped' } };
      case 'gws-ea-connections-health':
        return { schemaVersion: 1, store: { available: true }, apps: [] };
      case 'gws-ea-profile get':
        return { main_agent_group_id: MAIN, assistant_display_name: 'Aya' };
      case 'gws-ea-external-email health':
        return { agent_group_id: EXTERNAL_EMAIL, problems: [] };
      case 'gws-ea-whatsapp status':
        return { state: 'unlinked' };
      case 'gws-ea-chat-agents health':
        return { external_chat: { agent_group_id: 'ag-external-chat', status: 'ok', reason: null }, jobs: [] };
      case 'gws-ea-inbox health':
        return HEALTHY_INBOX;
      case 'gws-ea-chat health':
        return RECEIVING_CHAT;
      case `groups get --id ${MAIN}`:
        return { id: MAIN, name: 'main' };
      case `groups config get --id ${MAIN}`:
        return { agent_group_id: MAIN, provider: 'claude' };
      default:
        throw new Error(`unexpected ncl ${args.join(' ')}`);
    }
  };
}

/** The inbox as the host's `getInboxHealth` reports a working one. */
const HEALTHY_INBOX = {
  state: 'healthy',
  reason: null,
  since: null,
  lastSuccessAt: '2026-09-28T14:29:00.000Z',
  consecutiveFailures: 0,
  calendarNotifications: { state: 'ok', reason: null },
  calendarAccess: [{ address: 'morgan@example.test', access: 'bookable', checkedAt: '2026-09-28T14:29:00.000Z' }],
} as const;

/** Google Chat as the host's `gws-ea-chat health` reports it receiving. */
const RECEIVING_CHAT = {
  consumer: { connected: true, lastPullAt: '2026-09-28T14:29:30.000Z', error: null },
  subscription: {
    state: 'active',
    name: 'subscriptions/chat-juno-hale',
    expireTime: '2026-10-04T14:00:00.000Z',
    suspensionReason: null,
    error: null,
  },
  signInNeeded: false,
} as const;

const APP_BOOT = { id: 'app-1', startedAt: NOW.toISOString(), version: PINS.gateway };
/** OneCLI's agents: main and external-email under OneCLI 1.45 grants. */
const onecliAgents: StatusObservers['onecliAgents'] = async () => [
  { id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'selective' },
  { id: 'agent-ee', identifier: EXTERNAL_EMAIL, name: 'external-email', secretMode: 'selective' },
];
const onecliSecrets: StatusObservers['onecliSecrets'] = async () => [
  {
    id: 'secret-model',
    name: CREDENTIAL.name,
    type: CREDENTIAL.type,
    hostPattern: CREDENTIAL.hostPattern,
    injectionConfig: { headerName: CREDENTIAL.headerName, valueFormat: '{value}' },
  },
];
const onecliAgentSecretGrants: StatusObservers['onecliAgentSecretGrants'] = async (_runtime, agentId) =>
  agentId === 'agent-main' || agentId === 'agent-ee' ? ['secret-model'] : [];

/** OneCLI as observing finds it once its containers are stopped. */
const STOPPED_VAULT = { status: 'absent', reason: 'its containers are not running' } as const;

const MANIFEST: SnapshotManifest = {
  central_migrations: ['initial-v2-schema', 'host-coordination'],
  session_tables: { 'inbound.delivered': ['delivered_at', 'message_out_id', 'status'] },
};

const DELIVERED: LatestDelivery = {
  mainAgentGroupId: MAIN,
  sessionId: SESSION,
  last: { messageOutId: 'out-welcome', status: 'delivered', at: DELIVERED_AT },
  retrying: 0,
  lastError: undefined,
};

/** Git for real; Docker answers that nothing runs, and holds the images `state` names. Every command is recorded. */
function recordingRunner(state: World): StatusObservers['runCommand'] {
  return async (command) => {
    state.commands.push(command);
    if (command.command === 'git') return runSanitizedCommand(command);
    if (command.command === 'docker' && command.args.slice(0, 2).join(' ') === 'image ls') {
      return { stdout: state.images.has(command.args.at(-1) ?? '') ? `sha256:${'0'.repeat(64)}\n` : '', stderr: '' };
    }
    if (command.command === 'docker') return { stdout: '', stderr: '' };
    throw new Error(`unexpected command ${command.command}`);
  };
}

/** A healthy assistant's boundaries: everything observed through `state`. */
function healthyObservers(state: World): StatusObservers {
  return {
    runCommand: recordingRunner(state),
    ncl: ncl(state),
    onecliAppBoot: async () => APP_BOOT,
    onecliAgents,
    onecliSecrets,
    onecliAgentSecretGrants,
    onecli: async () => PRESENT,
    principalBinding: () => ({
      status: 'matched',
      agentGroupId: MAIN,
      principal: principal(),
      welcomeEventId: 'gws-ea-welcome:stable',
    }),
    schema: () => MANIFEST,
    delivery: () => DELIVERED,
    mainTurn: () => ({
      mainAgentGroupId: MAIN,
      sessionId: SESSION,
      provider: 'claude',
      last: {
        version: 1,
        provider: 'claude',
        observedAt: parseIsoTimestamp(DELIVERED_AT),
        status: 'completed',
        cause: null,
      },
    }),
    google: async (_runtime, declaredEmail) => ({ status: 'connected', account: declaredEmail }),
  };
}

interface Output {
  readonly stdout: string[];
  readonly stderr: string[];
}

function command(host: Machine, state: World, observers: Partial<StatusObservers> = healthyObservers(state)) {
  const output: Output = { stdout: [], stderr: [] };
  const runtime: ReadOnlyCommandRuntime = {
    paths: host.paths,
    browserInspection: { runCommand: async () => ({ exitCode: 0, stdout: 'Google Chrome 142.0.0.0', stderr: '' }) },
    stdout: (line) => output.stdout.push(line),
    stderr: (line) => output.stderr.push(line),
    serviceHelpers: serviceHelpers(state, host.root),
    hostStatus: hostStatus(state),
    observers,
    toolRoot: host.tool,
    now: () => NOW,
    timezone: 'America/New_York',
    platform: 'darwin',
    uid: 501,
  };
  return { runtime, output };
}

async function statusJson(host: Machine, state: World, instanceId: string, observers?: Partial<StatusObservers>) {
  const { runtime, output } = command(host, state, observers);
  const exitCode = await runStatusCommand(runtime, { instanceId, json: true });
  const result = JSON.parse(output.stdout.join('\n')) as {
    data: Record<string, unknown> & StatusShape;
    next_actions: readonly NextAction[];
  };
  expectResultContract('status', result);
  return {
    exitCode,
    status: result.data,
    nextActions: result.next_actions,
    output,
  };
}

type ProbeShape = { status: string; reason: string | null } & Record<string, unknown>;
interface StatusShape {
  connectors: { name: string; setup: string; readiness: { checked: boolean } }[];
  main_turn: {
    provider: string | null;
    last: { status: string; at: string; cause: string | null } | null;
    reason: string | null;
  };
  probes: Record<string, ProbeShape>;
  release: Record<string, unknown>;
  rollback: Record<string, unknown>;
  operation: Record<string, unknown>;
  schema: Record<string, unknown>;
}

describe('status', () => {
  it.each([false, true])(
    'shows the web address and assistant pending reason in human status (details: %s)',
    async (details) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      await claimInstanceWeb(host.paths, reservation.instance_id, { hostname: 'aya.example.test', listen_port: 36004 });
      const inspect = connectorInspection.inspectConnector;
      vi.spyOn(connectorInspection, 'inspectConnector').mockImplementation(async (paths, name, options) => {
        const observation = await inspect(paths, name, options);
        return name !== 'web'
          ? observation
          : {
              ...observation,
              assistants: observation.assistants.map((entry) => ({
                ...entry,
                reasons: ['Web activation is waiting for the assistant listener.'],
              })),
            };
      });
      const state = world(reservation);
      const shown = command(host, state, healthyObservers(state));
      expect(await runStatusCommand(shown.runtime, { instanceId: reservation.instance_id, json: false, details })).toBe(
        0,
      );
      const human = shown.output.stdout.join('\n');
      expect(human).toContain('https://aya.example.test');
      expect(human).toContain('Web activation is waiting for the assistant listener.');
    },
  );

  it('keeps independent observations when one connector cannot be inspected', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const inspect = connectorInspection.inspectConnector;
    vi.spyOn(connectorInspection, 'inspectConnector').mockImplementation((paths, name, options) => {
      if (name === 'web') throw new Error(SENTINEL);
      return inspect(paths, name, options);
    });
    const { status, output } = await statusJson(host, state, reservation.instance_id, healthyObservers(state));
    expect(status.connectors).toContainEqual(
      expect.objectContaining({
        name: 'web',
        setup: 'unknown',
        readiness: { status: 'unknown', checked: false },
      }),
    );
    expect(status.connectors).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'voice', setup: 'not_installed' })]),
    );
    expect(status.probes.host.status).toBe('ok');
    expect(status.probes.chat.status).toBe('ok');
    expect(output.stdout.join('\n')).not.toContain(SENTINEL);
  });

  it.each(['credentials', 'billing', 'unknown'] as const)(
    'keeps a failed main turn (%s) informational beside healthy conversation probes',
    async (cause) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const state = world(reservation);
      const observers: StatusObservers = {
        ...healthyObservers(state),
        mainTurn: () => ({
          mainAgentGroupId: MAIN,
          sessionId: SESSION,
          provider: 'claude',
          last: {
            version: 1,
            provider: 'claude',
            observedAt: parseIsoTimestamp(DELIVERED_AT),
            status: 'failed',
            cause,
          },
        }),
      };
      const { status, nextActions } = await statusJson(host, state, reservation.instance_id, observers);
      expect(status.main_turn).toEqual({
        provider: 'claude',
        last: { status: 'failed', at: DELIVERED_AT, cause },
        reason: null,
      });
      expect(status.probes).not.toHaveProperty('main_turn');
      expect(status.probes.delivery.status).toBe('ok');
      expect(status.probes.host.status).toBe('ok');
      expect(nextActions).toEqual(
        cause === 'credentials'
          ? [expect.objectContaining({ kind: 'external', instruction: expect.stringContaining('provider sign-in') })]
          : [],
      );
      const { runtime, output } = command(host, state, observers);
      await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false });
      expect(output.stdout.join('\n')).toContain(
        'Conversation: ready (observed host, Chat, identities, authorization, and delivery)',
      );
      expect(output.stdout.join('\n')).toContain(
        `Last observed agent outcome (main): claude: failed ${formatLocalTime(DELIVERED_AT, 'America/New_York')} (${cause})`,
      );
      const detailed = command(host, state, observers);
      await runStatusCommand(detailed.runtime, { instanceId: reservation.instance_id, json: false, details: true });
      expect(detailed.output.stdout.join('\n')).toContain(
        `Last observed agent outcome (main): claude: failed ${formatLocalTime(DELIVERED_AT, 'America/New_York')} (${cause})`,
      );
    },
  );

  it.each(['missing', 'provider mismatch', 'read failure'] as const)(
    'keeps missing main outcome (%s) independent of conversation readiness',
    async (scenario) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const state = world(reservation);
      const observers: StatusObservers = {
        ...healthyObservers(state),
        mainTurn: () => {
          if (scenario === 'read failure') throw new Error('private provider diagnostic');
          if (scenario === 'missing') return undefined;
          return {
            mainAgentGroupId: MAIN,
            sessionId: SESSION,
            provider: 'codex',
            last: {
              version: 1,
              provider: 'claude',
              observedAt: parseIsoTimestamp(DELIVERED_AT),
              status: 'completed',
              cause: null,
            },
          };
        },
      };
      const { status, output, nextActions } = await statusJson(host, state, reservation.instance_id, observers);
      expect(status.main_turn).toMatchObject({ last: null, reason: expect.any(String) });
      expect(status.probes).not.toHaveProperty('main_turn');
      expect(nextActions).toEqual([]);
      expect(output.stdout.join('\n')).not.toContain('private provider diagnostic');
      const text = command(host, state, observers);
      await runStatusCommand(text.runtime, { instanceId: reservation.instance_id, json: false });
      expect(text.output.stdout.join('\n')).toContain(
        'Conversation: ready (observed host, Chat, identities, authorization, and delivery)',
      );
      expect(text.output.stdout.join('\n')).toContain('Last observed agent outcome (main):');
      expect(text.output.stdout.join('\n')).not.toContain('private provider diagnostic');
    },
  );
  it('reports every probe as ok for a healthy assistant, with its release, rollback, and schema facts', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    // Beside the healthy host: a removal cut short.
    await removalStarted(host.paths, reservation);
    const state = world(reservation);

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id);

    expect(exitCode).toBe(0);
    expect(Object.keys(status.probes)).toEqual([...PROBE_NAMES]);
    expect(status.main_turn).toEqual({
      provider: 'claude',
      last: { status: 'completed', at: DELIVERED_AT, cause: null },
      reason: null,
    });
    for (const name of PROBE_NAMES.filter((name) => name !== 'voice'))
      expect(status.probes[name], name).toMatchObject({ status: 'ok', reason: null });
    expect(status.probes).toHaveProperty(
      'voice',
      expect.objectContaining({ status: 'ok', enabled: false, assets: 'absent', readiness: 'unavailable' }),
    );
    expect(status.probes.checkout).toMatchObject({ commit: host.release });
    expect(status.probes.image).toEqual({ status: 'ok', reason: null, tag: liveImageOf(reservation) });
    expect(status.probes.service).toMatchObject({ state: 'running' });
    expect(status.probes.main_identity).toMatchObject({ agent_group_id: MAIN });
    expect(status.probes.inbox).toEqual({
      status: 'ok',
      reason: null,
      state: 'healthy',
      since: null,
      last_success_at: HEALTHY_INBOX.lastSuccessAt,
      calendar_notifications: { state: 'ok', reason: null },
      calendar_access: [
        { address: 'morgan@example.test', access: 'bookable', checked_at: HEALTHY_INBOX.lastSuccessAt },
      ],
    });
    expect(status.probes.chat).toEqual({
      status: 'ok',
      reason: null,
      consumer_connected: true,
      last_pull_at: RECEIVING_CHAT.consumer.lastPullAt,
      subscription_state: 'active',
      subscription_expire_time: RECEIVING_CHAT.subscription.expireTime,
      sign_in_needed: false,
    });
    expect(status.probes.delivery).toMatchObject({
      last: { status: 'delivered', message_out_id: 'out-welcome', at: DELIVERED_AT },
      retrying: 0,
    });
    expect(status).toMatchObject({
      instance_id: reservation.instance_id,
      observed_at: NOW.toISOString(),
      phase: { state: 'live', release: host.release.slice(0, 8) },
      registry: {
        account: 'alpha@example.test',
        track: 'dogfood',
        source_remote: host.tool,
        deployed_commit: host.release,
      },
      operation: { state: 'none' },
      removal_in_progress: true,
      release: { deployed_commit: host.release, tool_commit: host.release, behind_tool_release: false, reason: null },
      rollback: {
        available: false,
        previous_commit: null,
        schema_moved: null,
        onecli_database: null,
        reason: `Assistant ${reservation.instance_id} keeps no rollback point, so there is nothing to roll back to.`,
      },
      schema: {
        central_fingerprint: expect.stringMatching(FINGERPRINT),
        session_fingerprint: expect.stringMatching(FINGERPRINT),
        latest_migration: 'host-coordination',
        reason: null,
      },
    });
  });

  it('reports a stopped host as a stopped service and an unreachable host, and still reports every other probe', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    state.active.clear();
    state.serving.clear();

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id);

    expect(exitCode).toBe(0);
    expect(status.probes.service).toEqual({
      status: 'degraded',
      reason: 'Its service is stopped.',
      state: 'stopped',
      running: false,
    });
    expect(status.probes.host).toEqual({
      status: 'degraded',
      reason: `The host is unreachable: NanoClaw is not running; see ${host.paths.instanceRoot(reservation.instance_id)}/logs/nanoclaw.error.log`,
    });
    expect(status.probes.main_identity).toMatchObject({ status: 'unknown', agent_group_id: null });
    // Whether Chat receives is the host's to say, so a host that does not answer leaves it unknown.
    expect(status.probes.chat).toMatchObject({ status: 'unknown', consumer_connected: null, sign_in_needed: null });
    for (const name of ['checkout', 'onecli', 'principal', 'delivery']) {
      expect(status.probes[name], name).toMatchObject({ status: 'ok' });
    }
  });

  it('reports an assistant turned off as off, its vault and connectors not checked, with start as the next action', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const id = reservation.instance_id;
    const state = world(reservation);
    state.active.clear();
    state.serving.clear();
    state.disabled.add(installOf(reservation));
    // Stop also stops the vault, which observing would otherwise report as missing.
    const observers = { ...healthyObservers(state), onecli: async () => STOPPED_VAULT };

    const { exitCode, status, nextActions } = await statusJson(host, state, id, observers);

    expect(exitCode).toBe(0);
    expect(status.probes.service).toEqual({
      status: 'degraded',
      reason: `Turned off; it stays off until gws-ea start --id ${id}.`,
      state: 'off',
      running: false,
    });
    expect(status.probes.onecli).toEqual({ status: 'unknown', reason: 'Assistant is off; OneCLI was not checked.' });
    expect(status.connectors.map(({ readiness }) => readiness.checked)).not.toContain(true);
    expect(nextActions).toEqual([{ kind: 'command', argv: ['gws-ea', 'start', '--id', id] }]);

    const shown = command(host, state, observers);
    expect(await runStatusCommand(shown.runtime, { instanceId: id, json: false })).toBe(0);
    expect(shown.output.stdout).toContain(`  Service: off; Turned off; it stays off until gws-ea start --id ${id}.`);
    expect(shown.output.stdout).toContain(`  Next: gws-ea start --id ${id}`);
  });

  it.each([
    ['answering', true],
    ['not answering', false],
  ] as const)(
    'reports a turned-off assistant whose host still runs, %s, as off, saying stop finishes turning it off',
    async (_case, answering) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const id = reservation.instance_id;
      const state = world(reservation);
      state.disabled.add(installOf(reservation));
      if (!answering) state.serving.clear();

      const { status, nextActions } = await statusJson(host, state, id, {
        ...healthyObservers(state),
        onecli: async () => STOPPED_VAULT,
      });

      expect(status.probes.service).toEqual({
        status: 'degraded',
        reason: `Turned off, but its host still runs; gws-ea stop --id ${id} finishes turning it off.`,
        state: 'off',
        running: true,
      });
      // start would turn it back on; only stop finishes what the operator asked for.
      expect(nextActions).toEqual([{ kind: 'command', argv: ['gws-ea', 'stop', '--id', id] }]);
      expect(status.probes.onecli).toEqual({ status: 'unknown', reason: 'Assistant is off; OneCLI was not checked.' });
      expect(status.connectors.map(({ readiness }) => readiness.checked)).not.toContain(true);
    },
  );

  it("reports a Google connection that stopped working as the workspace probe's failure, naming the account", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const reason = `Google no longer accepts the sign-in; connect it with gws-ea connect-google --id ${reservation.instance_id}`;

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      google: async (_runtime, declaredEmail) => ({ status: 'degraded', account: declaredEmail, reason }),
    });

    expect(exitCode).toBe(0);
    expect(status.probes.workspace).toEqual({
      status: 'degraded',
      reason,
      account: reservation.exclusive_resource_claims.workspace_email,
    });
    for (const name of Object.keys(status.probes).filter((probe) => probe !== 'workspace')) {
      expect(status.probes[name], name).toMatchObject({ status: 'ok' });
    }
  });

  it("reports main's identity as unknown, not degraded, when OneCLI does not answer for its agents", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const refusal = 'OneCLI refused the agent list (HTTP 503)';

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAgents: async () => {
        throw new GwsEaError('onecli_request_failed', refusal);
      },
    });

    expect(exitCode).toBe(0);
    expect(status.probes.main_identity).toMatchObject({ status: 'unknown', reason: refusal });
  });

  it("verifies main's explicit model and published Google grants on 1.45+ while keeping extra operator grants", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const base = healthyObservers(state);
    const secretsWithGoogleAndExtra = [
      ...(await onecliSecrets(null as never)),
      googleSecretMetadata(googleCredentialFor('calendar'), 'secret-cal'),
      { id: 'secret-extra', name: 'operator-custom', type: 'generic', hostPattern: 'api.custom.example' },
    ];

    // Missing model grant -> degraded.
    const missingModel = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliSecrets: async () => secretsWithGoogleAndExtra,
      onecliAgentSecretGrants: async () => ['secret-cal'],
    });
    expect(missingModel.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('model credential grant'),
    });

    // Missing published Google grant -> degraded.
    const missingGoogle = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliSecrets: async () => secretsWithGoogleAndExtra,
      onecliAgentSecretGrants: async () => ['secret-model'],
    });
    expect(missingGoogle.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('google-calendar'),
    });

    // Legacy secretMode: 'all' on 1.45+ -> degraded.
    const legacyAll = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'all' }],
    });
    expect(legacyAll.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('legacy all-secrets mode'),
    });

    // Model + published Google grants + preserved operator grant -> ok (without mirroring unattached custom secrets).
    const healthyWithExtra = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliSecrets: async () => [
        ...secretsWithGoogleAndExtra,
        { id: 'secret-ungranted', name: 'other-vault-secret', type: 'generic', hostPattern: 'api.other.example' },
      ],
      onecliAgentSecretGrants: async (_runtime, agentId) =>
        agentId === 'agent-main' ? ['secret-model', 'secret-cal', 'secret-extra'] : [],
    });
    expect(healthyWithExtra.status.probes.main_identity).toMatchObject({ status: 'ok', reason: null });
  });

  it('checks legacy Main and provider drift without a release receipt, but requires it for current grants', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const id = reservation.instance_id;
    await rm(host.paths.releasePreflightFile(id, reservation.deployed_commit));
    const base = healthyObservers(state);
    const report = async (changes: Partial<StatusObservers>) =>
      (await statusJson(host, state, id, { ...base, ...changes })).status.probes.main_identity;
    expect(
      await report({
        onecliAppBoot: async () => ({ ...APP_BOOT, version: '1.42.0' }),
        onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'all' }],
      }),
    ).toMatchObject({ status: 'ok' });
    expect(
      await report({
        ncl: async (runtime, args, ...rest) =>
          args.slice(0, 3).join(' ') === 'groups config get'
            ? { provider: 'unexpected' }
            : base.ncl(runtime, args, ...rest),
      }),
    ).toMatchObject({ status: 'degraded', reason: expect.stringContaining('unexpected') });
    expect((await report({})).status).not.toBe('ok');
  });

  it("still checks legacy secretMode 'all' for an un-updated 1.42 sibling assistant", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const receiptPath = host.paths.releasePreflightFile(reservation.instance_id, reservation.deployed_commit);
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as Record<string, unknown>;
    await writeFile(receiptPath, `${JSON.stringify({ ...receipt, onecli: { gateway: '1.42.0', sdk: '2.2.1' } })}\n`, {
      mode: 0o600,
    });
    const state = world(reservation);
    const base = {
      ...healthyObservers(state),
      onecliAppBoot: async () => ({ ...APP_BOOT, version: '1.42.0' }),
    };

    const okLegacy = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'all' }],
      onecliSecrets: async () => {
        throw new Error('legacy 1.42 probe should not query secrets');
      },
      onecliAgentSecretGrants: async () => {
        throw new Error('legacy 1.42 probe should not query grants');
      },
    });
    expect(okLegacy.status.probes.main_identity).toMatchObject({ status: 'ok', reason: null });

    const selectiveLegacy = await statusJson(host, state, reservation.instance_id, {
      ...base,
      onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'selective' }],
    });
    expect(selectiveLegacy.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('granted selective secrets, not all'),
    });

    // During an update the old receipt is still deployed while the new app already serves the API.
    const upgraded = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAgentSecretGrants: async () => [],
    });
    expect(upgraded.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('model credential grant'),
    });
    const allOnNewApp = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'all' }],
    });
    expect(allOnNewApp.status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('legacy all-secrets mode'),
    });
  });

  it('uses the older live app during rollback, before the release receipt changes', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const grants = vi.fn(async () => []);
    const { status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAppBoot: async () => ({ ...APP_BOOT, version: '1.42.0' }),
      onecliAgents: async () => [{ id: 'agent-main', identifier: MAIN, name: 'main', secretMode: 'all' }],
      onecliAgentSecretGrants: grants,
    });
    expect(status.probes.main_identity).toMatchObject({ status: 'ok', reason: null });
    expect(grants).not.toHaveBeenCalled();
  });

  it.each([
    ['restarted', { ...APP_BOOT, startedAt: new Date(NOW.getTime() + 1_000).toISOString() }],
    ['replaced', { ...APP_BOOT, id: 'app-2' }],
    ['switched versions', { ...APP_BOOT, version: '1.42.0' }],
  ] as const)('reports Main access as unknown if OneCLI %s during grant reads', async (_change, next) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    let boot: typeof APP_BOOT | typeof next = APP_BOOT;
    const { status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAppBoot: async () => boot,
      onecliAgentSecretGrants: async () => {
        boot = next;
        return ['secret-model'];
      },
    });
    expect(status.probes.main_identity).toMatchObject({ status: 'unknown', reason: expect.stringContaining('OneCLI') });
  });

  it('leaves Main access unknown when it cannot identify the running OneCLI app', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const { status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAppBoot: async () => {
        throw new GwsEaError('unsafe_onecli_owner', 'Invalid ownership labels');
      },
    });
    expect(status.probes.main_identity).toMatchObject({ status: 'unknown', reason: expect.stringContaining('OneCLI') });
  });

  it('does not consult the other assistant when its ID was copied into this runtime record', async () => {
    const host = await machine();
    const alpha = await assistant(host, { label: 'alpha', port: 36_001 });
    const other = await assistant(host, { label: 'other', port: 37_001 });
    const state = world(alpha);
    const file = host.paths.runtimeFile(alpha.instance_id);
    const runtime = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...runtime, instance_id: other.instance_id }));
    const agents = vi.fn(onecliAgents);
    const { status } = await statusJson(host, state, alpha.instance_id, {
      ...healthyObservers(state),
      onecliAgents: agents,
    });
    expect(status.probes.main_identity).toMatchObject({
      status: 'degraded',
      reason: expect.stringContaining('another instance'),
    });
    expect(agents).not.toHaveBeenCalled();
  });

  it('does not check Main against a runtime port different from the owned OneCLI app', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const file = host.paths.runtimeFile(reservation.instance_id);
    const runtime = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const ports = { ...reservation.allocated_ports, onecli_app: 37_002 };
    await writeFile(file, JSON.stringify({ ...runtime, allocated_ports: ports }));
    const agents = vi.fn(onecliAgents);

    const { status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecliAgents: agents,
    });

    expect(status.probes.main_identity).toMatchObject({ status: 'unknown', reason: expect.stringContaining('OneCLI') });
    expect(agents).not.toHaveBeenCalled();
  });

  it("reports a OneCLI unsafe-image refusal as that probe's failure without aborting the others", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const refusal = 'OneCLI gateway image gws-ea-onecli-gateway:0 provenance label does not match its build content';

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id, {
      ...healthyObservers(state),
      onecli: async () => {
        throw new GwsEaError('unsafe_onecli_image', refusal);
      },
    });

    expect(exitCode).toBe(0);
    expect(status.probes.onecli).toEqual({ status: 'degraded', reason: refusal });
    for (const name of Object.keys(status.probes).filter((probe) => probe !== 'onecli')) {
      expect(status.probes[name], name).toMatchObject({ status: 'ok' });
    }
  });

  it('reports external-email as the host reports it', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const reporting =
      (health: unknown): StatusObservers['ncl'] =>
      async (runtime, args) =>
        args.join(' ') === 'gws-ea-external-email health' ? health : healthy.ncl(runtime, args);

    const ok = await statusJson(host, state, reservation.instance_id);
    expect(ok.status.probes.external_email).toEqual({ status: 'ok', reason: null, agent_group_id: EXTERNAL_EMAIL });

    const drifted = await statusJson(host, state, reservation.instance_id, {
      ...healthy,
      ncl: reporting({
        agent_group_id: EXTERNAL_EMAIL,
        problems: ['its configuration carries packages', 'destination main -> helper joins main and external-email'],
      }),
    });
    expect(drifted.status.probes.external_email).toEqual({
      status: 'degraded',
      reason: 'Its configuration carries packages. Destination main -> helper joins main and external-email.',
      agent_group_id: EXTERNAL_EMAIL,
    });

    const missing = await statusJson(host, state, reservation.instance_id, {
      ...healthy,
      ncl: reporting({ agent_group_id: null, problems: ['external-email has not been created'] }),
    });
    expect(missing.status.probes.external_email).toEqual({
      status: 'degraded',
      reason: 'External-email has not been created.',
      agent_group_id: null,
    });
    for (const name of Object.keys(missing.status.probes).filter((probe) => probe !== 'external_email')) {
      expect(missing.status.probes[name], name).toMatchObject({ status: 'ok' });
    }
  });

  it('shows a disconnected WhatsApp number and each chat agent without hiding other observations', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const observed = await statusJson(host, state, reservation.instance_id, {
      ...healthy,
      ncl: async (runtime, args) => {
        if (args.join(' ') === 'gws-ea-whatsapp status') return { state: 'needs-relink', number: '+15550000000' };
        if (args.join(' ') === 'gws-ea-chat-agents health')
          return {
            external_chat: { agent_group_id: 'ag-external-chat', status: 'ok', reason: null },
            jobs: [
              {
                agent_group_id: 'job-a',
                messaging_group_id: 'chat-a',
                state: 'active',
                health: { status: 'degraded', reason: 'Its gateway secret mode is not selective.' },
              },
              {
                agent_group_id: 'job-b',
                messaging_group_id: 'chat-b',
                state: 'active',
                health: { status: 'unknown', reason: 'OneCLI is unavailable.' },
              },
              { agent_group_id: 'job-c', messaging_group_id: 'chat-c', state: 'active', health: { malformed: true } },
              {
                agent_group_id: 'job-d',
                messaging_group_id: 'chat-d',
                state: 'active',
                health: { status: 'ok', reason: null },
              },
            ],
          };
        return healthy.ncl(runtime, args);
      },
    });
    expect(observed.status.probes.whatsapp).toMatchObject({
      status: 'degraded',
      state: 'needs-relink',
      number: '+15550000000',
    });
    expect(observed.status.probes.external_chat).toMatchObject({ status: 'ok', agent_group_id: 'ag-external-chat' });
    expect(observed.status.probes.job_agents).toMatchObject({
      status: 'degraded',
      count: 4,
      jobs: [
        { agent_group_id: 'job-a', status: 'degraded' },
        { agent_group_id: 'job-b', status: 'unknown' },
        { agent_group_id: 'job-c', status: 'unknown' },
        { agent_group_id: 'job-d', status: 'ok' },
      ],
    });
    expect(observed.status.probes.external_email).toMatchObject({ status: 'ok' });
  });

  it.each([false, true])('keeps isolation faults actionable with missing Chrome=%s', async (chromeMissing) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    if (chromeMissing)
      vi.mocked(browserAvailability.browserAvailability).mockResolvedValue({
        available: false,
        reason: 'chrome-missing',
      });
    const healthy = healthyObservers(state);
    const observers = {
      ...healthy,
      ncl: async (runtime: InstanceRuntimeConfig, args: readonly string[]) =>
        args.join(' ') === 'gws-ea-browser-health'
          ? {
              schemaVersion: 1,
              available: true,
              proxy: { state: 'listening', port: 31001 },
              chrome: { state: 'running', pid: 123, debuggerPort: 9222 },
            }
          : healthy.ncl(runtime, args),
    };
    const runCommand = vi.fn(async (request: SanitizedCommand) => ({
      exitCode: 0,
      stderr: '',
      stdout:
        request.command === 'docker' ? JSON.stringify({ proxy: true, debugger: false }) : 'Google Chrome 142.0.0.0',
    }));
    const plain = command(host, state, observers);
    const plainRuntime = { ...plain.runtime, browserInspection: { runCommand } };
    expect(await runStatusCommand(plainRuntime, { instanceId: reservation.instance_id, json: true })).toBe(0);
    expect(runCommand).not.toHaveBeenCalled();
    const detailed = command(host, state, observers);
    const detailedRuntime = { ...detailed.runtime, browserInspection: { runCommand } };
    expect(
      await runStatusCommand(detailedRuntime, { instanceId: reservation.instance_id, json: true, details: true }),
    ).toBe(0);
    const result = JSON.parse(detailed.output.stdout.join('\n'));
    expectResultContract('status', result);
    expect(result.data.probes.browser).toMatchObject({
      status: 'degraded',
      isolation: { isolation: { status: 'failed' } },
    });
    expect(runCommand.mock.calls.some(([request]) => request.command === 'docker')).toBe(true);
    expect(result.next_actions).toContainEqual({
      kind: 'external',
      instruction: expect.stringContaining(chromeMissing ? 'install Google Chrome' : 'Docker network isolation'),
    });
    expect(result.next_actions).toContainEqual({
      kind: 'command',
      argv: ['gws-ea', 'logs', '--id', reservation.instance_id, '--errors'],
    });
  });

  it.each([
    { health: { enabled: true }, status: 'ok' },
    { health: { available: false, enabled: true }, status: 'degraded' },
  ] as const)(
    'reads deployed browser health with current availability taking precedence: %j',
    async ({ health, status }) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36001 });
      const state = world(reservation);
      const healthy = healthyObservers(state);
      const observed = await statusJson(host, state, reservation.instance_id, {
        ...healthy,
        ncl: async (runtime, args) =>
          args.join(' ') === 'gws-ea-browser-health'
            ? { schemaVersion: 1, ...health, proxy: { state: 'stopped' }, chrome: { state: 'stopped' } }
            : healthy.ncl(runtime, args),
      });
      expect(observed.status.probes.browser.status).toBe(status);
      expect(observed.status.probes.external_email.status).toBe('ok');
    },
  );

  it.each([false, true])(
    'reports local missing Chrome on a stopped assistant without browser queries, details=%s',
    async (details) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36001 });
      const state = world(reservation);
      state.active.clear();
      state.serving.clear();
      vi.mocked(browserAvailability.browserAvailability).mockResolvedValue({
        available: false,
        reason: 'chrome-missing',
      });
      const healthy = healthyObservers(state);
      const ncl = vi.fn(healthy.ncl);
      const runCommand = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
      const invocation = command(host, state, { ...healthy, ncl });
      expect(
        await runStatusCommand(
          { ...invocation.runtime, browserInspection: { runCommand } },
          { instanceId: reservation.instance_id, json: true, details },
        ),
      ).toBe(0);
      const result = JSON.parse(invocation.output.stdout.join('\n')) as {
        data: StatusShape;
        next_actions: readonly NextAction[];
      };
      expectResultContract('status', result);
      expect(result.data.probes.browser).toMatchObject({
        status: 'degraded',
        chrome: 'missing',
        isolation: null,
        login_store: { status: 'not_checked', reason: null, operator_action: null },
      });
      expect(result.next_actions).toContainEqual({
        kind: 'external',
        instruction: expect.stringContaining('install Google Chrome'),
      });
      expect(ncl.mock.calls.filter(([, args]) => args.join(' ') === 'gws-ea-browser-health')).toHaveLength(0);
      expect(runCommand).not.toHaveBeenCalled();
    },
  );

  it.each(['available', 'disabled', 'legacy-disabled', 'malformed'] as const)(
    'reports an installed Chrome version failure as unavailable with %s host health',
    async (hostHealth) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36001 });
      const state = world(reservation);
      const healthy = healthyObservers(state);
      const invocation = command(host, state, {
        ...healthy,
        ncl: async (runtime, args) => {
          if (args.join(' ') !== 'gws-ea-browser-health') return healthy.ncl(runtime, args);
          if (hostHealth === 'malformed') return {};
          return {
            schemaVersion: 1,
            ...(hostHealth === 'legacy-disabled' ? { enabled: false } : { available: hostHealth === 'available' }),
            proxy: { state: 'stopped' },
            chrome: { state: 'stopped' },
          };
        },
      });
      const runCommand = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'cannot execute Chrome' }));
      expect(
        await runStatusCommand(
          { ...invocation.runtime, browserInspection: { runCommand } },
          { instanceId: reservation.instance_id, json: true, details: true },
        ),
      ).toBe(0);
      const result = JSON.parse(invocation.output.stdout.join('\n')) as {
        data: StatusShape;
        next_actions: readonly NextAction[];
      };
      expectResultContract('status', result);
      expect(result.data.probes.browser).toMatchObject({
        status: 'degraded',
        chrome: 'unavailable',
        reason: expect.stringContaining('diagnostics'),
      });
      expect(result.next_actions).toContainEqual({
        kind: 'external',
        instruction: expect.stringContaining('diagnostics'),
      });
      expect(result.next_actions).not.toContainEqual({
        kind: 'external',
        instruction: expect.stringContaining('install Google Chrome'),
      });
      expect(runCommand).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])('reports missing Chrome independently with a workspace fault=%s', async (workspaceFault) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    vi.mocked(browserAvailability.browserAvailability).mockResolvedValue({
      available: false,
      reason: 'chrome-missing',
    });
    const healthy = healthyObservers(state);
    const observed = await statusJson(host, state, reservation.instance_id, {
      ...healthy,
      ...(workspaceFault
        ? { google: async () => ({ status: 'degraded' as const, account: null, reason: 'Sign-in expired.' }) }
        : {}),
      ncl: async (runtime, args) =>
        args.join(' ') === 'gws-ea-alias get' ? { alias: null, candidate: null } : healthy.ncl(runtime, args),
    });
    expect(observed.status.probes.browser).toMatchObject({ status: 'degraded', chrome: 'missing' });
    expect(observed.status.probes.web_alias).toMatchObject({ status: 'ok', state: 'not_configured' });
    expect(observed.nextActions).toContainEqual({
      kind: 'external',
      instruction: expect.stringContaining('install Google Chrome'),
    });
    expect(observed.nextActions).toEqual(
      workspaceFault
        ? expect.arrayContaining([
            { kind: 'command', argv: ['gws-ea', 'logs', '--id', reservation.instance_id, '--errors'] },
          ])
        : expect.not.arrayContaining([
            { kind: 'command', argv: ['gws-ea', 'logs', '--id', reservation.instance_id, '--errors'] },
          ]),
    );
    expect(observed.status.connectors.map((entry) => [entry.name, entry.setup])).toEqual([
      ['voice', 'not_installed'],
      ['web', 'not_installed'],
      ['link', 'not_installed'],
      ['shop', 'not_installed'],
    ]);
  });

  it('reports installed Chrome permissions independently from the browser root', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    vi.mocked(browserAvailability.browserAvailability).mockResolvedValue({
      available: false,
      reason: 'chrome-not-launchable',
    });
    const observed = await statusJson(host, state, reservation.instance_id, healthyObservers(state));
    expect(observed.status.probes.browser).toMatchObject({
      status: 'degraded',
      chrome: 'unavailable',
      reason: expect.stringContaining('file permissions'),
    });
    expect(observed.nextActions).not.toContainEqual({
      kind: 'external',
      instruction: expect.stringContaining('install Google Chrome'),
    });
    expect(observed.nextActions).toContainEqual({
      kind: 'command',
      argv: ['gws-ea', 'logs', '--id', reservation.instance_id, '--errors'],
    });
  });

  it('reports optional web identity independently: not configured, pending confirmation, then configured', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const id = reservation.instance_id;
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const asked: string[] = [];
    const reporting =
      (setup: unknown): StatusObservers['ncl'] =>
      async (runtime, args) => {
        asked.push(args.join(' '));
        return args.join(' ') === 'gws-ea-alias get' ? setup : healthy.ncl(runtime, args);
      };
    const observe = (setup: unknown) => statusJson(host, state, id, { ...healthy, ncl: reporting(setup) });
    const enable = ['gws-ea', 'alias', '--id', id];

    const disabled = await observe({ alias: null, candidate: null });
    expect(disabled.status.probes.web_alias).toEqual({
      status: 'ok',
      reason: null,
      state: 'not_configured',
      address: null,
    });
    expect(asked).toContain('gws-ea-alias get');
    expect(disabled.nextActions).toContainEqual({ kind: 'command', argv: ['gws-ea', 'alias', '--id', id] });

    const unadded = await observe({ alias: null, candidate: 'onuj@example.test' });
    expect(unadded.status.probes.web_alias).toMatchObject({
      status: 'degraded',
      reason: `The web alias onuj@example.test needs confirmation. Add it in Google Admin, then run gws-ea alias --id ${id} --alias-added.`,
      address: 'onuj@example.test',
    });
    expect(unadded.nextActions).toContainEqual({ kind: 'command', argv: [...enable, '--alias-added'] });
    // A pending alias is setup to finish, not an error in the host's logs.
    expect(unadded.nextActions).not.toContainEqual({
      kind: 'command',
      argv: ['gws-ea', 'logs', '--id', id, '--errors'],
    });

    const configured = await observe({ alias: 'onuj@example.test', candidate: null });
    expect(configured.status.probes.web_alias).toEqual({
      status: 'ok',
      reason: null,
      state: 'configured',
      address: 'onuj@example.test',
    });
    expect(configured.nextActions).toEqual([]);

    const { runtime, output } = command(host, state, {
      ...healthy,
      ncl: reporting({ alias: null, candidate: 'onuj@example.test' }),
    });
    expect(await runStatusCommand(runtime, { instanceId: id, json: false })).toBe(0);
    expect(output.stdout).toContain('  Web alias: pending onuj@example.test');
  });

  it('reports the inbox as the host reports it, degraded while it fails, while calendar news is not on yet, or when its report is invalid', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const reporting = (health: unknown) => ({
      ...healthy,
      ncl: (async (runtime, args) =>
        args.join(' ') === 'gws-ea-inbox health'
          ? health
          : healthy.ncl(runtime, args)) satisfies StatusObservers['ncl'],
    });

    const ok = command(host, state);
    await runStatusCommand(ok.runtime, { instanceId: reservation.instance_id, json: false, details: true });
    expect(ok.output.stdout).toContainEqual(expect.stringMatching(/^ {2}ok {8}inbox {11}last polled /u));

    const unhealthySince = '2026-09-28T13:00:00.000Z';
    const failing = await statusJson(
      host,
      state,
      reservation.instance_id,
      reporting({
        ...HEALTHY_INBOX,
        state: 'unhealthy',
        reason: 'Gmail answered 401',
        since: unhealthySince,
        calendarNotifications: { state: 'failing', reason: 'the calendar list refused the change' },
      }),
    );
    expect(failing.status.probes.inbox).toEqual({
      status: 'degraded',
      reason:
        'The inbox is unhealthy: Gmail answered 401. ' +
        "Calendar notifications for the principal's calendars could not be turned on: the calendar list refused the change.",
      state: 'unhealthy',
      since: unhealthySince,
      last_success_at: HEALTHY_INBOX.lastSuccessAt,
      calendar_notifications: { state: 'failing', reason: 'the calendar list refused the change' },
      calendar_access: [
        { address: 'morgan@example.test', access: 'bookable', checked_at: HEALTHY_INBOX.lastSuccessAt },
      ],
    });
    for (const name of Object.keys(failing.status.probes).filter((probe) => probe !== 'inbox')) {
      expect(failing.status.probes[name], name).toMatchObject({ status: 'ok' });
    }

    // Before the host first turns calendar notifications on, the inbox is not yet whole.
    const calendarPending = await statusJson(
      host,
      state,
      reservation.instance_id,
      reporting({ ...HEALTHY_INBOX, calendarNotifications: { state: 'unknown', reason: null } }),
    );
    expect(calendarPending.status.probes.inbox).toMatchObject({
      status: 'degraded',
      reason: "Calendar notifications for the principal's calendars are not on yet.",
      state: 'healthy',
    });

    // A release from before calendar access reports none: the inbox reads as it is, with no access lines.
    const earlierRelease = await statusJson(
      host,
      state,
      reservation.instance_id,
      reporting({ ...HEALTHY_INBOX, calendarAccess: undefined }),
    );
    expect(earlierRelease.status.probes.inbox).toMatchObject({ status: 'ok', state: 'healthy', calendar_access: null });

    for (const report of [
      { ...HEALTHY_INBOX, reason: 42 },
      { ...HEALTHY_INBOX, calendarAccess: null },
      { ...HEALTHY_INBOX, calendarAccess: [{ address: 'morgan@example.test', access: 'owner', checkedAt: null }] },
      { ...HEALTHY_INBOX, calendarAccess: [{ address: 'morgan@example.test', access: 'none', checkedAt: 7 }] },
    ]) {
      const invalid = await statusJson(host, state, reservation.instance_id, reporting(report));
      expect(invalid.status.probes.inbox).toEqual({
        status: 'degraded',
        reason: 'ncl returned an invalid inbox report',
        state: null,
        since: null,
        last_success_at: null,
        calendar_notifications: null,
        calendar_access: null,
      });
    }
  });

  it('reports Google Chat as the host reports it: receiving, a broken sign-in named as one, and anything else as not receiving', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const id = reservation.instance_id;
    /** The chat probe `status --json` prints while the host reports `health`. */
    const chatProbe = async (health: unknown): Promise<ProbeShape> => {
      const ncl: StatusObservers['ncl'] = async (runtime, args) =>
        args.join(' ') === 'gws-ea-chat health' ? health : healthy.ncl(runtime, args);
      return (await statusJson(host, state, id, { ...healthy, ncl })).status.probes.chat!;
    };
    const at = '2026-09-28T14:20:00.000Z';
    const signIn = `Sign the assistant in again with gws-ea connect-google --id ${id}.`;
    const consumerDown = {
      connected: false,
      lastPullAt: null,
      error: { kind: 'subscriber_credential', message: 'Pub/Sub refused the subscriber (HTTP 403)', at },
    };
    const suspended = { ...RECEIVING_CHAT.subscription, state: 'suspended', suspensionReason: 'USER_SCOPE_REVOKED' };

    // Google suspended the subscription for the assistant's authorization.
    expect(await chatProbe({ ...RECEIVING_CHAT, subscription: suspended, signInNeeded: true })).toEqual({
      status: 'degraded',
      reason: `Sign-in needed for Google Chat: Google suspended its Chat subscription (USER_SCOPE_REVOKED). ${signIn}`,
      consumer_connected: true,
      last_pull_at: RECEIVING_CHAT.consumer.lastPullAt,
      subscription_state: 'suspended',
      subscription_expire_time: RECEIVING_CHAT.subscription.expireTime,
      sign_in_needed: true,
    });

    // Google refused the assistant's grant, so the host never confirmed a subscription.
    expect(
      await chatProbe({
        ...RECEIVING_CHAT,
        subscription: {
          state: 'unknown',
          name: null,
          expireTime: null,
          suspensionReason: null,
          error: { kind: 'sign_in_needed', message: 'Google refused a chat token (invalid_scope)', at },
        },
        signInNeeded: true,
      }),
    ).toMatchObject({
      status: 'degraded',
      reason: `Sign-in needed for Google Chat: Google refused a chat token (invalid_scope). ${signIn}`,
      subscription_state: 'unknown',
      sign_in_needed: true,
    });

    // A broken sign-in does not explain a consumer that is down: the consumer
    // pulls with the subscriber key, so that is its own failure.
    expect(await chatProbe({ consumer: consumerDown, subscription: suspended, signInNeeded: true })).toMatchObject({
      status: 'degraded',
      reason:
        'Google Chat is not receiving: its consumer is not connected (Pub/Sub refused the subscriber (HTTP 403)); ' +
        `its subscription is suspended, and its sign-in is broken. ${signIn}`,
      consumer_connected: false,
      sign_in_needed: true,
    });

    // Anything else is Chat not receiving, with each side's last failure.
    expect(
      await chatProbe({
        consumer: consumerDown,
        subscription: {
          state: 'expired',
          name: 'subscriptions/chat-juno-hale',
          expireTime: '2026-09-28T13:00:00.000Z',
          suspensionReason: null,
          error: { kind: 'unreachable', message: 'Google could not be reached (/v1/subscriptions)', at },
        },
        signInNeeded: false,
      }),
    ).toEqual({
      status: 'degraded',
      reason:
        'Google Chat is not receiving: its consumer is not connected (Pub/Sub refused the subscriber (HTTP 403)); ' +
        'its subscription is expired (Google could not be reached (/v1/subscriptions)).',
      consumer_connected: false,
      last_pull_at: null,
      subscription_state: 'expired',
      subscription_expire_time: '2026-09-28T13:00:00.000Z',
      sign_in_needed: false,
    });

    // A host only just started has neither yet.
    expect(
      await chatProbe({
        consumer: { connected: false, lastPullAt: null, error: null },
        subscription: { state: 'unknown', name: null, expireTime: null, suspensionReason: null, error: null },
        signInNeeded: false,
      }),
    ).toMatchObject({
      status: 'degraded',
      reason:
        'Google Chat is not receiving: its consumer has not connected yet; its subscription is not confirmed yet.',
    });

    for (const report of [
      { ...RECEIVING_CHAT, signInNeeded: 'no' },
      { ...RECEIVING_CHAT, consumer: { ...RECEIVING_CHAT.consumer, connected: 1 } },
      { ...RECEIVING_CHAT, subscription: { ...RECEIVING_CHAT.subscription, state: 'ACTIVE' } },
      {
        ...RECEIVING_CHAT,
        subscription: { ...RECEIVING_CHAT.subscription, error: { kind: 'revoked', message: 'x', at } },
      },
    ]) {
      expect(await chatProbe(report)).toEqual({
        status: 'degraded',
        reason: 'ncl returned an invalid Chat report',
        consumer_connected: null,
        last_pull_at: null,
        subscription_state: null,
        subscription_expire_time: null,
        sign_in_needed: null,
      });
    }
  });

  it("shows each principal address's calendar access in every state, and never counts it against the inbox", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const checkedAt = '2026-09-28T14:29:00.000Z';
    const report = {
      ...HEALTHY_INBOX,
      calendarAccess: [
        { address: 'morgan@example.test', access: 'bookable', checkedAt },
        { address: 'morgan@home.example.test', access: 'readable', checkedAt },
        { address: 'morgan@work.example.test', access: 'free-busy', checkedAt },
        { address: 'morgan@old.example.test', access: 'none', checkedAt },
        { address: 'morgan@new.example.test', access: 'unchecked', checkedAt: null },
      ],
    };
    const observers = {
      ...healthy,
      ncl: (async (runtime, args) =>
        args.join(' ') === 'gws-ea-inbox health'
          ? report
          : healthy.ncl(runtime, args)) satisfies StatusObservers['ncl'],
    };

    const { status } = await statusJson(host, state, reservation.instance_id, observers);
    expect(status.probes.inbox).toMatchObject({
      status: 'ok',
      reason: null,
      calendar_access: [
        { address: 'morgan@example.test', access: 'bookable', checked_at: checkedAt },
        { address: 'morgan@home.example.test', access: 'readable', checked_at: checkedAt },
        { address: 'morgan@work.example.test', access: 'free-busy', checked_at: checkedAt },
        { address: 'morgan@old.example.test', access: 'none', checked_at: checkedAt },
        { address: 'morgan@new.example.test', access: 'unchecked', checked_at: null },
      ],
    });

    const shown = command(host, state, observers);
    await runStatusCommand(shown.runtime, { instanceId: reservation.instance_id, json: false, details: true });
    const inboxLine = shown.output.stdout.findIndex((line) => /^ {2}ok {8}inbox /u.test(line));
    const checked = formatLocalTime(checkedAt, 'America/New_York');
    expect(shown.output.stdout.slice(inboxLine + 1, inboxLine + 6)).toEqual([
      `${' '.repeat(28)}calendar of morgan@example.test: bookable (checked ${checked})`,
      `${' '.repeat(28)}calendar of morgan@home.example.test: readable, not bookable (checked ${checked})`,
      `${' '.repeat(28)}calendar of morgan@work.example.test: free/busy only (checked ${checked})`,
      `${' '.repeat(28)}calendar of morgan@old.example.test: no access (checked ${checked})`,
      `${' '.repeat(28)}calendar of morgan@new.example.test: not checked yet`,
    ]);
  });

  it("reports an assistant behind the tool's release with both commits", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const toolRelease = await nextRelease(host);
    const state = world(reservation);

    const { status } = await statusJson(host, state, reservation.instance_id);
    const { runtime, output } = command(host, state);
    await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false, details: true });

    expect(status.release).toEqual({
      deployed_commit: host.release,
      tool_commit: toolRelease,
      behind_tool_release: true,
      reason: null,
    });
    const text = output.stdout.join('\n');
    expect(text).toContain(host.release.slice(0, 12));
    expect(text).toContain(toolRelease.slice(0, 12));
    expect(text).toContain(`gws-ea update --id ${reservation.instance_id}`);
  });

  it('reports the rollback point, whether either schema moved since its snapshot, and a fingerprint of each', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const previousCommit = 'e'.repeat(40);
    await keepRollbackPoint(host.paths, reservation, previousCommit);
    const state = world(reservation);
    // The rollback point's snapshot records MANIFEST; each case sets what the live state's databases record.
    let live = MANIFEST;
    const observers: Partial<StatusObservers> = {
      ...healthyObservers(state),
      schema: (root) => (root === stateOf(reservation) ? live : MANIFEST),
    };
    const observe = async (manifest: SnapshotManifest): Promise<StatusShape> => {
      live = manifest;
      return (await statusJson(host, state, reservation.instance_id, observers)).status;
    };

    const unmoved = await observe(MANIFEST);
    const central = await observe({
      ...MANIFEST,
      central_migrations: [...MANIFEST.central_migrations, 'agent-grants'],
    });
    const session = await observe({
      ...MANIFEST,
      session_tables: { ...MANIFEST.session_tables, 'inbound.messages_in': ['id', 'on_wake'] },
    });

    expect(unmoved.rollback).toEqual({
      available: true,
      previous_commit: previousCommit,
      schema_moved: false,
      onecli_database: 'current',
      reason: null,
    });
    // Either schema moving alone makes a rollback restore the pre-update snapshot.
    for (const status of [central, session]) {
      expect(status.rollback).toMatchObject({
        available: true,
        previous_commit: previousCommit,
        schema_moved: true,
        onecli_database: 'current',
      });
    }
    const { runtime, output } = command(host, state, observers);
    expect(await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false, details: true })).toBe(
      0,
    );
    expect(output.stdout.join('\n')).toContain('keeps the current OneCLI database');
    // Each fingerprint follows its own schema alone.
    expect(central.schema.central_fingerprint).not.toBe(unmoved.schema.central_fingerprint);
    expect(central.schema.session_fingerprint).toBe(unmoved.schema.session_fingerprint);
    expect(session.schema.session_fingerprint).not.toBe(unmoved.schema.session_fingerprint);
    expect(session.schema.central_fingerprint).toBe(unmoved.schema.central_fingerprint);
  });

  it('compares the switched gateway against the rollback point even before the registry advances', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const id = reservation.instance_id;
    const target = await nextRelease(host);
    await keepRollbackPoint(host.paths, reservation, reservation.deployed_commit, MANIFEST, '1.42.0');
    await keepReleaseReceipt(host.paths, id, target, '1.45.0');
    await updateUnfinishedAt(
      host.paths,
      reservation,
      { ...releaseOf(reservation), deployed_commit: target },
      'switched',
    );
    await rm(liveOf(reservation));
    await symlink(target.slice(0, 8), liveOf(reservation));
    const { status } = await statusJson(host, state, id);
    expect(status.rollback).toMatchObject({ available: true, onecli_database: 'snapshot' });
  });

  it('compares a switched update to the release it left even when an older rollback point still exists', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const id = reservation.instance_id;
    const target = await nextRelease(host);
    await keepRollbackPoint(host.paths, reservation, 'e'.repeat(40), MANIFEST, '1.45.0');
    await keepReleaseReceipt(host.paths, id, reservation.deployed_commit, '1.42.0');
    await keepReleaseReceipt(host.paths, id, target, '1.45.0');
    await updateUnfinishedAt(
      host.paths,
      reservation,
      { ...releaseOf(reservation), deployed_commit: target },
      'switched',
    );
    await rm(liveOf(reservation));
    await symlink(target.slice(0, 8), liveOf(reservation));
    const { status } = await statusJson(host, state, id);
    expect(status.rollback).toMatchObject({
      available: true,
      previous_commit: reservation.deployed_commit,
      schema_moved: false,
      onecli_database: 'snapshot',
    });
  });

  it.each(['readable', 'missing'])(
    'reports both effects as unknown if the checkout moves with a %s gateway receipt',
    async (pin) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const state = world(reservation);
      const id = reservation.instance_id;
      const previous = 'e'.repeat(40);
      await keepRollbackPoint(host.paths, reservation, previous);
      if (pin === 'missing') await rm(host.paths.releasePreflightFile(id, previous));
      const { status } = await statusJson(host, state, id, {
        ...healthyObservers(state),
        schema: () => {
          unlinkSync(liveOf(reservation));
          return MANIFEST;
        },
      });
      expect(status.rollback).toMatchObject({
        available: true,
        schema_moved: null,
        onecli_database: null,
        reason: expect.stringMatching(/changed|live release/i),
      });
    },
  );

  it.each([false, true, null])(
    'reports the OneCLI database restore independently of the assistant schema (moved: %s)',
    async (moved) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const state = world(reservation);
      const id = reservation.instance_id;
      const previousCommit = 'e'.repeat(40);
      await keepRollbackPoint(host.paths, reservation, previousCommit, MANIFEST, '1.42.0');
      const observers = {
        ...healthyObservers(state),
        schema: () => {
          if (moved === null) throw new GwsEaError('unreadable_schema', 'Cannot read live schema');
          return moved ? { ...MANIFEST, central_migrations: [...MANIFEST.central_migrations, 'new'] } : MANIFEST;
        },
      };

      const { status } = await statusJson(host, state, id, observers);
      expect(status.rollback).toEqual({
        available: true,
        previous_commit: previousCommit,
        schema_moved: moved,
        onecli_database: 'snapshot',
        reason: moved === null ? expect.stringContaining('Cannot read live schema') : null,
      });
      const { runtime, output } = command(host, state, observers);
      expect(await runStatusCommand(runtime, { instanceId: id, json: false, details: true })).toBe(0);
      const text = output.stdout.join('\n');
      expect(text).toContain('pre-upgrade OneCLI database');
      expect(text).toContain('credentials and grants may revert');
      expect(text).not.toContain('keeping every change');
      if (moved === false) expect(text).toContain('keeps current conversations and memory');
      if (moved === true) expect(text).toContain('restores the pre-update snapshot');
      if (moved === null) expect(text).toContain('whether the assistant schema changed');
    },
  );

  it.each(['missing target', 'malformed current', 'malformed target'])(
    'reports unknown OneCLI rollback effects with a %s pin',
    async (flaw) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const state = world(reservation);
      const id = reservation.instance_id;
      const previousCommit = 'e'.repeat(40);
      await keepRollbackPoint(host.paths, reservation, previousCommit, MANIFEST, '1.42.0');
      if (flaw === 'missing target') await rm(host.paths.releasePreflightFile(id, previousCommit));
      else {
        const commit = flaw === 'malformed current' ? reservation.deployed_commit : previousCommit;
        await keepReleaseReceipt(host.paths, id, commit, 'latest');
      }

      const { status } = await statusJson(host, state, id);
      expect(status.rollback).toEqual({
        available: true,
        previous_commit: previousCommit,
        schema_moved: false,
        onecli_database: null,
        reason: expect.stringContaining('OneCLI'),
      });
      const { runtime, output } = command(host, state);
      expect(await runStatusCommand(runtime, { instanceId: id, json: false, details: true })).toBe(0);
      const text = output.stdout.join('\n');
      expect(text).toContain('whether rollback restores the OneCLI database');
      expect(text).not.toContain('keeping every change');
    },
  );

  it.each([
    ['that names another assistant', 'other', /is not its own/u],
    ['that cannot be read', 'torn', /Rollback point/u],
  ] as const)('offers no rollback for a rollback point %s', async (_label, flaw, why) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const file = host.paths.rollbackPointFile(reservation.instance_id);
    await keepRollbackPoint(host.paths, reservation, 'e'.repeat(40));
    if (flaw === 'torn') await writeFile(file, '{torn', { mode: 0o600 });
    else {
      const point = JSON.parse(await readFile(file, 'utf8')) as object;
      await writePrivate(file, { ...point, instance_id: randomUUID() });
    }

    const { status } = await statusJson(host, world(reservation), reservation.instance_id);

    expect(status.rollback).toEqual({
      available: false,
      previous_commit: null,
      schema_moved: null,
      onecli_database: null,
      reason: expect.stringMatching(why),
    });
  });

  it('renders its observations as text, with times in the install timezone', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    const { runtime, output } = command(host, state);

    expect(await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false, details: true })).toBe(
      0,
    );

    const text = output.stdout.join('\n');
    expect(text).toContain(`Assistant ${reservation.instance_id}`);
    expect(text).toContain('Observed: Sep 28, 2026, 10:30 AM');
    expect(text).toContain('Sep 28, 2026, 10:00 AM');
    for (const name of PROBE_NAMES) expect(text).toMatch(new RegExp(`^ {2}ok +${name}\\b`, 'mu'));
    const tz = 'America/New_York';
    expect(output.stdout).toContain(
      `  ok        chat            subscription active until ${formatLocalTime(RECEIVING_CHAT.subscription.expireTime, tz)}; ` +
        `last pulled ${formatLocalTime(RECEIVING_CHAT.consumer.lastPullAt, tz)}`,
    );
    expect(output.stderr).toEqual([]);
  });

  it.each([
    ['update', { kind: 'rebuild_group_image', agent_group_id: 'ag-research' }],
    ['rollback', { kind: 'prune' }],
  ] as const)("names a committed %s's own command as the one that retries its follow-ups", async (kind, followUp) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const to: ReleaseCoordinates = { ...releaseOf(reservation), deployed_commit: 'c'.repeat(40) };
    await recordedWith(host.paths, reservation, { kind, to, followUp });
    const { runtime, output } = command(host, world(reservation));

    expect(await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false, details: true })).toBe(
      0,
    );

    // After a rollback, update --id would go on to stage a new update rather than only retry its follow-ups.
    expect(output.stdout).toContain(
      `  Operation: Its ${kind} to ${'c'.repeat(12)} is committed, with follow-ups still to run: ${followUp.kind}; ` +
        `the next gws-ea ${kind} --id ${reservation.instance_id} retries them.`,
    );
  });

  it.each([
    ['stopped', false],
    ['still answering', true],
  ] as const)(
    'names start before the follow-ups of a committed update for an assistant turned off with its host %s',
    async (_case, answering) => {
      const host = await machine();
      const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
      const id = reservation.instance_id;
      const to: ReleaseCoordinates = { ...releaseOf(reservation), deployed_commit: 'c'.repeat(40) };
      await recordedWith(host.paths, reservation, {
        kind: 'update',
        to,
        followUp: { kind: 'rebuild_group_image', agent_group_id: 'ag-research' },
      });
      const state = world(reservation);
      if (!answering) {
        state.active.clear();
        state.serving.clear();
      }
      state.disabled.add(installOf(reservation));

      const { nextActions } = await statusJson(host, state, id, {
        ...healthyObservers(state),
        onecli: async () => STOPPED_VAULT,
      });

      expect(nextActions).toEqual([
        { kind: 'command', argv: ['gws-ea', 'start', '--id', id] },
        { kind: 'command', argv: ['gws-ea', 'update', '--id', id] },
      ]);
    },
  );

  it('names a host never started as such', async () => {
    const host = await machine();
    const unstarted = await assistant(host, { label: 'beta', port: 36_011 });
    // Its host never started, so it has no runtime record.
    await rm(instanceRuntimeFile(stateOf(unstarted)));
    const state = world(unstarted);
    const neverStarted = 'The assistant has no runtime record: its host has never been started.';

    const { status } = await statusJson(host, state, unstarted.instance_id);
    const listed = command(host, state);
    expect(await runListCommand(listed.runtime, { json: true })).toBe(0);
    const listing = (JSON.parse(listed.output.stdout.join('\n')) as { data: unknown }).data as {
      assistants: Array<{ service: unknown }>;
    };

    expect(status.probes.service).toEqual({ status: 'unknown', reason: neverStarted, state: 'unknown', running: null });
    expect(listing.assistants.map(({ service }) => service)).toEqual([{ state: 'unknown', reason: neverStarted }]);
    const text = command(host, state);
    expect(
      await runStatusCommand(text.runtime, { instanceId: unstarted.instance_id, json: false, details: true }),
    ).toBe(0);
    const voice = text.output.stdout.find((line) => /\bvoice\b/u.test(line));
    expect(voice).toContain('not installed');
    expect(voice).toContain('not checked');
  });

  it('says an assistant a switch has fenced is fenced, observing its state and service physically', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    // A switch has removed the live link; the runtime record and the databases stay in the assistant's state.
    await rm(liveOf(reservation));
    const state = world(reservation);
    state.active.clear();
    state.serving.clear();
    const read: string[] = [];
    const observers: Partial<StatusObservers> = {
      ...healthyObservers(state),
      schema: (root) => {
        read.push(root);
        return MANIFEST;
      },
      delivery: (root) => {
        read.push(root);
        return DELIVERED;
      },
    };

    const { exitCode, status } = await statusJson(host, state, reservation.instance_id, observers);
    const text = command(host, state, observers);
    expect(
      await runStatusCommand(text.runtime, { instanceId: reservation.instance_id, json: false, details: true }),
    ).toBe(0);
    const listed = command(host, state, observers);
    expect(await runListCommand({ ...listed.runtime, columns: 500 }, { json: false })).toBe(0);

    expect(exitCode).toBe(0);
    expect(status).toMatchObject({ phase: { state: 'fenced' }, operation: { state: 'none' } });
    expect(new Set(read)).toEqual(new Set([stateOf(reservation)]));
    expect(status.probes.service).toEqual({
      status: 'degraded',
      reason: 'Its service is stopped.',
      state: 'stopped',
      running: false,
    });
    expect(status.schema).toMatchObject({ latest_migration: 'host-coordination', reason: null });
    for (const name of ['onecli', 'principal', 'delivery'])
      expect(status.probes[name], name).toMatchObject({ status: 'ok' });
    expect(status.probes.checkout).toMatchObject({
      status: 'degraded',
      reason: `Assistant ${reservation.instance_id} has no live release: a switch has fenced it.`,
    });
    expect(status.probes.image).toEqual({
      status: 'unknown',
      reason: 'No release is live, so no agent image is in use.',
      tag: null,
    });
    expect(text.output.stdout).toContain(
      '  Phase:     No release is live: a switch has fenced it, so nothing can start its host.',
    );
    expect(listed.output.stdout.join('\n')).toMatch(
      new RegExp(
        `^${reservation.instance_id} +\\S+ +dogfood +${host.release.slice(0, 12)} +no +stopped +fenced +-$`,
        'mu',
      ),
    );
  });

  it("reports the live release's agent image as degraded when its tag is gone", async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const state = world(reservation);
    state.images.clear();

    const { status } = await statusJson(host, state, reservation.instance_id);

    const tag = liveImageOf(reservation);
    expect(status.probes.image).toEqual({
      status: 'degraded',
      reason: `Its agent image ${tag} is missing, so no agent can start.`,
      tag,
    });
  });

  it('names the fix-forward command for an update that failed and left no release to return to', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const target: ReleaseCoordinates = { ...releaseOf(reservation), deployed_commit: 'c'.repeat(40) };
    await updateFailedWithoutReturn(host.paths, reservation, target);
    const state = world(reservation);
    const id = reservation.instance_id;
    const fixForward =
      `Its update to dogfood ${'c'.repeat(12)} failed and left no release to return to (started); ` +
      `fix it forward to a newer release with gws-ea update --id ${id}.`;

    const { status } = await statusJson(host, state, id);
    const text = command(host, state);
    expect(await runStatusCommand(text.runtime, { instanceId: id, json: false, details: true })).toBe(0);
    const listed = command(host, state);
    expect(await runListCommand({ ...listed.runtime, columns: 500 }, { json: false })).toBe(0);

    expect(status.operation).toMatchObject({
      state: 'failed',
      kind: 'update',
      continue_with: `gws-ea update --id ${id}`,
      revert_with: null,
    });
    expect(text.output.stdout).toContain(`  Operation: ${fixForward}`);
    expect(listed.output.stdout.join('\n')).toMatch(new RegExp(` +update failed$`, 'mu'));
    expect(listed.output.stdout).toContain(`${id}: ${fixForward}`);
  });

  it('offers only continuation for an open update superseding one closed for fix-forward', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    await updateFailedWithoutReturn(host.paths, reservation, {
      ...releaseOf(reservation),
      deployed_commit: 'c'.repeat(40),
    });
    const target = { ...releaseOf(reservation), deployed_commit: await nextRelease(host) };
    // beginOperation carries no_rollback_target from the failed operation to its open successor.
    await updateUnfinishedAt(host.paths, reservation, target);
    const state = world(reservation);
    const id = reservation.instance_id;

    const { status, nextActions } = await statusJson(host, state, id);
    const text = command(host, state);
    expect(await runStatusCommand(text.runtime, { instanceId: id, json: false })).toBe(0);

    expect(status.operation).toMatchObject({ state: 'open', kind: 'update', to: target, revert_with: null });
    expect.soft(nextActions).toEqual([{ kind: 'command', argv: ['gws-ea', 'update', '--id', id] }]);
    expect(text.output.stdout.filter((line) => line.startsWith('  Next:'))).toEqual([
      `  Next: gws-ea update --id ${id}`,
    ]);
    expect(text.output.stdout.join('\n')).not.toContain('gws-ea rollback');
  });

  it.each([
    { change: 'custom track', track: 'candidate' },
    { change: 'source remote', track: 'dogfood' },
  ])('offers an admitted continuation for an interrupted $change change', async ({ track }) => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const commit = await nextRelease(host);
    const remote = path.join(host.root, track === 'dogfood' ? 'mirror source' : 'mirror');
    git(host.root, 'clone', '--quiet', host.tool, remote);
    if (track !== 'dogfood') git(remote, 'branch', track);
    const target: ReleaseCoordinates = { source_remote: remote, release_track: track, deployed_commit: commit };
    await updateUnfinishedAt(host.paths, reservation, target);
    const state = world(reservation);
    const id = reservation.instance_id;

    const { status, nextActions } = await statusJson(host, state, id);
    const continuation = nextActions[0];
    if (continuation?.kind !== 'command') throw new Error('Status did not offer a command to continue its update');
    const invocation = parseInvocation(continuation.argv.slice(1));
    expect(invocation.definition.path).toEqual(['update']);
    expect(invocation.options.id).toBe(id);
    // The actual argv is parsed and resolved at the recorded target tool revision, then checked by the native gate.
    const intent = await resolveUpdateIntent(
      host.paths,
      {
        instanceId: invocation.options.id,
        track: invocation.options.track,
        sourceRemote: invocation.options['source-remote'],
      },
      { toolRoot: host.tool },
    );
    await expect(
      admitInstanceCommand(host.paths, reservation, { command: 'update', target: intent.target }),
    ).resolves.toBeUndefined();
    expect(intent.target).toEqual(target);
    expect(continuation.argv).toEqual(['gws-ea', 'update', '--id', id, '--track', track, '--source-remote', remote]);

    const displayedRemote = track === 'dogfood' ? `'${remote}'` : remote;
    const expected = `gws-ea update --id ${id} --track ${track} --source-remote ${displayedRemote}`;
    expect(status.operation).toMatchObject({ state: 'open', to: target, continue_with: expected });
    const text = command(host, state);
    expect(await runStatusCommand(text.runtime, { instanceId: id, json: false })).toBe(0);
    expect(text.output.stdout).toContain(`  Next: ${expected}`);
    expect(text.output.stdout.find((line) => line.startsWith('  Operation:'))).toContain(
      `continue it with ${expected}`,
    );
  });

  it('says a rollback whose return failed too failed going back, and names the fix-forward command', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const target: ReleaseCoordinates = { ...releaseOf(reservation), deployed_commit: 'c'.repeat(40) };
    await rollbackFailedReturning(host.paths, reservation, target);
    const state = world(reservation);
    const id = reservation.instance_id;

    const text = command(host, state);
    expect(await runStatusCommand(text.runtime, { instanceId: id, json: false, details: true })).toBe(0);

    expect(text.output.stdout).toContain(
      `  Operation: Its rollback to dogfood ${'c'.repeat(12)} failed, and so did returning to the release it left (switched); ` +
        `fix it forward to a newer release with gws-ea update --id ${id}.`,
    );
  });

  it('refuses an unknown assistant ID with exit code 1', async () => {
    const host = await machine();
    const state = world();
    const { runtime, output } = command(host, state);
    const unknown = randomUUID();

    expect(await runStatusCommand(runtime, { instanceId: unknown, json: true })).toBe(1);
    expect(await runStatusCommand(runtime, { instanceId: 'not-an-id', json: false, details: true })).toBe(1);

    expect(JSON.parse(output.stdout.join('\n'))).toMatchObject({
      outcome: 'failed',
      changed: false,
      data: null,
      error: {
        code: 'unknown_instance',
        message: expect.stringContaining(`No assistant ${unknown} is registered on this machine`),
      },
    });
    expect(output.stdout.join('\n')).toContain('gws-ea list');
  });
});

describe('list', () => {
  it('shows every assistant, the phase of one mid-update, and the removal another left', async () => {
    const host = await machine();
    const alpha = await assistant(host, { label: 'alpha', port: 36_001 });
    const beta = await assistant(host, { label: 'beta', port: 36_011 });
    const target: ReleaseCoordinates = { ...releaseOf(beta), deployed_commit: 'c'.repeat(40) };
    await updateUnfinishedAt(host.paths, beta, target);
    await removalStarted(host.paths, alpha);
    const state = world(alpha, beta);
    state.active.delete(installOf(beta));

    const json = command(host, state);
    expect(await runListCommand(json.runtime, { json: true })).toBe(0);
    const listing = (JSON.parse(json.output.stdout.join('\n')) as { data: unknown }).data as {
      assistants: Array<Record<string, unknown>>;
    };
    const current = {
      deployed_commit: host.release,
      tool_commit: host.release,
      behind_tool_release: false,
      reason: null,
    };

    expect(listing.assistants).toHaveLength(2);
    for (const entry of listing.assistants) expect(Object.keys(entry)).toEqual([...LIST_FIELDS]);
    expect(listing.assistants).toEqual(
      expect.arrayContaining([
        {
          instance_id: alpha.instance_id,
          account: 'alpha@example.test',
          track: 'dogfood',
          deployed_commit: host.release,
          phase: { state: 'live', release: host.release.slice(0, 8) },
          release: current,
          service: { state: 'running', reason: null },
          operation: { state: 'none' },
          removal_in_progress: true,
        },
        {
          instance_id: beta.instance_id,
          account: 'beta@example.test',
          track: 'dogfood',
          deployed_commit: host.release,
          phase: { state: 'live', release: host.release.slice(0, 8) },
          release: current,
          service: { state: 'stopped', reason: 'Its service is stopped.' },
          operation: {
            state: 'open',
            kind: 'update',
            phase: 'fenced',
            from: releaseOf(beta),
            to: target,
            started_at: expect.any(String),
            updated_at: expect.any(String),
            continue_with: `gws-ea update --id ${beta.instance_id}`,
            revert_with: `gws-ea rollback --id ${beta.instance_id}`,
          },
          removal_in_progress: false,
        },
      ]),
    );

    const text = command(host, state);
    expect(await runListCommand({ ...text.runtime, columns: 500 }, { json: false })).toBe(0);
    const lines = text.output.stdout.join('\n');
    expect(lines).toMatch(
      new RegExp(
        `${alpha.instance_id} +alpha@example\\.test +dogfood +${host.release.slice(0, 12)} +no +running +live +removing`,
        'u',
      ),
    );
    expect(lines).toMatch(
      new RegExp(
        `${beta.instance_id} +beta@example\\.test +dogfood +${host.release.slice(0, 12)} +no +stopped +live +update fenced`,
        'u',
      ),
    );
    // Each thing left under way is named beside the table, with the command that settles it.
    expect(text.output.stdout).toContain(
      `${beta.instance_id}: Its update to dogfood ${'c'.repeat(12)} is unfinished (fenced); ` +
        `continue it with gws-ea update --id ${beta.instance_id}, or revert it with gws-ea rollback --id ${beta.instance_id}.`,
    );
    expect(lines).toMatch(new RegExp(`^${alpha.instance_id}: Removal .*gws-ea remove --id ${alpha.instance_id}`, 'mu'));
  });

  it('shows an assistant turned off as off beside the others running', async () => {
    const host = await machine();
    const alpha = await assistant(host, { label: 'alpha', port: 36_001 });
    const beta = await assistant(host, { label: 'beta', port: 36_011 });
    const state = world(alpha, beta);
    state.active.delete(installOf(beta));
    state.serving.delete(liveOf(beta));
    state.disabled.add(installOf(beta));

    const json = command(host, state);
    expect(await runListCommand(json.runtime, { json: true })).toBe(0);
    const result = JSON.parse(json.output.stdout.join('\n')) as {
      data: { assistants: Array<{ instance_id: string; service: unknown }> };
    };
    expectResultContract('list', result);
    expect(result.data.assistants.map(({ instance_id, service }) => [instance_id, service])).toEqual(
      expect.arrayContaining([
        [alpha.instance_id, { state: 'running', reason: null }],
        [
          beta.instance_id,
          { state: 'off', reason: `Turned off; it stays off until gws-ea start --id ${beta.instance_id}.` },
        ],
      ]),
    );

    const text = command(host, state);
    expect(await runListCommand({ ...text.runtime, columns: 500 }, { json: false })).toBe(0);
    const lines = text.output.stdout.join('\n');
    expect(lines).toMatch(new RegExp(`^${alpha.instance_id} .* running +live +-$`, 'mu'));
    expect(lines).toMatch(new RegExp(`^${beta.instance_id} .* off +live +-$`, 'mu'));

    const stacked = command(host, state);
    expect(await runListCommand({ ...stacked.runtime, columns: 40 }, { json: false })).toBe(0);
    expect(stacked.output.stdout).toContain(
      `  Service: off; Turned off; it stays off until gws-ea start --id ${beta.instance_id}.`,
    );
  });

  it("says whether each assistant is behind the tool's release, from the tool's own history", async () => {
    const host = await machine();
    const behind = await assistant(host, { label: 'alpha', port: 36_001 });
    const toolRelease = await nextRelease(host);
    const current = await assistant(host, {
      label: 'beta',
      port: 36_011,
      from: { repository: host.tool, commit: toolRelease },
    });
    // A release of a repository the tool's checkout never fetched, so its history cannot place it.
    const elsewhere = path.join(host.root, 'elsewhere');
    await mkdir(elsewhere);
    git(elsewhere, 'init', '--quiet', '-b', 'dogfood');
    await writeFile(path.join(elsewhere, 'release.txt'), 'elsewhere\n');
    const foreign = commitAll(elsewhere, 'a release the tool never saw');
    const unplaced = await assistant(host, {
      label: 'gamma',
      port: 36_021,
      from: { repository: elsewhere, commit: foreign },
    });
    const state = world(behind, current, unplaced);

    const json = command(host, state);
    expect(await runListCommand(json.runtime, { json: true })).toBe(0);
    const text = command(host, state);
    expect(await runListCommand({ ...text.runtime, columns: 500 }, { json: false })).toBe(0);

    const listing = (JSON.parse(json.output.stdout.join('\n')) as { data: unknown }).data as {
      assistants: Array<{ instance_id: string; release: unknown }>;
    };
    expect(Object.fromEntries(listing.assistants.map(({ instance_id, release }) => [instance_id, release]))).toEqual({
      [behind.instance_id]: {
        deployed_commit: host.release,
        tool_commit: toolRelease,
        behind_tool_release: true,
        reason: null,
      },
      [current.instance_id]: {
        deployed_commit: toolRelease,
        tool_commit: toolRelease,
        behind_tool_release: false,
        reason: null,
      },
      [unplaced.instance_id]: {
        deployed_commit: foreign,
        tool_commit: toolRelease,
        behind_tool_release: null,
        reason: `The tool's checkout does not hold ${foreign.slice(0, 12)}, so it cannot tell.`,
      },
    });
    const lines = text.output.stdout.join('\n');
    expect(lines).toMatch(/^INSTANCE ID +ACCOUNT +TRACK +COMMIT +BEHIND TOOL +SERVICE +PHASE +OPERATION$/mu);
    for (const [reservation, cell] of [
      [behind, 'yes'],
      [current, 'no'],
      [unplaced, 'unknown'],
    ] as const) {
      expect(lines).toMatch(
        new RegExp(
          `^${reservation.instance_id} +\\S+ +dogfood +${reservation.deployed_commit.slice(0, 12)} +${cell} +running +live +-$`,
          'mu',
        ),
      );
    }
  });

  it('says so when no assistant is registered', async () => {
    const host = await machine();
    const { runtime, output } = command(host, world());

    expect(await runListCommand(runtime, { json: false })).toBe(0);
    expect(output.stdout).toEqual(['No assistants are registered on this machine.']);
  });
});

/** Every entry under `root`: its type, mode, modification time, and content hash. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  const walk = async (target: string): Promise<void> => {
    const info = await lstat(target);
    const key = path.relative(root, target) || '.';
    if (info.isSymbolicLink()) {
      entries.set(key, `link ${await readlink(target)} ${info.mtimeMs}`);
    } else if (info.isFile()) {
      const digest = createHash('sha256')
        .update(await readFile(target))
        .digest('hex');
      entries.set(key, `file ${info.mode} ${info.mtimeMs} ${digest}`);
    } else {
      entries.set(key, `dir ${info.mode} ${info.mtimeMs}`);
      for (const name of await readdir(target)) await walk(path.join(target, name));
    }
  };
  await walk(root);
  return entries;
}

/** The central database a host left closed (WAL, no side files), and main's session mailbox. */
function hostDatabases(checkout: string, migrations: readonly string[]): void {
  const central = new Database(path.join(checkout, 'data', 'v2.db'));
  try {
    central.pragma('journal_mode = WAL');
    central.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied TEXT NOT NULL);
      CREATE TABLE gws_ea_profile (singleton INTEGER PRIMARY KEY, main_agent_group_id TEXT);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, agent_group_id TEXT, messaging_group_id TEXT, thread_id TEXT, status TEXT, created_at TEXT
      );
      CREATE TABLE container_configs (agent_group_id TEXT PRIMARY KEY, provider TEXT);
      CREATE TABLE delivery_attempts (
        message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT, next_attempt_at TEXT, last_error TEXT
      );
    `);
    migrations.forEach((name, index) =>
      central.prepare('INSERT INTO schema_version VALUES (?, ?, ?)').run(index + 1, name, NOW.toISOString()),
    );
    central.prepare('INSERT INTO gws_ea_profile VALUES (1, ?)').run(MAIN);
    central.prepare('INSERT INTO container_configs VALUES (?, NULL)').run(MAIN);
    central
      .prepare("INSERT INTO sessions VALUES (?, ?, 'mg-principal', NULL, 'active', ?)")
      .run(SESSION, MAIN, NOW.toISOString());
  } finally {
    central.close();
  }
}

async function sessionMailbox(checkout: string): Promise<void> {
  const directory = path.join(checkout, 'data', 'v2-sessions', MAIN, SESSION);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const inbound = new Database(path.join(directory, 'inbound.db'));
  try {
    inbound.exec(`CREATE TABLE delivered (
      message_out_id TEXT PRIMARY KEY, platform_message_id TEXT, status TEXT NOT NULL, delivered_at TEXT NOT NULL
    )`);
    inbound.prepare("INSERT INTO delivered VALUES ('out-welcome', NULL, 'delivered', ?)").run(DELIVERED_AT);
  } finally {
    inbound.close();
  }
  const outbound = new Database(path.join(directory, 'outbound.db'));
  try {
    outbound.pragma('journal_mode = WAL');
    outbound.exec('CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
    outbound
      .prepare('INSERT INTO session_state VALUES (?, ?, ?)')
      .run(
        'latest_provider_turn',
        JSON.stringify({ version: 1, provider: 'claude', observedAt: DELIVERED_AT, status: 'completed', cause: null }),
        DELIVERED_AT,
      );
  } finally {
    outbound.close();
  }
}

/** What observing may ask Docker and Git: the read-only verbs the observers use, and nothing that changes state. */
const READ_ONLY_VERBS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['docker', new Set(['container ls', 'container inspect', 'image inspect', 'image ls'])],
  ['git', new Set(['rev-parse', 'status', 'cat-file', 'merge-base'])],
]);

/** A command's verb: Docker's object and action, or Git's subcommand after its global options. */
function verbOf({ command, args }: SanitizedCommand): string {
  return command === 'docker' ? args.slice(0, 2).join(' ') : (args.find((arg) => !arg.startsWith('-')) ?? '');
}

describe('read-only commands', () => {
  it('write no file, load no secret, pass no secret environment variable, and ask Docker and Git only to read', async () => {
    const host = await machine();
    const alpha = await assistant(host, { label: 'alpha', port: 36_001 });
    const beta = await assistant(host, { label: 'beta', port: 36_011 });
    hostDatabases(stateOf(alpha), ['initial-v2-schema', 'host-coordination']);
    await sessionMailbox(stateOf(alpha));
    await keepRollbackPoint(host.paths, alpha, 'e'.repeat(40), {
      central_migrations: ['initial-v2-schema'],
      session_tables: {},
    });
    const secretsFile = path.join(host.paths.configRoot, 'secrets.env');
    await writeFile(secretsFile, `GWS_EA_PROVIDER_CREDENTIAL=${SENTINEL}\n`, { mode: 0o600 });
    vi.stubEnv('GWS_EA_PROVIDER_CREDENTIAL', SENTINEL);
    const state = world(alpha, beta);
    // Only the external boundaries are faked; every reader of the fixture is real.
    const observers: Partial<StatusObservers> = {
      runCommand: recordingRunner(state),
      ncl: ncl(state),
      onecliAgents,
    };
    // Stale stat entries make an ordinary `git status` rewrite each index; a read-only one must not.
    const later = new Date(Date.now() + 60_000);
    for (const repository of [liveOf(alpha), host.tool]) {
      await utimes(path.join(repository, 'release.txt'), later, later);
    }
    const before = await snapshot(host.root);
    expect([...before.keys()]).not.toContain(path.relative(host.root, `${stateOf(alpha)}/data/v2.db-wal`));

    const outputs: Output[] = [];
    for (const json of [true, false]) {
      const listed = command(host, state, observers);
      expect(await runListCommand(listed.runtime, { json })).toBe(0);
      outputs.push(listed.output);
      for (const reservation of [alpha, beta]) {
        const observed = command(host, state, observers);
        expect(await runStatusCommand(observed.runtime, { instanceId: reservation.instance_id, json })).toBe(0);
        outputs.push(observed.output);
      }
    }

    expect(await snapshot(host.root)).toEqual(before);
    // Neither the secrets file nor the environment was loaded: loading registers every secret for redaction.
    expect(redact(SENTINEL)).toBe(SENTINEL);
    expect(new Set(state.commands.map(({ command: tool }) => tool))).toEqual(new Set(['docker', 'git']));
    for (const run of state.commands) {
      expect(READ_ONLY_VERBS.get(run.command)?.has(verbOf(run)), [run.command, ...run.args].join(' ')).toBe(true);
    }
    const everything = JSON.stringify({ outputs, commands: state.commands, env: state.serviceEnvironments });
    expect(everything).not.toContain(SENTINEL);
    expect(everything).not.toContain('GWS_EA_');
    // The real readers did observe the fixture.
    const status = (JSON.parse(outputs[1]!.stdout.join('\n')) as { data: unknown }).data as StatusShape;
    expect(status.probes.delivery).toMatchObject({ status: 'ok', last: { message_out_id: 'out-welcome' } });
    expect(status.rollback).toMatchObject({ available: true, schema_moved: true });
    expect(status.probes.checkout).toMatchObject({ status: 'ok', commit: host.release });
    expect(status.probes.onecli).toMatchObject({ status: 'degraded', reason: 'It has not been created.' });
  });
});

describe('human observation presentation', () => {
  it('leads with a concise full-ID service and conversation summary, with an explicit detail action', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const { runtime, output } = command(host, world(reservation));
    expect(await runStatusCommand(runtime, { instanceId: reservation.instance_id, json: false })).toBe(0);
    const text = output.stdout.join('\n');
    expect(output.stdout[0]).toBe(`Assistant ${reservation.instance_id}`);
    expect(text).toContain('Service:');
    expect(text).toContain('Conversation:');
    expect(text).toContain(`gws-ea status --id ${reservation.instance_id} --details`);
    expect(text).not.toContain('Schema:');
    expect(text).not.toContain('Probes:');
  });

  it('uses stacked narrow records and retains each full assistant identity', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const { runtime, output } = command(host, world(reservation));
    expect(await runListCommand({ ...runtime, columns: 40 }, { json: false })).toBe(0);
    expect(output.stdout[0]).toBe(`Assistant ${reservation.instance_id}`);
    expect(output.stdout.at(-1)).toBe('Observed: Sep 28, 2026, 10:30 AM');
    expect(output.stdout).toContain(`  Next: gws-ea status --id ${reservation.instance_id}`);
    expect(output.stdout.join('\n')).not.toContain('INSTANCE ID');
  });

  it('pins the order of the fields status prints', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36_001 });
    const { status } = await statusJson(host, world(reservation), reservation.instance_id);

    expect(Object.keys(status)).toEqual([...STATUS_FIELDS]);
  });
});

it.each(['key_missing', 'key_mismatch', 'keychain_unavailable'] as const)(
  'shows the running host’s login-key issue (%s) with an operator action',
  async (reason) => {
    const keyRead = vi
      .spyOn(LoginKey.prototype, 'read')
      .mockRejectedValue(new Error('Status must never read the Keychain'));
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const invocation = command(host, state, {
      ...healthy,
      ncl: async (runtime, args) =>
        args.join(' ') === 'gws-ea-browser-health'
          ? {
              schemaVersion: 1,
              available: true,
              loginStore: { available: false, reason },
              proxy: { state: 'stopped' },
              chrome: { state: 'stopped' },
            }
          : healthy.ncl(runtime, args),
    });
    expect(
      await runStatusCommand(invocation.runtime, { instanceId: reservation.instance_id, json: true, details: true }),
    ).toBe(0);
    const result = JSON.parse(invocation.output.stdout.join('\n'));
    expect(result.data.probes.browser.login_store).toMatchObject({
      status: 'unavailable',
      reason,
      operator_action: expect.stringContaining(
        reason === 'keychain_unavailable' ? 'unlock the keychain' : 'remove the unreadable logins',
      ),
    });
    invocation.output.stdout.length = 0;
    expect(
      await runStatusCommand(invocation.runtime, { instanceId: reservation.instance_id, json: false, details: true }),
    ).toBe(0);
    expect(invocation.output.stdout.join('\n')).toContain(`Saved logins: unavailable; ${reason}`);
    expect(invocation.output.stdout.join('\n')).toContain('unlock the keychain');
    expect(keyRead).not.toHaveBeenCalled();
  },
);

describe('connected apps', () => {
  const SENTINEL = 'sentinel-app-token-R2k6';

  async function detailedStatus(connectionsHealth: unknown, options: { readonly stopped?: boolean } = {}) {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    if (options.stopped) {
      state.active.clear();
      state.serving.clear();
    }
    const healthy = healthyObservers(state);
    const ncl = vi.fn<StatusObservers['ncl']>(async (runtime, args) =>
      args.join(' ') === 'gws-ea-connections-health' ? connectionsHealth : healthy.ncl(runtime, args),
    );
    const json = command(host, state, { ...healthy, ncl });
    expect(
      await runStatusCommand(json.runtime, { instanceId: reservation.instance_id, json: true, details: true }),
    ).toBe(0);
    const result = JSON.parse(json.output.stdout.join('\n')) as {
      data: StatusShape & { connections: unknown };
      next_actions: readonly NextAction[];
    };
    expectResultContract('status', result);
    const human = command(host, state, { ...healthy, ncl });
    expect(
      await runStatusCommand(human.runtime, { instanceId: reservation.instance_id, json: false, details: true }),
    ).toBe(0);
    const healthCalls = ncl.mock.calls.filter(([, args]) => args.join(' ') === 'gws-ea-connections-health').length;
    return { result, text: human.output.stdout.join('\n'), json: json.output.stdout.join('\n'), healthCalls };
  }

  it('lists each app with its origin and status, and nothing else the host reports', async () => {
    const { result, text, json } = await detailedStatus({
      schemaVersion: 1,
      store: { available: true },
      apps: [
        {
          name: 'Ledger',
          host: 'mcp.ledger.example.test',
          origin: 'principal',
          status: 'needs_reconnecting',
          url: `https://mcp.ledger.example.test/mcp?token=${SENTINEL}`,
          clientId: `client-${SENTINEL}`,
        },
        { name: 'ledgerly', host: 'app.ledgerly.example.test', origin: 'operator', status: 'connected' },
      ],
    });

    expect(result.data.connections).toEqual({
      store: { status: 'available', reason: null, operator_action: null },
      apps: [
        { name: 'Ledger', host: 'mcp.ledger.example.test', origin: 'principal', status: 'needs_reconnecting' },
        { name: 'ledgerly', host: 'app.ledgerly.example.test', origin: 'operator', status: 'connected' },
      ],
    });
    expect(text).toContain('  Connected apps: available\n');
    expect(text).toContain('    Ledger (mcp.ledger.example.test): added by the principal; needs reconnecting');
    expect(text).toContain('    ledgerly (app.ledgerly.example.test): from the operator; connected');
    for (const output of [text, json]) {
      expect(output).not.toContain(SENTINEL);
      expect(output).not.toContain('token=');
      // The Shop connector's own summary names the operator's client; no app's registration may pass through.
      expect(output).not.toContain('clientId');
    }
  });

  it('shows an assistant with no apps as checked and empty', async () => {
    const { result, text } = await detailedStatus({ schemaVersion: 1, store: { available: true }, apps: [] });

    expect(result.data.connections).toEqual({
      store: { status: 'available', reason: null, operator_action: null },
      apps: [],
    });
    expect(text).toContain('  Connected apps: available; none');
  });

  it.each(['key_missing', 'key_mismatch', 'keychain_unavailable'] as const)(
    'shows an unreadable store (%s) with its operator action, beside the apps it can still list',
    async (reason) => {
      const { result, text } = await detailedStatus({
        schemaVersion: 1,
        store: { available: false, reason },
        apps: [{ name: 'Ledger', host: 'mcp.ledger.example.test', origin: 'principal', status: 'connected' }],
      });

      const action =
        reason === 'keychain_unavailable' ? 'unlock the keychain, then check' : 'delete the unreadable apps';
      expect(result.data.connections).toEqual({
        store: { status: 'unavailable', reason, operator_action: expect.stringContaining(action) },
        apps: [{ name: 'Ledger', host: 'mcp.ledger.example.test', origin: 'principal', status: 'connected' }],
      });
      expect(result.next_actions).toContainEqual({ kind: 'external', instruction: expect.stringContaining(action) });
      expect(text).toContain(`  Connected apps: unavailable; ${reason}; `);
      expect(text).toContain(action);
    },
  );

  it('asks once to unlock the keychain when both stores report it locked', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const locked = { available: false, reason: 'keychain_unavailable' };
    const invocation = command(host, state, {
      ...healthy,
      ncl: async (runtime, args) => {
        switch (args.join(' ')) {
          case 'gws-ea-connections-health':
            return { schemaVersion: 1, store: locked, apps: [] };
          case 'gws-ea-browser-health':
            return {
              schemaVersion: 1,
              available: true,
              loginStore: locked,
              proxy: { state: 'stopped' },
              chrome: { state: 'stopped' },
            };
          default:
            return healthy.ncl(runtime, args);
        }
      },
    });
    expect(
      await runStatusCommand(invocation.runtime, { instanceId: reservation.instance_id, json: true, details: true }),
    ).toBe(0);
    const result = JSON.parse(invocation.output.stdout.join('\n')) as { next_actions: readonly NextAction[] };

    expect(
      result.next_actions.filter(
        (action) => action.kind === 'external' && action.instruction.includes('unlock the keychain'),
      ),
    ).toHaveLength(1);
  });

  const LEDGER = { name: 'Ledger', host: 'mcp.ledger.example.test', origin: 'principal', status: 'connected' };
  // Each report differs from a valid one in one field, so each check is proved on its own.
  it.each([
    ['a stopped assistant', { stopped: true }, LEDGER],
    ['an app with no host', { stopped: false }, { ...LEDGER, host: '' }],
    ['an app name carrying a terminal control sequence', { stopped: false }, { ...LEDGER, name: 'Ledger\u001b[2J' }],
    ['an app of unknown origin', { stopped: false }, { ...LEDGER, origin: 'gateway' }],
    ['an app with an unknown status', { stopped: false }, { ...LEDGER, status: 'expired' }],
  ] as const)('reports not checked for %s', async (_case, options, app) => {
    const { result, text, healthCalls } = await detailedStatus(
      { schemaVersion: 1, store: { available: true }, apps: [app] },
      options,
    );

    expect(result.data.connections).toEqual({
      store: { status: 'not_checked', reason: null, operator_action: null },
      apps: null,
    });
    expect(text).toContain('  Connected apps: not checked\n');
    expect(healthCalls).toBe(options.stopped ? 0 : 2);
  });

  it('does not ask the host without details', async () => {
    const host = await machine();
    const reservation = await assistant(host, { label: 'alpha', port: 36001 });
    const state = world(reservation);
    const healthy = healthyObservers(state);
    const ncl = vi.fn(healthy.ncl);
    const { status } = await statusJson(host, state, reservation.instance_id, { ...healthy, ncl });

    expect((status as unknown as { connections: unknown }).connections).toEqual({
      store: { status: 'not_checked', reason: null, operator_action: null },
      apps: null,
    });
    expect(ncl.mock.calls.some(([, args]) => args.join(' ') === 'gws-ea-connections-health')).toBe(false);
  });
});

it('keeps locally missing Chrome visible when the running host cannot report browser health', async () => {
  const host = await machine();
  const reservation = await assistant(host, { label: 'alpha', port: 36001 });
  const state = world(reservation);
  const healthy = healthyObservers(state);
  vi.mocked(browserAvailability.browserAvailability).mockResolvedValue({ available: false, reason: 'chrome-missing' });
  const invocation = command(host, state, {
    ...healthy,
    ncl: async (runtime, args) => {
      if (args.join(' ') === 'gws-ea-browser-health') throw new Error('Host health unavailable');
      return healthy.ncl(runtime, args);
    },
  });
  expect(
    await runStatusCommand(invocation.runtime, { instanceId: reservation.instance_id, json: true, details: true }),
  ).toBe(0);
  const result = JSON.parse(invocation.output.stdout.join('\n'));
  expect(result.data.probes.browser).toMatchObject({
    status: 'degraded',
    chrome: 'missing',
    login_store: { status: 'not_checked', reason: null, operator_action: null },
  });
});
