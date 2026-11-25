/**
 * What create and resume need from this machine and the operator's Google
 * sign-in, checked before anything is reserved and again on every resume.
 * Local checks run first, so a stopped Docker is named before anyone is asked
 * to sign in.
 */
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { errorCode } from '../community-portal/errors.js';
import { SignInRequired, withGoogleSignIn, type Interaction } from './events.js';
import {
  activeGcloudAccount,
  assertGcloudInstalled,
  assertGcloudSignedIn,
  isConsumerGoogleAccount,
  isGoogleAccountAddress,
} from './gcloud.js';
import { protectFromAgentMounts } from './mount-allowlist.js';
import { CONTROL_PLANE_ROOT, canonicalPath, type ControlPlanePaths } from './paths.js';
import {
  buildToolEnvironment,
  checkedRunner,
  missingExecutable,
  resolvePersistedExecutable,
  runSanitizedCommandOutcome,
  type SanitizedCommand,
  type SanitizedCommandOutcomeRunner,
} from './process.js';
import { instanceServicePlatform } from './service-coordinates.js';
import { GwsEaError, type GwsEaErrorDetails } from './types.js';
import { isRecord, parseJson, unixSocketPath } from './validation.js';

const DOCKER_PING_TIMEOUT_MS = 5_000;
const TOOL_TIMEOUT_MS = 30_000;

/** gws-ea's own roots: executables may not live in its state, and agent mounts may not reach any of them. */
export type PrerequisitePaths = Pick<ControlPlanePaths, 'configRoot' | 'stateRoot' | 'logsRoot'>;

export type PrerequisiteRequest =
  /** `account` is `--google-account`; without it the operator confirms the signed-in account. */
  | { readonly command: 'create'; readonly paths: PrerequisitePaths; readonly account?: string }
  /**
   * `account` is the reserved account, which must still be signed in;
   * `dockerEndpoint`, once create recorded it, is probed instead of the active context.
   */
  | {
      readonly command: 'resume';
      readonly paths: PrerequisitePaths;
      readonly account: string;
      readonly dockerEndpoint?: string;
    };

export interface Prerequisites {
  readonly platform: 'macos' | 'linux';
  readonly homeDirectory: string;
  readonly runningAsRoot: boolean;
  /** Real path of the Node.js running gws-ea, which can replace a process (`process.execve`). */
  readonly nodePath: string;
  /** The active Docker context's local `unix://` endpoint, answered by a running daemon. */
  readonly dockerEndpoint: string;
  /** The signed-in Google Workspace account that owns the assistant's Google Cloud project. */
  readonly account: string;
}

export type PrerequisiteInteraction = Pick<Interaction, 'signInToGoogleCloud' | 'confirmGoogleAccount'>;

export interface PrerequisiteDependencies {
  readonly runCommand?: SanitizedCommandOutcomeRunner;
  readonly resolvePersisted?: typeof resolvePersistedExecutable;
  readonly node?: Pick<NodeJS.Process, 'version' | 'execPath' | 'execve'>;
  readonly platform?: NodeJS.Platform;
  /** The shared NanoClaw mount allowlist; its documented location under the home directory by default. */
  readonly mountAllowlistFile?: string;
}

/**
 * NanoClaw's longest socket under a state root: it binds `data/ncl.sock` and
 * `data/cli.sock`, as long as each other, in its working directory, which is
 * a release's physical folder, `<state root>/<8 hex>/<8 hex>`.
 */
const LONGEST_SOCKET = path.join('12345678', '12345678', 'data', 'ncl.sock');

/** The longest path a Unix socket may have: `sun_path` holds 104 bytes on macOS and 108 on Linux, with the NUL. */
const SOCKET_PATH_LIMIT: Readonly<Record<Prerequisites['platform'], number>> = { macos: 103, linux: 107 };

/**
 * A state root under which NanoClaw could not bind its sockets is refused
 * before anything is created: a host that cannot bind `ncl` never starts. The
 * root is measured as the kernel sees it, every link resolved, so a root
 * under `/var` counts as `/private/var` on macOS.
 */
function assertSocketPathsFit(stateRoot: string, platform: Prerequisites['platform']): void {
  const socket = path.join(canonicalPath(stateRoot), LONGEST_SOCKET);
  const bytes = Buffer.byteLength(socket);
  const limit = SOCKET_PATH_LIMIT[platform];
  if (bytes <= limit) return;
  throw new GwsEaError(
    'state_root_too_long',
    `The state root ${stateRoot} is too long: an assistant's NanoClaw socket under it, ${socket}, would be ${bytes} bytes, and ${platform === 'macos' ? 'macOS' : 'Linux'} allows ${limit}. Choose a shorter state root with GWS_EA_STATE_ROOT, then retry.`,
    { details: { stateRoot, socket, bytes, limit } },
  );
}

