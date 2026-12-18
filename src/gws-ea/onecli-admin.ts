/**
 * gws-ea's administration of an instance's OneCLI, over its REST API. Every
 * call goes to the supplied app or gateway URL with the supplied key, never to
 * anything the environment names; it refuses a redirect and has its own
 * timeout. No answer's body ever reaches an error or a log: a new secret's
 * answer previews its value, and the agent list carries each agent's access
 * token.
 */
import { registerSecret } from './redact.js';
import { GwsEaError } from './types.js';
import { isRecord, requireString } from './validation.js';
import type { ProviderCredential, ProviderCredentialMetadata } from '../provider-credential.js';

const REQUEST_TIMEOUT_MS = 30_000;
const FAILED = 'onecli_request_failed';
const INVALID_OUTPUT = 'invalid_onecli_output';
const API_KEY_PATTERN = /^oc_[A-Za-z0-9_-]{20,}$/u;

/** What OneCLI stores as the format of a header or parameter given none: the bare value. */
const DEFAULT_INJECTION_FORMAT = '{value}';

/** The agent's access token is never read. */
export interface OnecliAgent {
  readonly id: string;
  readonly identifier: string;
  readonly name: string;
  /** Present when OneCLI reports it; absent when omitted on newer releases. */
  readonly secretMode: string | undefined;
}

/** The two independent grants on a OneCLI agent, by target ID. */
export interface OnecliAgentGrants {
  readonly secrets: readonly string[];
  readonly connections: readonly string[];
}

export type OnecliInjection =
  | { readonly headerName: string; readonly valueFormat: string }
  | { readonly paramName: string; readonly paramFormat: string };

export interface OnecliAdmin {
  /** Every secret's metadata; values never come back. */
  listSecrets(): Promise<readonly Record<string, unknown>[]>;
  /** The value travels only in the request body; returns the new secret's ID. */
  createSecret(credential: ProviderCredential): Promise<string>;
  listAgents(): Promise<readonly OnecliAgent[]>;
  /** One whose identifier exists already (409) is no failure: the list then names it. */
  createAgent(agent: { readonly name: string; readonly identifier: string }): Promise<void>;
  /** Explicit secret grant IDs from `/v1/agents/{id}/grants` (OneCLI 1.44+); values are never read. */
  listAgentSecretGrants(agentId: string): Promise<readonly string[]>;
  /** Both collections in one observation, required when verifying a sealed identity. */
  listAgentGrants(agentId: string): Promise<OnecliAgentGrants>;
  /** Grants one secret to an agent via `PUT /v1/agents/{id}/grants/secrets/{secretId}`. */
  attachAgentSecretGrant(agentId: string, secretId: string): Promise<void>;
  /** Revokes one secret grant from an agent via `DELETE /v1/agents/{id}/grants/secrets/{secretId}`. */
  detachAgentSecretGrant(agentId: string, secretId: string): Promise<void>;
  /** Detaches the agent's grant without deleting the underlying app connection. */
  detachAgentConnectionGrant(agentId: string, connectionId: string): Promise<void>;
  /** Flush the project's authorization cache on the gateway itself and require its acknowledgement. */
  invalidateGatewayCache(): Promise<void>;
}

