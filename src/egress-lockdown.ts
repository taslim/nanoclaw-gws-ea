/**
 * Egress lockdown — force all agent traffic through the selected gateway.
 * Agents run on a Docker `--internal` network (no internet route) with the
 * gateway attached as host.docker.internal, so the injected proxy is the only
 * reachable hop. Non-root, no NET_ADMIN — the agent can't undo it.
 *
 * Fail-fast: when the flag is on but the network/gateway can't be set up, throw
 * rather than silently spawn an agent with open egress.
 */
import { EGRESS_LOCKDOWN, EGRESS_NETWORK } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { realCli } from './drivers/cli.js';
import type { NetworkAccessIntent } from './drivers/types.js';
import { log } from './log.js';

export { EGRESS_NETWORK };

const PROOF_TTL_MS = 30_000;
const INSPECT_FORMAT = '{{.Id}}|{{.Internal}}|{{range .Containers}}{{.Name}} {{end}}';

interface Gateway {
  identity: string;
  endpoint: string;
}

export interface NetworkAttachment {
  name: string;
  networks: Record<string, { NetworkID?: string } | null>;
}

type NetworkCheck =
  | { kind: 'idle' }
  | { kind: 'checking'; gateway: Gateway; task: Promise<string> }
  | { kind: 'verified'; gateway: Gateway; id: string; expires: number };

// The sweep re-heals the last selected gateway after its container is restarted.
let selectedAccess: NetworkAccessIntent | undefined;
let check: NetworkCheck = { kind: 'idle' };

/** Raised when lockdown is requested but can't be established. */
export class EgressLockdownError extends Error {
  constructor(reason: string) {
    super(`Egress lockdown is on (NANOCLAW_EGRESS_LOCKDOWN=true) but ${reason}. Refusing to spawn with open egress.`);
    this.name = 'EgressLockdownError';
  }
}

function docker(args: string[]): Promise<string> {
  return realCli(CONTAINER_RUNTIME_BIN).run(['network', ...args], { timeoutMs: 15_000 });
}

function diagnostic(error: unknown): string {
  if (error instanceof Error && 'stderr' in error && typeof error.stderr === 'string') return error.stderr;
  return error instanceof Error ? error.message : String(error);
}

function gatewayFor(access: NetworkAccessIntent): Gateway {
  if (access.target.kind !== 'runtime') {
    throw new EgressLockdownError(`the selected gateway target '${access.target.kind}' cannot join a locked network`);
  }
  return { identity: access.target.identity, endpoint: access.endpoint };
}

function sameGateway(a: Gateway, b: Gateway): boolean {
  return a.identity === b.identity && a.endpoint === b.endpoint;
}

/** One daemon snapshot binds isolation, the exact network ID and gateway membership. */
async function inspect(identity: string): Promise<{ id: string; attached: boolean } | undefined> {
  let output: string;
  try {
    output = await docker(['inspect', EGRESS_NETWORK, '--format', INSPECT_FORMAT]);
  } catch (error) {
    if (/no such network|network [^\r\n]+ not found/i.test(diagnostic(error))) return undefined;
    throw new EgressLockdownError(`the "${EGRESS_NETWORK}" network could not be inspected`);
  }
  const [id, internal, names, extra] = output.trim().split('|');
  if (internal === 'false') throw new EgressLockdownError(`the "${EGRESS_NETWORK}" network is not internal`);
  if (!/^[a-f0-9]{64}$/.test(id) || internal !== 'true' || names === undefined || extra !== undefined) {
    throw new EgressLockdownError(`the "${EGRESS_NETWORK}" network could not be inspected`);
  }
  return { id, attached: names.split(/\s+/).includes(identity) };
}

async function verifyNetwork({ identity, endpoint }: Gateway): Promise<string> {
  let network = await inspect(identity);
  if (!network) {
    try {
      await docker(['create', '--internal', EGRESS_NETWORK]);
    } catch (error) {
      if (!/network .*already exists/i.test(diagnostic(error))) {
        throw new EgressLockdownError(`the "${EGRESS_NETWORK}" internal network could not be created`);
      }
    }
    // Even a successful creation does not prove which network currently owns the name.
    network = await inspect(identity);
    if (!network) throw new EgressLockdownError(`the "${EGRESS_NETWORK}" internal network could not be created`);
  }
  if (network.attached) return network.id;

  const refused = new EgressLockdownError(`gateway target "${identity}" could not be attached to "${EGRESS_NETWORK}"`);
  try {
    await docker(['connect', '--alias', endpoint, network.id, identity]);
  } catch (error) {
    if (!/endpoint .*already exists/i.test(diagnostic(error))) throw refused;
  }
  const connected = await inspect(identity);
  if (!connected?.attached || connected.id !== network.id) throw refused;
  log.info('Egress lockdown: gateway attached', { network: EGRESS_NETWORK, gateway: identity, endpoint });
  return network.id;
}

/**
 * Every new spawn and sweep needs current gateway membership. Concurrent
 * callers may share the same check. The immutable ID, never the reusable
 * name, goes into docker create so a replacement cannot inherit the verdict.
 */
export async function ensureEgressNetwork(access = selectedAccess): Promise<string | undefined> {
  if (!EGRESS_LOCKDOWN || !access) return undefined;
  const gateway = gatewayFor(access);
  selectedAccess = access;
  while (check.kind === 'checking') {
    if (sameGateway(check.gateway, gateway)) return check.task;
    // Different targets share only the network creation boundary.
    await check.task.catch(() => undefined);
  }
  const task = Promise.resolve().then(() => verifyNetwork(gateway));
  check = { kind: 'checking', gateway, task };
  try {
    const id = await task;
    check = { kind: 'verified', gateway, id, expires: performance.now() + PROOF_TTL_MS };
    return id;
  } catch (error) {
    check = { kind: 'idle' };
    throw error;
  }
}

/**
 * An adopted container must have exactly the verified network. The internal
 * flag is immutable for an ID. During a burst of adoptions reuse that fact
 * only if one live container inspect proves both endpoints still use that ID.
 */
export async function onEgressNetworkOnly(
  access: NetworkAccessIntent,
  attachedNetworks: (gateway?: string) => Promise<NetworkAttachment[]>,
): Promise<boolean> {
  if (!EGRESS_LOCKDOWN) return true;
  const gateway = gatewayFor(access);
  const proof =
    check.kind === 'verified' && sameGateway(check.gateway, gateway) && check.expires > performance.now()
      ? check
      : undefined;
  const [agent, target] = await attachedNetworks(proof?.gateway.identity).catch((error: unknown) => {
    if (check === proof) check = { kind: 'idle' };
    throw error;
  });
  const agentId = agent.networks[EGRESS_NETWORK]?.NetworkID;
  if (
    proof &&
    check === proof &&
    proof.expires > performance.now() &&
    agentId === proof.id &&
    target?.name === gateway.identity &&
    target.networks[EGRESS_NETWORK]?.NetworkID === proof.id
  ) {
    return Object.keys(agent.networks).length === 1;
  }
  const id = await ensureEgressNetwork(access);
  return id !== undefined && agentId === id && Object.keys(agent.networks).length === 1;
}