function toolEnvironment(): Readonly<Record<string, string>> {
  return buildToolEnvironment(process.env, { HOME: os.homedir() });
}

function toolCommand(command: string, args: readonly string[]): SanitizedCommand {
  return { command, args, cwd: CONTROL_PLANE_ROOT, env: toolEnvironment(), timeoutMs: TOOL_TIMEOUT_MS };
}

function supportedPlatform(platform: NodeJS.Platform): Prerequisites['platform'] {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new GwsEaError('unsupported_platform', 'GWS-EA supports macOS and Linux hosts');
  }
  return instanceServicePlatform(platform);
}

const MINIMUM_NODE_MAJOR = 24;

/** GWS-EA is built and tested on Node.js 24 only. */
export function assertSupportedNode(node: Pick<NodeJS.Process, 'version'>): void {
  const major = Number(/^v(\d+)\./u.exec(node.version)?.[1]);
  if (major >= MINIMUM_NODE_MAJOR) return;
  throw new GwsEaError(
    'node_unsupported',
    `GWS-EA needs Node.js ${MINIMUM_NODE_MAJOR} or later, and the node first on PATH is ${node.version}. Run bash gws-ea.sh from the GWS-EA checkout to install it, put it first on PATH, then retry.`,
    { details: { version: node.version } },
  );
}

async function assertTools(runner: SanitizedCommandOutcomeRunner): Promise<void> {
  const run = checkedRunner(runner);
  await run(toolCommand('git', ['--version'])).catch((error: unknown) =>
    missingExecutable(error, 'git_required', 'Git is required but was not found on PATH. Install it, then retry.'),
  );
  await run(toolCommand('pnpm', ['--version'])).catch((error: unknown) =>
    missingExecutable(
      error,
      'pnpm_required',
      'pnpm is required but was not found on PATH. Install it (https://pnpm.io/installation), then retry.',
    ),
  );
}

type DockerDaemonState =
  { readonly state: 'running' } | { readonly state: 'stopped' | 'no-permission'; readonly evidence: string };

function pingDocker(socketPath: string): Promise<DockerDaemonState> {
  return new Promise((resolve) => {
    const request = httpRequest(
      { socketPath, path: '/_ping', method: 'GET', agent: false, timeout: DOCKER_PING_TIMEOUT_MS },
      (response) => {
        response.resume();
        resolve(
          response.statusCode === 200
            ? { state: 'running' }
            : { state: 'stopped', evidence: `HTTP ${response.statusCode}` },
        );
      },
    );
    request.once('timeout', () => {
      resolve({ state: 'stopped', evidence: `no answer within ${DOCKER_PING_TIMEOUT_MS / 1000}s` });
      request.destroy();
    });
    request.once('error', (error) => {
      const errno = errorCode(error, 'unknown');
      resolve({ state: errno === 'EACCES' || errno === 'EPERM' ? 'no-permission' : 'stopped', evidence: errno });
    });
    request.end();
  });
}

export async function dockerAnswers(endpoint: string): Promise<boolean> {
  const socket = unixSocketPath(endpoint);
  return socket !== undefined && (await pingDocker(socket)).state === 'running';
}

function parseDockerContext(stdout: string): { readonly name: string; readonly endpoint: string } {
  const parsed = parseJson(stdout, 'docker context inspect output', 'invalid_docker_output');
  const context: unknown = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : undefined;
  const endpoints = isRecord(context) && isRecord(context.Endpoints) ? context.Endpoints : undefined;
  const docker = endpoints && isRecord(endpoints.docker) ? endpoints.docker : undefined;
  if (!isRecord(context) || typeof context.Name !== 'string' || typeof docker?.Host !== 'string') {
    throw new GwsEaError('invalid_docker_output', 'docker context inspect returned no Docker endpoint');
  }
  return { name: context.Name, endpoint: docker.Host };
}

/**
 * Only a local `unix://` socket answered by a running daemon is accepted. The
 * context is read under the same environment every tool gets.
 */
export async function resolveDockerEndpoint(
  runner: SanitizedCommandOutcomeRunner = runSanitizedCommandOutcome,
): Promise<string> {
  const { stdout } = await checkedRunner(runner)(toolCommand('docker', ['context', 'inspect'])).catch(
    (error: unknown) =>
      missingExecutable(
        error,
        'docker_required',
        'Docker is required but was not found on PATH. Install Docker Desktop (macOS) or Docker Engine (Linux), then retry.',
      ),
  );
  const { name, endpoint } = parseDockerContext(stdout);
  const socket = unixSocketPath(endpoint);
  if (!socket) {
    throw new GwsEaError(
      'docker_remote',
      `The active Docker context ${name} points at ${endpoint}; GWS-EA needs a local Docker daemon on a unix:// socket. Switch to a local context (docker context use <name>), then retry.`,
      { details: { context: name, endpoint } },
    );
  }
  await assertDockerRunning(endpoint, socket, {
    where: `the endpoint of the active context ${name}`,
    fix: 'Start Docker, or switch to a running local context (docker context use <name>), then retry.',
    details: { context: name },
  });
  return endpoint;
}