export interface OnecliAdminDependencies {
  readonly gatewayUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

interface OnecliEndpoint {
  readonly url: string;
  readonly apiKey: string | undefined;
  readonly fetch: typeof globalThis.fetch;
}

interface OnecliCall {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly route: string;
  readonly label: string;
  readonly body?: unknown;
  /** A failure status that still answers the call. */
  readonly accepted?: number;
}

/**
 * A transport error, a refusal, and an unreadable answer are each reported by
 * the call and its status alone, with no cause: a transport error can quote the
 * request, and a parse error the body.
 */
async function send(endpoint: OnecliEndpoint, call: OnecliCall): Promise<Response> {
  let response: Response;
  try {
    response = await endpoint.fetch(new URL(call.route, endpoint.url), {
      method: call.method,
      headers: {
        ...(endpoint.apiKey === undefined ? {} : { authorization: `Bearer ${endpoint.apiKey}` }),
        ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new GwsEaError(FAILED, `OneCLI did not answer ${call.label}`);
  }
  if (!response.ok && response.status !== call.accepted) {
    await discard(response);
    throw new GwsEaError(FAILED, `OneCLI refused ${call.label} (HTTP ${response.status})`);
  }
  return response;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function write(endpoint: OnecliEndpoint, call: OnecliCall): Promise<void> {
  await discard(await send(endpoint, call));
}

async function read(endpoint: OnecliEndpoint, call: OnecliCall): Promise<unknown> {
  const response = await send(endpoint, call);
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new GwsEaError(INVALID_OUTPUT, `OneCLI answered ${call.label} with unreadable JSON`);
  }
}

function records(value: unknown, label: string): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new GwsEaError(INVALID_OUTPUT, `OneCLI returned an invalid ${label}`);
  }
  return value;
}

function grantIds(value: unknown, kind: 'secret' | 'connection'): readonly string[] {
  const ids = records(value, `agent ${kind} grant list`).map((entry) => {
    const id = requireString(entry[`${kind}Id`], `OneCLI agent ${kind} grant ID`, INVALID_OUTPUT, 256);
    // Each ID will be used as one URL path segment. URL normalizes dot segments even when escaped.
    if (id.trim() !== id || id === '.' || id === '..') {
      throw new GwsEaError(INVALID_OUTPUT, `OneCLI returned an invalid agent ${kind} grant ID`);
    }
    return id;
  });
  if (new Set(ids).size !== ids.length) {
    throw new GwsEaError(INVALID_OUTPUT, `OneCLI returned duplicate agent ${kind} grants`);
  }
  return ids;
}

function parseAgent(agent: Record<string, unknown>): OnecliAgent {
  return {
    id: requireString(agent.id, 'OneCLI agent ID', INVALID_OUTPUT, 256),
    identifier: requireString(agent.identifier, 'OneCLI agent identifier', INVALID_OUTPUT, 256),
    name: requireString(agent.name, 'OneCLI agent name', INVALID_OUTPUT, 256),
    secretMode:
      agent.secretMode === undefined
        ? undefined
        : requireString(agent.secretMode, 'OneCLI agent secret mode', INVALID_OUTPUT, 32),
  };
}

/**
 * A format left out is defaulted as OneCLI defaults it, so a secret stored
 * without one is found again; null when it injects neither a header nor a
 * parameter.
 */
export function onecliInjection(metadata: ProviderCredentialMetadata): OnecliInjection | null {
  if (metadata.headerName !== undefined) {
    return { headerName: metadata.headerName, valueFormat: metadata.valueFormat ?? DEFAULT_INJECTION_FORMAT };
  }
  if (metadata.paramName !== undefined) {
    return { paramName: metadata.paramName, paramFormat: metadata.paramFormat ?? DEFAULT_INJECTION_FORMAT };
  }
  return null;
}

/**
 * OneCLI's local auth mode hands the key to a keyless caller on its loopback
 * port, creating it on the first read; it is only ever read, so every read
 * returns the same key.
 */
export async function fetchOnecliApiKey(url: string, dependencies: OnecliAdminDependencies = {}): Promise<string> {
  const answer = await read(
    { url, apiKey: undefined, fetch: dependencies.fetch ?? globalThis.fetch },
    { method: 'GET', route: '/v1/user/api-key', label: 'the API key request' },
  );
  const apiKey = isRecord(answer) ? answer.apiKey : undefined;
  if (typeof apiKey !== 'string' || !API_KEY_PATTERN.test(apiKey)) {
    throw new GwsEaError('incompatible_onecli', 'OneCLI returned an invalid local API key');
  }
  registerSecret(apiKey);
  return apiKey;
}

export function createOnecliAdmin(
  url: string,
  apiKey: string,
  dependencies: OnecliAdminDependencies = {},
): OnecliAdmin {
  registerSecret(apiKey);
  const endpoint: OnecliEndpoint = { url, apiKey, fetch: dependencies.fetch ?? globalThis.fetch };
  async function readAgentGrants(agentId: string): Promise<Record<string, unknown>> {
    const grants = await read(endpoint, {
      method: 'GET',
      route: `/v1/agents/${encodeURIComponent(agentId)}/grants`,
      label: `agent ${agentId}'s grants`,
    });
    if (!isRecord(grants)) throw new GwsEaError(INVALID_OUTPUT, 'OneCLI returned invalid agent grants');
    return grants;
  }
  return {
    async listSecrets() {
      return records(
        await read(endpoint, { method: 'GET', route: '/v1/secrets', label: 'the secret list' }),
        'secret list',
      );
    },
    async createSecret(credential) {
      registerSecret(credential.value);
      const injection = onecliInjection(credential);
      const created = await read(endpoint, {
        method: 'POST',
        route: '/v1/secrets',
        label: `the new ${credential.name} secret`,
        body: {
          name: credential.name,
          type: credential.type,
          value: credential.value,
          hostPattern: credential.hostPattern,
          ...(credential.pathPattern === undefined ? {} : { pathPattern: credential.pathPattern }),
          ...(injection === null ? {} : { injectionConfig: injection }),
        },
      });
      // Only the ID is read: the answer also previews the value.
      return requireString(isRecord(created) ? created.id : undefined, 'OneCLI secret ID', INVALID_OUTPUT, 256);
    },
    async listAgents() {
      const agents = await read(endpoint, { method: 'GET', route: '/v1/agents', label: 'the agent list' });
      return records(agents, 'agent list').map(parseAgent);
    },
    async createAgent(agent) {
      await write(endpoint, {
        method: 'POST',
        route: '/v1/agents',
        label: `agent ${agent.identifier}`,
        body: { name: agent.name, identifier: agent.identifier },
        accepted: 409,
      });
    },
    async listAgentSecretGrants(agentId) {
      return grantIds((await readAgentGrants(agentId)).secrets, 'secret');
    },
    async listAgentGrants(agentId) {
      const grants = await readAgentGrants(agentId);
      if (grants.agentId !== agentId || grants.mode !== 'grants') {
        throw new GwsEaError(INVALID_OUTPUT, 'OneCLI did not confirm the requested agent in grants mode');
      }
      return {
        secrets: grantIds(grants.secrets, 'secret'),
        connections: grantIds(grants.connections, 'connection'),
      };
    },
    async attachAgentSecretGrant(agentId, secretId) {
      await write(endpoint, {
        method: 'PUT',
        route: `/v1/agents/${encodeURIComponent(agentId)}/grants/secrets/${encodeURIComponent(secretId)}`,
        label: `attaching secret ${secretId} to agent ${agentId}`,
      });
    },
    async detachAgentSecretGrant(agentId, secretId) {
      await write(endpoint, {
        method: 'DELETE',
        route: `/v1/agents/${encodeURIComponent(agentId)}/grants/secrets/${encodeURIComponent(secretId)}`,
        label: `detaching secret ${secretId} from agent ${agentId}`,
      });
    },
    async invalidateGatewayCache() {
      // The app dispatches invalidation asynchronously. A successful DELETE only confirms storage.
      const url = dependencies.gatewayUrl;
      if (!url || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/u.test(url) || !URL.canParse(url)) {
        throw new GwsEaError(FAILED, 'OneCLI has no valid local gateway URL for grant verification');
      }
      const result = await read(
        { ...endpoint, url },
        { method: 'POST', route: '/v1/cache/invalidate', label: 'gateway cache invalidation' },
      );
      if (!isRecord(result) || result.invalidated !== true) {
        throw new GwsEaError(INVALID_OUTPUT, 'OneCLI did not confirm gateway cache invalidation');
      }
    },
    async detachAgentConnectionGrant(agentId, connectionId) {
      await write(endpoint, {
        method: 'DELETE',
        route: `/v1/agents/${encodeURIComponent(agentId)}/grants/connections/${encodeURIComponent(connectionId)}`,
        label: `detaching a connection from agent ${agentId}`,
      });
    },
  };
}
