import { getConfiguredGroupCapabilities, withGroupCapabilityLock } from '../../capabilities.js';
import { protectedGroupReason } from '../../cli/guard.js';
import { getAllAgentGroups } from '../../db/agent-groups.js';
import { readEnvFile } from '../../env.js';
import { findOneCliCredential } from '../../gateway-providers/onecli-credentials.js';
import { createOnecliAdmin, type OnecliAdmin, type OnecliAgent } from '../../gws-ea/onecli-admin.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import {
  AGENT_GOOGLE_CREDENTIALS,
  AGENT_GOOGLE_SERVICES,
  CALENDAR_ONLY_CREDENTIAL,
  EXPOSED_GOOGLE_SERVICES,
  ONECLI_GOOGLE_CREDENTIALS,
  type AgentGoogleCredential,
  type AgentGoogleServiceId,
  type GoogleCapability,
} from './grant.js';
import { googleCredentialTarget } from './refresher.js';

/**
 * Keys whose Google access only the profile's `main` is given, since a new
 * group stores `all` and so holds every default-on key. Shared by both the
 * container `gog` env vars and OneCLI gateway grant reconciliation.
 */
const MAIN_ONLY_KEYS: ReadonlySet<GoogleCapability> = new Set(['google-workspace']);

/** Every token must be safe to use directly, even outside gog's command list. */
export function entitledGoogleCredentials(
  capabilities: ReadonlySet<string>,
  isMain: boolean,
): readonly AgentGoogleCredential[] {
  const eligible = (service: AgentGoogleServiceId): boolean => {
    const capability = AGENT_GOOGLE_SERVICES[service].capability;
    return (
      EXPOSED_GOOGLE_SERVICES.includes(service) &&
      capabilities.has(capability) &&
      (isMain || !MAIN_ONLY_KEYS.has(capability))
    );
  };
  const credentials = AGENT_GOOGLE_CREDENTIALS.filter(({ services }) => services.every(eligible));
  if (eligible('calendar') && !eligible('drive')) credentials.push(CALENDAR_ONLY_CREDENTIAL);
  return credentials;
}

export function entitledGoogleSecretNames(capabilities: ReadonlySet<string>, isMain: boolean): ReadonlySet<string> {
  return new Set(entitledGoogleCredentials(capabilities, isMain).map(({ secretName }) => secretName));
}

/** A namesake the publisher would refuse must never confer access or be treated as ours to revoke. */
export function findGoogleSecretId(secrets: readonly unknown[], credential: AgentGoogleCredential): string | null {
  const target = googleCredentialTarget(credential);
  return findOneCliCredential(secrets, {
    name: target.name,
    type: 'generic',
    hostPattern: target.host,
    pathPattern: target.path,
    injectionConfig: target.injection,
  });
}

/** Main's seven credentials by default. Reconciliation also manages the Calendar-only token. */
export function publishedGoogleSecretIds(
  secrets: readonly unknown[],
  credentials: readonly AgentGoogleCredential[] = AGENT_GOOGLE_CREDENTIALS,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const credential of credentials) {
    const id = findGoogleSecretId(secrets, credential);
    if (id !== null) result.set(credential.secretName, id);
  }
  return result;
}

/** Managed OneCLI instances must be able to check and revoke published grants. */
export function hostOnecliAdmin(): OnecliAdmin {
  const stored =
    process.env.ONECLI_URL && process.env.ONECLI_API_KEY ? undefined : readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const url = process.env.ONECLI_URL || stored?.ONECLI_URL;
  const key = process.env.ONECLI_API_KEY || stored?.ONECLI_API_KEY;
  if (!url || !key) throw new Error('OneCLI credentials are required to reconcile Google access');
  return createOnecliAdmin(url, key, { gatewayUrl: process.env.ONECLI_GATEWAY_URL });
}

interface GrantPolicy {
  readonly getCapabilities?: (agentGroupId: string) => Promise<ReadonlySet<string> | undefined>;
  readonly mainGroupId?: () => string | null | Promise<string | null>;
}

export interface ReconcileGroupGoogleGrantsOptions extends GrantPolicy {
  readonly admin: OnecliAdmin;
  /** Required when `createMissingAgent` is true and the group has no OneCLI agent yet. */
  readonly groupName?: string;
  /** Create the OneCLI agent if absent and the group holds at least one Google capability. */
  readonly createMissingAgent?: boolean;
  /** A batch shares this vault snapshot, but each group's configuration must still be live. */
  readonly batch?: {
    readonly published: ReadonlyMap<string, string>;
    readonly agentsByGroup: ReadonlyMap<string, readonly OnecliAgent[]>;
  };
}

function requireRestrictedAccess(agent: OnecliAgent): void {
  if (agent.secretMode === 'all') throw new Error(`OneCLI agent for group ${agent.identifier} has unrestricted access`);
}

/**
 * Called under the group's capability lock. Confirm revocations before the
 * selection can change. New access is safe only after the new selection commits.
 * Only this module's exact published Google credentials belong to either step.
 */