/**
 * Resume probes the endpoint create recorded rather than the active context,
 * so switching contexts can neither move nor strand a running assistant.
 */
export async function probeRecordedDockerEndpoint(endpoint: string): Promise<string> {
  const socket = unixSocketPath(endpoint);
  if (!socket) throw new GwsEaError('docker_remote', `The recorded Docker endpoint ${endpoint} is not a local socket`);
  await assertDockerRunning(endpoint, socket, {
    where: 'the endpoint this assistant was created with',
    fix: 'Start Docker there, then retry.',
    details: {},
  });
  return endpoint;
}

async function assertDockerRunning(
  endpoint: string,
  socket: string,
  context: { readonly where: string; readonly fix: string; readonly details: GwsEaErrorDetails },
): Promise<void> {
  const daemon = await pingDocker(socket);
  if (daemon.state === 'running') return;
  const details = { ...context.details, endpoint, evidence: daemon.evidence };
  if (daemon.state === 'no-permission') {
    throw new GwsEaError(
      'docker_permission_denied',
      `This user may not use the Docker daemon at ${endpoint} (${daemon.evidence}). Grant access to its socket (on Linux, add the user to the docker group and sign in again), then retry.`,
      { details },
    );
  }
  throw new GwsEaError(
    'docker_stopped',
    `Docker is not running at ${endpoint}, ${context.where} (${daemon.evidence}). ${context.fix}`,
    { details },
  );
}

function assertWorkspaceAccount(account: string): void {
  if (!isConsumerGoogleAccount(account)) return;
  throw new GwsEaError(
    'consumer_google_account',
    `${account} is a personal Google account; the assistant's Google Cloud project needs a Google Workspace account. Sign in with one (gcloud auth login <account> --force) or pass --google-account <account>, then retry.`,
  );
}

async function confirmedAccount(
  interaction: PrerequisiteInteraction,
  runner: SanitizedCommandOutcomeRunner,
): Promise<string> {
  for (let signedIn = false; ; signedIn = true) {
    const active = await activeGcloudAccount(runner);
    if (active !== undefined) {
      assertWorkspaceAccount(active);
      if (await interaction.confirmGoogleAccount(active)) return active;
    } else if (signedIn) {
      throw new SignInRequired('Google Cloud sign-in finished without a signed-in account');
    }
    // Nobody is signed in, or the operator wants another account: the browser flow lets them pick one.
    await interaction.signInToGoogleCloud();
  }
}

async function googleAccount(
  request: PrerequisiteRequest,
  interaction: PrerequisiteInteraction,
  runner: SanitizedCommandOutcomeRunner,
): Promise<string> {
  if (request.account !== undefined) {
    if (!isGoogleAccountAddress(request.account)) {
      throw new GwsEaError('invalid_arguments', '--google-account: enter the email address of a Google account', {
        details: { flag: '--google-account' },
      });
    }
    assertWorkspaceAccount(request.account);
  }
  await assertGcloudInstalled(runner);
  const account = request.account ?? (await confirmedAccount(interaction, runner));
  await withGoogleSignIn(
    () => assertGcloudSignedIn(account, runner),
    () => interaction.signInToGoogleCloud(account),
  );
  return account;
}

export async function checkPrerequisites(
  request: PrerequisiteRequest,
  interaction: PrerequisiteInteraction,
  dependencies: PrerequisiteDependencies = {},
): Promise<Prerequisites> {
  const runner = dependencies.runCommand ?? runSanitizedCommandOutcome;
  const resolvePersisted = dependencies.resolvePersisted ?? resolvePersistedExecutable;
  const node = dependencies.node ?? process;
  const checkoutRoots = [request.paths.stateRoot];
  const homeDirectory = os.homedir();

  const platform = supportedPlatform(dependencies.platform ?? process.platform);
  if (request.command === 'create') {
    assertSocketPathsFit(request.paths.stateRoot, platform);
  }
  assertSupportedNode(node);
  await protectFromAgentMounts(request.paths, {
    homeDirectory,
    ...(dependencies.mountAllowlistFile ? { file: dependencies.mountAllowlistFile } : {}),
  });
  const nodePath = await resolvePersisted(node.execPath, { checkoutRoots });
  await assertTools(runner);
  const dockerEndpoint =
    request.command === 'resume' && request.dockerEndpoint !== undefined
      ? await probeRecordedDockerEndpoint(request.dockerEndpoint)
      : await resolveDockerEndpoint(runner);
  const account = await googleAccount(request, interaction, runner);
  return {
    platform,
    homeDirectory,
    runningAsRoot: process.getuid?.() === 0,
    nodePath,
    dockerEndpoint,
    account,
  };
}
