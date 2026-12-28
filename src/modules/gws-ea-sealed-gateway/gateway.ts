/**
 * The gateway identity of a host-owned sealed group: selective secret mode, holding its provider's model
 * credential plus any extra secret IDs explicitly granted by the host operator. Every other secret in the
 * gateway, the principal's app credentials included, stays with main, whose identity keeps all secrets.
 */
import { getContainerConfig } from '../../db/container-configs.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { readEnvFile } from '../../env.js';
import { createOnecliAdmin, type OnecliAdmin, type OnecliAgent } from '../../gws-ea/onecli-admin.js';
import { getProviderHostContract } from '../../provider-contracts/index.js';
import { resolveProviderName } from '../../providers/provider-name.js';

export interface SealedGatewayOptions {
  /** Extra OneCLI secret IDs explicitly granted by the host operator (e.g. for an active job agent). */
  readonly extraSecretIds?: readonly string[];
}

/** `label` names the group in errors, as an operator reads it. */
export function sealedGatewayAdmin(label: string): OnecliAdmin {
  const stored = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const url = process.env.ONECLI_URL || stored.ONECLI_URL;
  const key = process.env.ONECLI_API_KEY || stored.ONECLI_API_KEY;
  if (!url || !key) throw new Error(`${label} gateway administration is not configured`);
  return createOnecliAdmin(url, key);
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

function normalizeExtraSecrets(extraSecretIds: readonly string[] | undefined): string[] {
  if (!extraSecretIds || extraSecretIds.length === 0) return [];
  const seen = new Set<string>();
  for (const id of extraSecretIds) {
    if (typeof id !== 'string' || id.trim() === '' || id !== id.trim()) {
      throw new Error('Granted gateway secret IDs must be non-empty trimmed strings');
    }
    seen.add(id);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

interface ExpectedSecrets {
  readonly modelSecretId: string;
  readonly desiredSecretIds: readonly string[];
  readonly presentDesiredSecretIds: readonly string[];
  readonly missingExtraSecretIds: readonly string[];
}

async function resolveExpectedSecrets(
  client: OnecliAdmin,
  group: string,
  label: string,
  options?: SealedGatewayOptions,
): Promise<ExpectedSecrets> {
  const config = await getContainerConfig(group);
  const provider = resolveProviderName(null, config?.provider);
  const endpoints = getProviderHostContract(provider)?.modelEndpoints;
  const hosts = new Set(
    [endpoints?.api, endpoints?.subscription]
      .filter((value): value is string => value !== undefined)
      .map((value) => new URL(value).hostname),
  );
  const allSecrets = await client.listSecrets();
  const candidates = allSecrets.filter(
    (secret) =>
      typeof secret.id === 'string' && typeof secret.hostPattern === 'string' && hosts.has(secret.hostPattern),
  );
  if (candidates.length !== 1) throw new Error(`${label} needs one unambiguous model credential`);
  const modelSecretId = candidates[0]?.id;
  if (typeof modelSecretId !== 'string' || !modelSecretId) throw new Error(`${label} model credential has no ID`);

  const extra = normalizeExtraSecrets(options?.extraSecretIds);
  const knownIds = new Set(allSecrets.flatMap((secret) => (typeof secret.id === 'string' ? [secret.id] : [])));
  const missingExtraSecretIds = extra.filter((id) => !knownIds.has(id));
  const presentExtraSecretIds = extra.filter((id) => knownIds.has(id));
  const desiredSecretIds = [...new Set([modelSecretId, ...extra])].sort((a, b) => a.localeCompare(b));
  const presentDesiredSecretIds = [...new Set([modelSecretId, ...presentExtraSecretIds])].sort((a, b) =>
    a.localeCompare(b),
  );
  return { modelSecretId, desiredSecretIds, presentDesiredSecretIds, missingExtraSecretIds };
}

function sameSecretSet(assigned: readonly string[], desired: readonly string[]): boolean {
  return (
    assigned.length === desired.length &&
    new Set(assigned).size === desired.length &&
    assigned.every((id) => desired.includes(id))
  );
}

/**
 * Admission refuses a group without an identity, so the gateway never creates one in its default all-secrets mode;
 * this creates it, repairs it, and reads back both restrictions. Only this group's identity is written.
 */
export async function reconcileSealedGateway(
  group: string,
  label: string,
  options?: SealedGatewayOptions,
): Promise<void> {
  if ((await sealedGatewayDrift(group, label, options)).length === 0) return;
  const client = sealedGatewayAdmin(label);
  const { presentDesiredSecretIds, missingExtraSecretIds } = await resolveExpectedSecrets(
    client,
    group,
    label,
    options,
  );
  let current = await sealedGatewayIdentity(client, group, label);
  if (!current) {
    const stored = await getAgentGroup(group);
    if (!stored) throw new Error(`${label} no longer exists`);
    await client.createAgent({ identifier: group, name: stored.name });
    current = await sealedGatewayIdentity(client, group, label);
  }
  if (!current) throw new Error(`${label} gateway identity was not created`);
  if (current.secretMode !== 'selective') await client.setSecretMode(current.id, 'selective');
  const assigned = await client.listAgentSecretIds(current.id);
  if (!sameSecretSet(assigned, presentDesiredSecretIds)) {
    await client.setAgentSecretIds(current.id, [...presentDesiredSecretIds]);
  }
  if (missingExtraSecretIds.length > 0) {
    const noun = missingExtraSecretIds.length === 1 ? 'secret' : 'secrets';
    throw new Error(`${label} has ${missingExtraSecretIds.length} granted gateway ${noun} missing from OneCLI`);
  }
  const problems = await sealedGatewayDrift(group, label, options);
  if (problems.length > 0) throw new Error(`${label} gateway reconciliation failed: ${problems.join('; ')}`);
}

/** Admission reads the gateway; a cached successful reconcile is not authority to start. */
export async function sealedGatewayDrift(
  group: string,
  label: string,
  options?: SealedGatewayOptions,
): Promise<string[]> {
  const client = sealedGatewayAdmin(label);
  const expected = resolveExpectedSecrets(client, group, label, options);
  // The identity's own drift returns before the model credential is awaited; its failure must not go unhandled.
  void expected.catch(() => undefined);
  const current = await sealedGatewayIdentity(client, group, label);
  if (!current) return ['its gateway identity is missing'];
  if (current.secretMode !== 'selective') return ['its gateway secret mode is not selective'];
  const [{ desiredSecretIds, missingExtraSecretIds }, assigned] = await Promise.all([
    expected,
    client.listAgentSecretIds(current.id),
  ]);
  const hasExtraGrants = normalizeExtraSecrets(options?.extraSecretIds).length > 0;
  const problems: string[] = [];
  if (missingExtraSecretIds.length > 0) {
    const count = missingExtraSecretIds.length;
    problems.push(count === 1 ? '1 granted gateway secret is missing' : `${count} granted gateway secrets are missing`);
  }
  if (!sameSecretSet(assigned, desiredSecretIds)) {
    problems.push(
      hasExtraGrants
        ? 'its gateway secret assignments differ from its authorized grants'
        : 'its gateway secret assignments are not model-only',
    );
  }
  return problems;
}