export async function prepareGroupGoogleGrants(
  agentGroupId: string,
  options: ReconcileGroupGoogleGrantsOptions,
): Promise<(() => Promise<void>) | undefined> {
  const { admin, batch } = options;
  const capabilities = await (options.getCapabilities ?? getConfiguredGroupCapabilities)(agentGroupId);
  if (!capabilities) {
    if (batch) return; // A group can be deleted between enumeration and acquiring its lock.
    throw new Error(`No container config for group: ${agentGroupId}`);
  }
  const published = batch?.published ?? publishedGoogleSecretIds(await admin.listSecrets(), ONECLI_GOOGLE_CREDENTIALS);
  const matches = batch
    ? (batch.agentsByGroup.get(agentGroupId) ?? [])
    : (await admin.listAgents()).filter((agent) => agent.identifier === agentGroupId);
  if (matches.length > 1) {
    throw new Error(`Multiple OneCLI agents claim group ${agentGroupId}`);
  }
  let agent = matches[0];
  if (agent) requireRestrictedAccess(agent);
  if (published.size === 0 || (!agent && !options.createMissingAgent)) return;
  // The control plane verifies main's grants *before* publishing its ID.
  // Never classify that group as a peer from a batch-wide or startup snapshot.
  const mainId = await (options.mainGroupId ?? readMainAgentGroupId)();
  if (mainId === null) throw new Error('Waiting for the profile to publish main before syncing Google access');
  const names = entitledGoogleSecretNames(capabilities, agentGroupId === mainId);
  const wanted = new Set([...published].filter(([name]) => names.has(name)).map(([, id]) => id));
  if (!agent) {
    if (wanted.size === 0 || !options.groupName) return;
    await admin.createAgent({ identifier: agentGroupId, name: options.groupName });
    const refreshed = (await admin.listAgents()).filter((entry) => entry.identifier === agentGroupId);
    if (refreshed.length !== 1) throw new Error(`OneCLI agent for group ${agentGroupId} could not be resolved`);
    agent = refreshed[0]!;
    requireRestrictedAccess(agent);
  }

  const readGrants = async () => new Set(await admin.listAgentSecretGrants(agent.id));
  let granted = await readGrants();
  const revoked = [...published.values()].filter((id) => !wanted.has(id) && granted.has(id));
  if (revoked.length) {
    for (const id of revoked) await admin.detachAgentSecretGrant(agent.id, id);
    granted = await readGrants();
    if (revoked.some((id) => granted.has(id)))
      throw new Error(`OneCLI did not revoke Google access for ${agentGroupId}`);
  }
  // Edits and admission must also confirm a prior DELETE whose acknowledgement
  // was lost. The batch also confirms any outstanding writes once at the end.
  if (revoked.length || !batch) await admin.invalidateGatewayCache();
  const missing = [...wanted].filter((id) => !granted.has(id));
  if (!missing.length) return;
  return async () => {
    for (const id of missing) await admin.attachAgentSecretGrant(agent.id, id);
    const verified = await readGrants();
    if (missing.some((id) => !verified.has(id)))
      throw new Error(`OneCLI did not grant Google access to ${agentGroupId}`);
    if (!batch) await admin.invalidateGatewayCache();
  };
}

export async function reconcileGroupGoogleGrants(
  agentGroupId: string,
  options: ReconcileGroupGoogleGrantsOptions,
): Promise<void> {
  await withGroupCapabilityLock(agentGroupId, async () => {
    const apply = await prepareGroupGoogleGrants(agentGroupId, options);
    await apply?.();
  });
}

export interface ReconcileAllGoogleGrantsDependencies extends GrantPolicy {
  readonly listGroups?: () => Promise<readonly { readonly id: string; readonly name: string }[]>;
  readonly isProtected?: (agentGroupId: string) => Promise<boolean>;
}

/**
 * Reconcile Google secret grants across every non-protected agent group that
 * already has a OneCLI identity. Sealed groups are skipped so their admission
 * drift checks stay authoritative.
 */
export async function reconcileAllGoogleGrants(
  admin: OnecliAdmin,
  dependencies: ReconcileAllGoogleGrantsDependencies = {},
): Promise<void> {
  const published = publishedGoogleSecretIds(await admin.listSecrets(), ONECLI_GOOGLE_CREDENTIALS);
  const [groups, agents] = await Promise.all([(dependencies.listGroups ?? getAllAgentGroups)(), admin.listAgents()]);
  const isProtected =
    dependencies.isProtected ?? (async (groupId: string) => (await protectedGroupReason(groupId)) !== undefined);

  const agentsByGroup = new Map<string, OnecliAgent[]>();
  for (const agent of agents) {
    const matches = agentsByGroup.get(agent.identifier);
    if (matches) matches.push(agent);
    else agentsByGroup.set(agent.identifier, [agent]);
  }
  let firstFailure: { error: unknown } | undefined;
  for (const group of groups) {
    try {
      if (!agentsByGroup.has(group.id) || (await isProtected(group.id))) continue;
      await reconcileGroupGoogleGrants(group.id, {
        admin,
        getCapabilities: dependencies.getCapabilities,
        mainGroupId: dependencies.mainGroupId,
        batch: { published, agentsByGroup },
      });
      // eslint-disable-next-line no-catch-all/no-catch-all -- Finish other groups before reporting the failure for retry.
    } catch (error) {
      firstFailure ??= { error };
    }
  }
  // A retry may find the right grants in storage after losing the gateway's
  // acknowledgement. Invalidate once even if this pass needed no new writes.
  if (published.size && agents.length) {
    try {
      await admin.invalidateGatewayCache();
    } catch (error) {
      if (!firstFailure) throw error;
    }
  }
  if (firstFailure) throw firstFailure.error;
}
