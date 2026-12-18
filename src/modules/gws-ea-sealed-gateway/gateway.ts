/**
 * A host-owned sealed group can hold only its provider's model secret. An app connection can authorize
 * credentials independently of secret grants, so no connection is permitted.
 */
import { DATA_DIR } from '../../config.js';
import type { ExistingGatewayIdentity } from '../../container-runner.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { readEnvFile } from '../../env.js';
import { readProviderCredentials } from '../../gateway-providers/onecli-provider-credentials.js';
import { createOnecliAdmin, type OnecliAdmin, type OnecliAgent } from '../../gws-ea/onecli-admin.js';
import { getProviderHostContract } from '../../provider-contracts/index.js';
import { resolveProviderName } from '../../providers/provider-name.js';

/** `label` names the group in errors, as an operator reads it. */
export function sealedGatewayAdmin(label: string): OnecliAdmin {
  const stored = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const url = process.env.ONECLI_URL || stored.ONECLI_URL;
  const key = process.env.ONECLI_API_KEY || stored.ONECLI_API_KEY;
  if (!url || !key) throw new Error(`${label} gateway administration is not configured`);
  return createOnecliAdmin(url, key, { gatewayUrl: process.env.ONECLI_GATEWAY_URL });
}

export async function sealedGatewayIdentity(
  client: OnecliAdmin,
  group: string,
  label: string,
): Promise<OnecliAgent | undefined> {
  const found = (await client.listAgents()).filter((agent) => agent.identifier === group);
  if (found.length > 1) throw new Error(`${label} has colliding gateway identities`);
  return found[0];
}

const UNRECORDED_MODEL = 'its model credential is not recorded for this provider';
async function modelSecret(client: OnecliAdmin, group: string, label: string): Promise<string | undefined> {
  const config = await getContainerConfig(group);
  const provider = resolveProviderName(null, config?.provider);
  const endpoints = getProviderHostContract(provider)?.modelEndpoints;
  const hosts = new Set(
    [endpoints?.api, endpoints?.subscription]
      .filter((value): value is string => value !== undefined)
      .map((value) => new URL(value).hostname),
  );
  const candidates = (await client.listSecrets()).filter(
    (secret) =>
      typeof secret.id === 'string' && typeof secret.hostPattern === 'string' && hosts.has(secret.hostPattern),
  );
  if (candidates.length !== 1) throw new Error(`${label} needs one unambiguous model credential`);
  const id = candidates[0]?.id;
  if (typeof id !== 'string' || !id) throw new Error(`${label} model credential has no ID`);
  // A unique key on the provider's host can still be an operator's unrelated
  // credential. Only setup or upgrade can bind a model ID to this install.
  return readProviderCredentials(DATA_DIR).providers[provider]?.includes(id) ? id : undefined;
}

/** Retiring agents keep no model secret. Callers verify the identity and both collections after writes. */
export async function setSealedGatewayGrants(
  client: OnecliAdmin,
  agentId: string,
  target: { kind: 'model-only'; secretId: string } | { kind: 'none' },
): Promise<void> {
  const { secrets, connections } = await client.listAgentGrants(agentId);
  for (const id of connections) await client.detachAgentConnectionGrant(agentId, id);
  for (const id of secrets) {
    if (target.kind === 'none' || id !== target.secretId) await client.detachAgentSecretGrant(agentId, id);
  }
  // On retry the previous pass may have removed everything in storage but
  // failed to clear the gateway. Confirm that removal before adding a model.
  await client.invalidateGatewayCache();
  if (target.kind === 'model-only' && !secrets.includes(target.secretId)) {
    await client.attachAgentSecretGrant(agentId, target.secretId);
  }
}

/** Create this group's identity if absent, enforce model-only access and verify the result. */
export async function reconcileSealedGateway(group: string, label: string): Promise<void> {
  const client = sealedGatewayAdmin(label);
  // A failed invalidation can also leave exactly the desired model in storage.
  if ((await sealedGatewayDrift(group, label, client)).length === 0) return client.invalidateGatewayCache();
  const secret = await modelSecret(client, group, label);
  if (!secret) throw new Error(`${label} cannot start because ${UNRECORDED_MODEL}`);
  let current = await sealedGatewayIdentity(client, group, label);
  if (!current) {
    const stored = await getAgentGroup(group);
    if (!stored) throw new Error(`${label} no longer exists`);
    await client.createAgent({ identifier: group, name: stored.name });
    current = await sealedGatewayIdentity(client, group, label);
  }
  if (!current) throw new Error(`${label} gateway identity was not created`);
  if (current.secretMode === 'all') {
    throw new Error(`${label} gateway identity is in legacy all-secrets mode; upgrade or reconvert OneCLI`);
  }
  await setSealedGatewayGrants(client, current.id, { kind: 'model-only', secretId: secret });
  const problems = await sealedGatewayDrift(group, label, client);
  if (problems.length > 0) throw new Error(`${label} gateway reconciliation failed: ${problems.join('; ')}`);
}

/** Admission reads the gateway; a cached successful reconcile is not authority to start. */
export async function sealedGatewayDrift(
  group: string,
  label: string,
  client: OnecliAdmin = sealedGatewayAdmin(label),
): Promise<string[]> {
  const model = modelSecret(client, group, label);
  // The identity's own drift returns before the model credential is awaited; its failure must not go unhandled.
  void model.catch(() => undefined);
  const current = await sealedGatewayIdentity(client, group, label);
  if (!current) return ['its gateway identity is missing'];
  if (current.secretMode === 'all') return ['its gateway secret mode is all'];
  const [secret, { secrets, connections }] = await Promise.all([model, client.listAgentGrants(current.id)]);
  const problems: string[] = [];
  if (!secret) problems.push(UNRECORDED_MODEL);
  else if (secrets.length !== 1 || secrets[0] !== secret) problems.push('its gateway secret grants are not model-only');
  if (connections.length !== 0) problems.push('its gateway identity has app connection grants');
  return problems;
}

/** Keep the host's exact grants through gateway setup and verify them again before launch. */
export function sealedGatewayAdmission(group: string, label: string): ExistingGatewayIdentity {
  return {
    async verifyGatewayIdentity() {
      const client = sealedGatewayAdmin(label);
      const problems = await sealedGatewayDrift(group, label, client);
      if (problems.length) throw new Error(`${label} may not start: ${problems.join('; ')}`);
      // Even an already-clean grant list can follow a lost DELETE acknowledgement.
      await client.invalidateGatewayCache();
    },
  };
}
