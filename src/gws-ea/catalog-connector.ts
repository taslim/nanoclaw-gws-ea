/**
 * Operator setup for the catalog apps that need this host: Link's pinned CLI, installed per version from the
 * committed lockfile, and the operator's registered Shop client. One owner-only policy records both; every
 * assistant reads it on use, so the operator never touches an assistant to enable or retire an entry.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isErrno } from '../community-portal/errors.js';
import { writePrivate } from '../community-portal/private-file.js';
import { processLock } from '../community-portal/process-lock.js';
import { hostOf } from '../modules/gws-ea-connections/admit.js';
import {
  CATALOG_POLICY_SCHEMA_VERSION,
  catalogEntry,
  isClientCredential,
  readCatalogPolicy,
  type CatalogPolicy,
  type CatalogPolicyState,
} from '../modules/gws-ea-connections/catalog.js';
import {
  catalogRetireArgs,
  parseCatalogRetireReply,
  type RetirableCatalogEntry,
} from '../modules/gws-ea-connections/catalog-retire.js';
import { CATALOG_POLICY_FILE_NAME } from '../modules/gws-ea-connections/config.js';
import {
  recordHostCliReceipt,
  verifyHostCliReceipt,
  type HostCliTransport,
} from '../modules/gws-ea-connections/host-cli-receipt.js';
import { appRedirectUri } from '../modules/gws-ea-connections/oauth.js';
import type { ConnectorInspection, ConnectorObservation, ConnectorReadiness } from './connector-inspection.js';
import { CONNECTOR_ACTIONS, connectorDefinition } from './connectors.js';
import type { InstanceOperation } from './journal.js';
import { withManagedInstances } from './local-voice.js';
import { runInstanceNclJson } from './ncl.js';
import { assertOwnedDirectory, preparePrivateDirectory, type ControlPlanePaths } from './paths.js';
import { buildToolEnvironment, runSanitizedCommand } from './process.js';
import { registerSecret, safeErrorCode, safeErrorMessage } from './redact.js';
import { getInstanceReservation, readRegistry, withMachineLock } from './registry.js';
import { exists } from './release-layout.js';
import type { NextAction } from './result.js';
import { readOperatorFile, writePrivateTextFile } from './secrets.js';
import { bindInstanceHostPolicies, type InstanceRuntimeConfig, type UpsertEnvVars } from './service.js';
import { createServiceControl, runtimeServiceTarget, type NanoclawServiceHelpers } from './service-control.js';
import { GwsEaError } from './types.js';

export type CatalogConnectorName = RetirableCatalogEntry;

const LINK_PACKAGE_FILES = ['package.json', 'pnpm-lock.yaml'] as const;
const LINK_PACKAGE_DIRECTORY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'connector-packages', 'link');
const LINK_INSTALL_TIMEOUT_MS = 10 * 60_000;
const RELEASE_DIR_NAME = /^[0-9a-f]{8}$/u;
const EXACT_LINK_VERSION = /^\d+\.\d+\.\d+$/u;

export interface CatalogConnectorDependencies {
  readonly environment?: NodeJS.ProcessEnv;
  readonly upsertEnvVars?: UpsertEnvVars;
  readonly serviceHelpers?: NanoclawServiceHelpers;
  readonly progress?: (line: string) => void;
  readonly recordEffect?: (changed: true | null) => void;
}

export interface LinkInstallData {
  readonly name: 'link';
  readonly scope: 'host';
  readonly enabled: true;
  readonly version: string;
  readonly installation_dir: string;
}

export interface CatalogRetirement {
  readonly instance_id: string;
  readonly outcome: 'retired' | 'stopped' | 'unconfirmed';
  readonly retired: number | null;
  readonly remaining: number | null;
  readonly message: string;
}

interface CatalogUninstallFacts {
  readonly scope: 'host';
  readonly outcome: 'removed' | 'pending';
  readonly reason: string | null;
  readonly assistants: readonly CatalogRetirement[];
}
export interface LinkUninstallData extends CatalogUninstallFacts {
  readonly name: 'link';
  readonly enabled: false;
}
export interface ShopUninstallData extends CatalogUninstallFacts {
  readonly name: 'shop';
  readonly registered: false;
}
export interface GithubUninstallData extends CatalogUninstallFacts {
  readonly name: 'github';
  readonly registered: false;
}

export interface ShopRedirect {
  readonly instance_id: string;
  /** Null until web serves the assistant: the address is on its web hostname. */
  readonly redirect_uri: string | null;
}

export interface ShopInstallData {
  readonly name: 'shop';
  readonly scope: 'host';
  readonly registered: true;
  readonly client_id: string;
  readonly client_secret: boolean;
  readonly assistants: readonly (ShopRedirect & { readonly message: string })[];
  readonly operator_actions: readonly string[];
}

export interface GithubInstallData {
  readonly name: 'github';
  readonly scope: 'host';
  readonly registered: true;
  readonly client_id: string;
  readonly client_secret: true;
  readonly assistants: readonly (ShopRedirect & { readonly message: string })[];
  readonly operator_actions: readonly string[];
}

export interface ShopInstallRequest {
  readonly clientId?: string;
  readonly clientSecretFile?: string;
}

export interface GithubInstallRequest {
  readonly clientId?: string;
  readonly clientSecretFile?: string;
}

export interface LinkConnectorDetails {
  readonly name: 'link';
  readonly policy_file: string;
  readonly pinned_version: string;
  readonly enabled: boolean | null;
  readonly versions: readonly {
    readonly version: string;
    readonly installation_dir: string;
    readonly pinned: boolean;
    readonly receipt: 'verified' | 'invalid' | 'not_checked';
    readonly reason: string | null;
  }[];
}

export interface ShopConnectorDetails {
  readonly name: 'shop';
  readonly policy_file: string;
  readonly client_id: string | null;
  readonly client_secret: boolean;
  readonly assistants: readonly ShopRedirect[];
}

export interface GithubConnectorDetails {
  readonly name: 'github';
  readonly policy_file: string;
  readonly client_id: string | null;
  readonly client_secret: boolean;
  readonly assistants: readonly ShopRedirect[];
}

export function catalogPolicyFile(paths: Pick<ControlPlanePaths, 'configRoot'>): string {
  return path.join(paths.configRoot, CATALOG_POLICY_FILE_NAME);
}

function connectorRoot(paths: Pick<ControlPlanePaths, 'configRoot'>, name: CatalogConnectorName): string {
  return path.join(paths.configRoot, 'connectors', name);
}

export function linkInstallationDirectory(paths: Pick<ControlPlanePaths, 'configRoot'>, version: string): string {
  return path.join(connectorRoot(paths, 'link'), version);
}

const CLIENT_SECRET_PREFIX = 'client-secret';

/**
 * Each stored secret gets a name of its own, so the policy publishes a client ID with the secret file it pairs with
 * and a reader never sees one client's ID beside another's secret.
 */
function newClientSecretFile(paths: Pick<ControlPlanePaths, 'configRoot'>, entry: 'shop' | 'github'): string {
  return path.join(connectorRoot(paths, entry), `${CLIENT_SECRET_PREFIX}-${randomBytes(16).toString('hex')}`);
}

/** Assistants on this release spawn exactly this version. */
export function pinnedLinkTransport(): HostCliTransport {
  const transport = catalogEntry('link')?.transport;
  if (transport?.kind !== 'host_cli') throw new Error('The catalog has no host-run Link entry');
  return transport;
}

function remoteCatalogHost(entry: 'shop' | 'github'): string {
  const transport = catalogEntry(entry)?.transport;
  const host = transport?.kind === 'remote' ? hostOf(transport.url) : undefined;
  if (!host) throw new Error(`The catalog has no remote ${entry} entry`);
  return host;
}

function entryName(entry: CatalogConnectorName): string {
  const name = catalogEntry(entry)?.name;
  if (!name) throw new Error(`The catalog has no ${entry} entry`);
  return name;
}

async function readPolicy(paths: ControlPlanePaths): Promise<CatalogPolicy> {
  const file = catalogPolicyFile(paths);
  const state = await readCatalogPolicy(file);
  if (state.status === 'read') return state.policy;
  if (state.status === 'absent')
    return { schemaVersion: CATALOG_POLICY_SCHEMA_VERSION, link: null, shop: null, github: null };
  throw new GwsEaError(
    'catalog_policy_invalid',
    `The catalog policy cannot be read. Inspect ${file}: it must be a valid owner-only (0600) file. Restore or remove it before retrying the connector command.`,
  );
}

async function writePolicy(paths: ControlPlanePaths, policy: CatalogPolicy): Promise<void> {
  await writePrivate(catalogPolicyFile(paths), policy);
}

async function writePolicyIfChanged(
  paths: ControlPlanePaths,
  before: CatalogPolicy,
  after: CatalogPolicy,
  dependencies: CatalogConnectorDependencies,
): Promise<void> {
  if (JSON.stringify(after) === JSON.stringify(before)) return;
  dependencies.recordEffect?.(null);
  await writePolicy(paths, after);
  dependencies.recordEffect?.(true);
}

async function underCatalogLock<T>(paths: ControlPlanePaths, work: () => Promise<T>): Promise<T> {
  await preparePrivateDirectory(paths.configRoot);
  const release = await processLock(path.join(paths.configRoot, 'catalog.lock'));
  if (!release)
    throw new GwsEaError('catalog_busy', 'Another catalog connector operation is running; retry this command.');
  try {
    return await work();
  } finally {
    release();
  }
}

async function removeOwned(target: string): Promise<void> {
  try {
    await assertOwnedDirectory(target);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
  await rm(target, { recursive: true });
}

/**
 * Installs the pinned Link CLI from its committed lockfile into an empty directory. pnpm keeps its settings, store and
 * caches under HOME: a throwaway `home` keeps the operator's configuration out, and the copied install needs nothing
 * from it afterwards.
 */
export async function installPinnedLinkPackage(input: {
  readonly directory: string;
  readonly home: string;
  readonly environment?: NodeJS.ProcessEnv;
}): Promise<void> {
  for (const file of LINK_PACKAGE_FILES)
    await copyFile(path.join(LINK_PACKAGE_DIRECTORY, file), path.join(input.directory, file));
  await runSanitizedCommand({
    command: 'pnpm',
    args: [
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--prod',
      // Copied files keep the receipt's bytes independent of pnpm's store.
      '--package-import-method=copy',
      // The lockfile alone decides what is installed; the package's packageManager field must not fetch a pnpm.
      '--config.manage-package-manager-versions=false',
    ],
    cwd: input.directory,
    env: buildToolEnvironment(input.environment ?? process.env, { HOME: input.home }),
    timeoutMs: LINK_INSTALL_TIMEOUT_MS,
    stream: true,
  });
}

/**
 * Reuses a version whose receipt still verifies; otherwise installs it afresh from the committed lockfile in a
 * staging directory, so a partial install never sits under the version's name.
 */
async function ensureLinkVersion(
  paths: ControlPlanePaths,
  transport: HostCliTransport,
  dependencies: CatalogConnectorDependencies,
): Promise<string> {
  const root = connectorRoot(paths, 'link');
  const destination = linkInstallationDirectory(paths, transport.version);
  try {
    await verifyHostCliReceipt(destination, transport);
    return destination;
    // eslint-disable-next-line no-catch-all/no-catch-all -- An unverifiable installation is replaced; spawns already refuse it.
  } catch (_error) {
    /* empty */
  }
  await preparePrivateDirectory(path.dirname(root));
  await preparePrivateDirectory(root);
  dependencies.recordEffect?.(null);
  const work = await mkdtemp(path.join(root, '.install-'));
  const home = await mkdtemp(path.join(root, '.home-'));
  try {
    dependencies.progress?.(`Installing Link ${transport.version} from its pinned lockfile…`);
    await installPinnedLinkPackage({ directory: work, home, environment: dependencies.environment });
    await removeOwned(destination);
    await rename(work, destination);
  } finally {
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
  try {
    await recordHostCliReceipt(destination, transport);
  } catch (cause) {
    await rm(destination, { recursive: true, force: true });
    throw new GwsEaError(
      'link_install_unverified',
      `The installed Link ${transport.version} could not be verified: ${cause instanceof Error ? cause.message : 'verification failed'}. Rerun gws-ea connectors install link.`,
      { cause },
    );
  }
  dependencies.recordEffect?.(true);
  return destination;
}

function withLinkVersion(policy: CatalogPolicy, version: string, installationDir: string): CatalogPolicy {
  return {
    ...policy,
    link: { enabled: true, versions: { ...policy.link?.versions, [version]: { installationDir } } },
  };
}

async function referencedLinkVersions(
  paths: ControlPlanePaths,
  pinnedVersion: string,
): Promise<ReadonlySet<string> | undefined> {
  const referenced = new Set<string>([pinnedVersion]);
  let instanceIds: string[];
  try {
    instanceIds = Object.keys((await readRegistry(paths)).instances);
    // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable registry must skip GC conservatively
  } catch {
    return undefined;
  }
  for (const id of instanceIds) {
    const instanceRoot = paths.instanceRoot(id);
    let entries: string[];
    try {
      entries = await readdir(instanceRoot);
      // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable instance directory skips GC conservatively
    } catch (error) {
      if (isErrno(error, 'ENOENT')) continue;
      return undefined;
    }
    for (const entry of entries) {
      if (!RELEASE_DIR_NAME.test(entry)) continue;
      const manifestPath = path.join(
        instanceRoot,
        entry,
        'src',
        'gws-ea',
        'connector-packages',
        'link',
        'package.json',
      );
      try {
        const raw = await readFile(manifestPath, 'utf8');
        const parsed = JSON.parse(raw) as { dependencies?: Record<string, unknown> };
        const dep = parsed.dependencies?.['@stripe/link-cli'];
        if (typeof dep === 'string' && EXACT_LINK_VERSION.test(dep)) {
          referenced.add(dep);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable or invalid release manifest skips GC conservatively
      } catch (error) {
        if (isErrno(error, 'ENOENT')) continue;
        return undefined;
      }
    }
  }
  return referenced;
}

/**
 * Removes old Link CLI installations and policy entries that no managed assistant's live or kept release checkouts
 * reference any longer. Writes the updated policy before removing directories so no live reader sees a dangling path.
 */
async function pruneUnreferencedLinkVersions(
  paths: ControlPlanePaths,
  policy: CatalogPolicy,
  pinnedVersion: string,
  dependencies: CatalogConnectorDependencies,
): Promise<CatalogPolicy> {
  if (policy.link?.enabled !== true) return policy;
  return withMachineLock(paths, async () => {
    const referenced = await referencedLinkVersions(paths, pinnedVersion);
    if (!referenced) return policy;

    const keptVersions: Record<string, { readonly installationDir: string }> = {};
    const dirsToRemove = new Set<string>();
    for (const [version, info] of Object.entries(policy.link?.versions ?? {})) {
      if (referenced.has(version)) {
        keptVersions[version] = info;
      } else {
        dirsToRemove.add(info.installationDir);
      }
    }

    const root = connectorRoot(paths, 'link');
    try {
      for (const entry of await readdir(root)) {
        if (EXACT_LINK_VERSION.test(entry) && !referenced.has(entry)) {
          dirsToRemove.add(path.join(root, entry));
        }
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable connector root skips GC conservatively
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) return policy;
    }

    const nextPolicy: CatalogPolicy = {
      ...policy,
      link: { enabled: true, versions: keptVersions },
    };
    await writePolicyIfChanged(paths, policy, nextPolicy, dependencies);
    for (const dir of dirsToRemove) {
      await removeOwned(dir);
    }
    return nextPolicy;
  });
}

/** Every assistant reads the policy through its `.env` locator; one that is busy gets it from its next operation. */
async function bindAssistants(paths: ControlPlanePaths, dependencies: CatalogConnectorDependencies): Promise<void> {
  await withManagedInstances(
    paths,
    async (runtimes, missing) => {
      const upsert = dependencies.upsertEnvVars;
      if (runtimes.length && !upsert)
        throw new GwsEaError(
          'catalog_binding_unavailable',
          'The gws-ea launcher must supply its native environment writer to install catalog connectors.',
        );
      if (upsert)
        for (const runtime of runtimes)
          if (await bindInstanceHostPolicies(runtime, paths.configRoot, upsert)) dependencies.recordEffect?.(true);
      for (const id of missing)
        dependencies.progress?.(`Assistant ${id}: runtime is not recorded yet; creation binds the catalog policy.`);
    },
    (id) =>
      dependencies.progress?.(
        `Assistant ${id}: another operation is running; its next create, update or rollback binds the catalog policy.`,
      ),
  );
}

export async function installLink(
  paths: ControlPlanePaths,
  dependencies: CatalogConnectorDependencies = {},
): Promise<LinkInstallData> {
  const transport = pinnedLinkTransport();
  return underCatalogLock(paths, async () => {
    const policy = await readPolicy(paths);
    const installationDir = await ensureLinkVersion(paths, transport, dependencies);
    const updated = withLinkVersion(policy, transport.version, installationDir);
    await writePolicyIfChanged(paths, policy, updated, dependencies);
    await pruneUnreferencedLinkVersions(paths, updated, transport.version, dependencies);
    await bindAssistants(paths, dependencies);
    return {
      name: 'link',
      scope: 'host',
      enabled: true,
      version: transport.version,
      installation_dir: installationDir,
    };
  });
}

/**
 * Called after a committed lifecycle operation: while Link is enabled, the version this release pins is installed
 * beside any older versions still referenced by another assistant's live or kept rollback releases, and unreferenced
 * older versions are pruned automatically.
 */
export async function provisionLink(
  paths: ControlPlanePaths,
  transport: HostCliTransport,
  dependencies: CatalogConnectorDependencies = {},
): Promise<void> {
  const recorded = (await readPolicy(paths)).link;
  if (recorded?.enabled !== true) return;
  const installed = recorded.versions[transport.version];
  let verified = false;
  if (installed) {
    try {
      await verifyHostCliReceipt(installed.installationDir, transport);
      verified = true;
      // eslint-disable-next-line no-catch-all/no-catch-all -- An unverifiable installation is reinstalled under the lock below.
    } catch (_error) {
      /* empty */
    }
  }
  if (verified && Object.keys(recorded.versions).length <= 1) return;
  await underCatalogLock(paths, async () => {
    const policy = await readPolicy(paths);
    if (policy.link?.enabled !== true) return;
    const installationDir = await ensureLinkVersion(paths, transport, dependencies);
    const updated = withLinkVersion(policy, transport.version, installationDir);
    await writePolicyIfChanged(paths, policy, updated, dependencies);
    await pruneUnreferencedLinkVersions(paths, updated, transport.version, dependencies);
  });
}

function stoppedRetirement(instanceId: string, name: string): CatalogRetirement {
  return {
    instance_id: instanceId,
    outcome: 'stopped',
    retired: null,
    remaining: null,
    message: `Not running; it disconnects ${name} when it next starts.`,
  };
}

function unconfirmedRetirement(
  instanceId: string,
  message: string,
  remaining: number | null = null,
): CatalogRetirement {
  return { instance_id: instanceId, outcome: 'unconfirmed', retired: null, remaining, message };
}

async function retireOn(
  runtime: InstanceRuntimeConfig,
  entry: CatalogConnectorName,
  dependencies: CatalogConnectorDependencies,
): Promise<CatalogRetirement> {
  const name = entryName(entry);
  const id = runtime.instance_id;
  const recovery = `Rerun gws-ea connectors uninstall ${entry} once it is serving, or stop it with gws-ea stop --id ${id}: a stopped assistant disconnects ${name} when it next starts.`;
  if (dependencies.serviceHelpers) {
    try {
      const service = createServiceControl(dependencies.serviceHelpers, runtimeServiceTarget(runtime)).detect();
      if (!service.active && !service.transitional && service.mode !== 'unmanaged') return stoppedRetirement(id, name);
      // eslint-disable-next-line no-catch-all/no-catch-all -- An unobservable service is asked directly; only its answer confirms.
    } catch (_error) {
      /* empty */
    }
  }
  let answer: unknown;
  try {
    answer = await runInstanceNclJson(runtime, catalogRetireArgs(entry));
    // eslint-disable-next-line no-catch-all/no-catch-all -- A failed request is an unconfirmed assistant, reported with its recovery.
  } catch (error) {
    return unconfirmedRetirement(
      id,
      `It could not be asked to disconnect ${name}: ${safeErrorMessage(error)} ${recovery}`,
    );
  }
  const reply = parseCatalogRetireReply(answer, entry);
  if (!reply) return unconfirmedRetirement(id, `It gave no readable answer about disconnecting ${name}. ${recovery}`);
  // A retry after the policy is already disabled writes nothing, so a confirmed disconnection is its only effect.
  if (reply.retired > 0) dependencies.recordEffect?.(true);
  if (reply.remaining > 0)
    return unconfirmedRetirement(
      id,
      `It still has ${reply.remaining} ${name} connection(s) it could not disconnect. ${recovery}`,
      reply.remaining,
    );
  return {
    instance_id: id,
    outcome: 'retired',
    retired: reply.retired,
    remaining: 0,
    message: reply.retired > 0 ? `Disconnected ${name}.` : `Had no ${name} connection.`,
  };
}

async function retireEverywhere(
  paths: ControlPlanePaths,
  entry: CatalogConnectorName,
  dependencies: CatalogConnectorDependencies,
): Promise<CatalogRetirement[]> {
  const name = entryName(entry);
  const assistants: CatalogRetirement[] = [];
  await withManagedInstances(
    paths,
    async (runtimes, missing) => {
      // Without a recorded runtime there is no service to run it; it reads the policy when it starts.
      for (const id of missing) assistants.push(stoppedRetirement(id, name));
      for (const runtime of runtimes) assistants.push(await retireOn(runtime, entry, dependencies));
    },
    (id) =>
      assistants.push(
        unconfirmedRetirement(
          id,
          `Another operation is running on it. Rerun gws-ea connectors uninstall ${entry} after it finishes.`,
        ),
      ),
  );
  return assistants.sort((left, right) => left.instance_id.localeCompare(right.instance_id));
}

/**
 * Stop new connections first, then retire the entry on every running assistant. The entry's host files go only
 * once every running one confirms none remain; until then they stay, and rerunning continues from here.
 */
async function uninstallEntry(
  paths: ControlPlanePaths,
  entry: CatalogConnectorName,
  dependencies: CatalogConnectorDependencies,
): Promise<CatalogUninstallFacts> {
  return underCatalogLock(paths, async () => {
    const policy = await readPolicy(paths);
    const root = connectorRoot(paths, entry);
    const installed =
      entry === 'link' ? policy.link !== null : entry === 'shop' ? policy.shop !== null : policy.github !== null;
    if (!installed && !(await exists(root))) return { scope: 'host', outcome: 'removed', reason: null, assistants: [] };
    const disabled: CatalogPolicy =
      entry === 'link'
        ? { ...policy, link: policy.link && { enabled: false, versions: policy.link.versions } }
        : entry === 'shop'
          ? { ...policy, shop: null }
          : { ...policy, github: null };
    await writePolicyIfChanged(paths, policy, disabled, dependencies);
    const assistants = await retireEverywhere(paths, entry, dependencies);
    const unconfirmed = assistants.filter((assistant) => assistant.outcome === 'unconfirmed');
    if (unconfirmed.length)
      return {
        scope: 'host',
        outcome: 'pending',
        reason: `${entryName(entry)} accepts no new connections, but its host files stay until every running assistant confirms it is disconnected: ${unconfirmed.map((assistant) => assistant.instance_id).join(', ')}.`,
        assistants,
      };
    dependencies.recordEffect?.(null);
    await removeOwned(root);
    if (entry === 'link') await writePolicy(paths, { ...disabled, link: null });
    dependencies.recordEffect?.(true);
    return { scope: 'host', outcome: 'removed', reason: null, assistants };
  });
}

export async function uninstallLink(
  paths: ControlPlanePaths,
  dependencies: CatalogConnectorDependencies = {},
): Promise<LinkUninstallData> {
  return { name: 'link', enabled: false, ...(await uninstallEntry(paths, 'link', dependencies)) };
}

export async function uninstallShop(
  paths: ControlPlanePaths,
  dependencies: CatalogConnectorDependencies = {},
): Promise<ShopUninstallData> {
  return { name: 'shop', registered: false, ...(await uninstallEntry(paths, 'shop', dependencies)) };
}

export async function uninstallGithub(
  paths: ControlPlanePaths,
  dependencies: CatalogConnectorDependencies = {},
): Promise<GithubUninstallData> {
  return { name: 'github', registered: false, ...(await uninstallEntry(paths, 'github', dependencies)) };
}

async function oauthRedirects(
  paths: ControlPlanePaths,
  entry: 'shop' | 'github',
  instanceId?: string,
): Promise<ShopRedirect[]> {
  const instances = (await readRegistry(paths)).instances;
  const host = remoteCatalogHost(entry);
  return Object.keys(instances)
    .filter((id) => instanceId === undefined || id === instanceId)
    .sort()
    .map((id) => {
      const hostname = instances[id].exclusive_resource_claims.web?.hostname;
      return { instance_id: id, redirect_uri: hostname ? appRedirectUri(hostname, host) : null };
    });
}

function allowInstruction(redirectUri: string): string {
  return `Allow ${redirectUri} as a redirect URL of your Shopify client in the Shopify Dev Dashboard.`;
}

function allowGithubInstruction(redirectUri: string): string {
  return `Allow ${redirectUri} as the authorization callback URL of your GitHub OAuth App or GitHub App.`;
}

const NO_WEB_ADDRESS =
  'Shop sign-in needs this assistant’s web address. Once web serves it, run gws-ea connectors show shop for the redirect URL to allow in Shopify.';
const NO_GITHUB_WEB_ADDRESS =
  'GitHub OAuth sign-in needs this assistant’s web address. Once web serves it, run gws-ea connectors show github for the callback URL to allow in GitHub.';

export async function installShop(
  paths: ControlPlanePaths,
  request: ShopInstallRequest,
  dependencies: CatalogConnectorDependencies = {},
): Promise<ShopInstallData> {
  const clientId = request.clientId?.trim();
  if (!clientId || !isClientCredential(clientId))
    throw new GwsEaError(
      'invalid_arguments',
      'Shop needs the client ID of your Shopify Dev Dashboard app. Rerun with --client-id CLIENT_ID.',
    );
  return underCatalogLock(paths, async () => {
    const policy = await readPolicy(paths);
    let secret: string | undefined;
    if (request.clientSecretFile) {
      secret = (
        await readOperatorFile(
          request.clientSecretFile,
          paths.configRoot,
          'Shop client secret',
          'shop_client_secret_invalid',
        )
      ).trim();
      registerSecret(secret);
      // The rule the host applies to the stored secret at sign-in.
      if (!isClientCredential(secret))
        throw new GwsEaError('shop_client_secret_invalid', 'The Shop client secret file must hold only the secret.');
    }
    const root = connectorRoot(paths, 'shop');
    await preparePrivateDirectory(path.dirname(root));
    // The directory marks Shop as installed until an uninstall confirms every running assistant disconnected it.
    await preparePrivateDirectory(root);
    let secretFile: string | null = null;
    dependencies.recordEffect?.(null);
    if (secret !== undefined) {
      secretFile = newClientSecretFile(paths, 'shop');
      await writePrivateTextFile(secretFile, secret);
    }
    try {
      await writePolicy(paths, { ...policy, shop: { clientId, clientSecretFile: secretFile } });
    } catch (error) {
      // A failure after the rename leaves the new pair published, so its secret stays; only an unpublished one
      // goes. An unreadable policy keeps it too, and the next successful install retires it.
      if (secretFile !== null) {
        const state = await readCatalogPolicy(catalogPolicyFile(paths));
        const published =
          state.status === 'read' ? state.policy.shop?.clientSecretFile === secretFile : state.status === 'invalid';
        if (!published) await rm(secretFile, { force: true });
      }
      throw error;
    }
    // Earlier secrets, and any a failed install left behind, are retired once the new pair is published.
    for (const entry of await readdir(root))
      if (entry.startsWith(CLIENT_SECRET_PREFIX) && path.join(root, entry) !== secretFile)
        await rm(path.join(root, entry), { force: true });
    dependencies.recordEffect?.(true);
    await bindAssistants(paths, dependencies);
    const redirects = await oauthRedirects(paths, 'shop');
    return {
      name: 'shop',
      scope: 'host',
      registered: true,
      client_id: clientId,
      client_secret: secret !== undefined,
      assistants: redirects.map((redirect) => ({
        ...redirect,
        message: redirect.redirect_uri ? `Redirect URL: ${redirect.redirect_uri}` : NO_WEB_ADDRESS,
      })),
      operator_actions: redirects.flatMap((redirect) =>
        redirect.redirect_uri ? [allowInstruction(redirect.redirect_uri)] : [],
      ),
    };
  });
}

export async function installGithub(
  paths: ControlPlanePaths,
  request: GithubInstallRequest,
  dependencies: CatalogConnectorDependencies = {},
): Promise<GithubInstallData> {
  const clientId = request.clientId?.trim();
  if (!clientId || !isClientCredential(clientId))
    throw new GwsEaError(
      'invalid_arguments',
      'GitHub OAuth needs the client ID of your GitHub OAuth App or GitHub App. Rerun with --client-id CLIENT_ID --client-secret-file FILE.',
    );
  if (!request.clientSecretFile?.trim())
    throw new GwsEaError(
      'invalid_arguments',
      'GitHub OAuth requires a client secret for code exchange. Rerun with --client-id CLIENT_ID --client-secret-file FILE.',
    );
  return underCatalogLock(paths, async () => {
    const policy = await readPolicy(paths);
    const secret = (
      await readOperatorFile(
        request.clientSecretFile!,
        paths.configRoot,
        'GitHub client secret',
        'github_client_secret_invalid',
      )
    ).trim();
    registerSecret(secret);
    if (!isClientCredential(secret))
      throw new GwsEaError('github_client_secret_invalid', 'The GitHub client secret file must hold only the secret.');
    const root = connectorRoot(paths, 'github');
    await preparePrivateDirectory(path.dirname(root));
    await preparePrivateDirectory(root);
    dependencies.recordEffect?.(null);
    const secretFile = newClientSecretFile(paths, 'github');
    await writePrivateTextFile(secretFile, secret);
    try {
      await writePolicy(paths, { ...policy, github: { clientId, clientSecretFile: secretFile } });
    } catch (error) {
      const state = await readCatalogPolicy(catalogPolicyFile(paths));
      const published =
        state.status === 'read' ? state.policy.github?.clientSecretFile === secretFile : state.status === 'invalid';
      if (!published) await rm(secretFile, { force: true });
      throw error;
    }
    for (const entry of await readdir(root))
      if (entry.startsWith(CLIENT_SECRET_PREFIX) && path.join(root, entry) !== secretFile)
        await rm(path.join(root, entry), { force: true });
    dependencies.recordEffect?.(true);
    await bindAssistants(paths, dependencies);
    const redirects = await oauthRedirects(paths, 'github');
    return {
      name: 'github',
      scope: 'host',
      registered: true,
      client_id: clientId,
      client_secret: true,
      assistants: redirects.map((redirect) => ({
        ...redirect,
        message: redirect.redirect_uri ? `Callback URL: ${redirect.redirect_uri}` : NO_GITHUB_WEB_ADDRESS,
      })),
      operator_actions: redirects.flatMap((redirect) =>
        redirect.redirect_uri ? [allowGithubInstruction(redirect.redirect_uri)] : [],
      ),
    };
  });
}

export interface CatalogProvisioning {
  readonly name: CatalogConnectorName;
  readonly reason: string;
  readonly message: string;
  readonly next_actions: readonly NextAction[];
}

/**
 * Optional work after a committed lifecycle operation; nothing here can fail it. A new assistant learns the Shop
 * redirect URL the operator must allow, because Shopify refuses a sign-in to any address it does not list.
 */
export async function provisionCatalogConnectors(
  operation: InstanceOperation,
  occasion: { readonly created: boolean },
  dependencies: CatalogConnectorDependencies = {},
): Promise<CatalogProvisioning[]> {
  const results: CatalogProvisioning[] = [];
  const transport = pinnedLinkTransport();
  try {
    operation.assertActive();
    await provisionLink(operation.paths, transport, dependencies);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Optional setup reports any failure as pending; it never fails the committed release.
  } catch (cause) {
    results.push({
      name: 'link',
      reason: safeErrorCode(cause),
      message: `Link ${transport.version}, which this release pins, is not installed: ${safeErrorMessage(cause)}`,
      next_actions: [{ kind: 'command', argv: ['gws-ea', 'connectors', 'install', 'link'] }],
    });
  }
  if (!occasion.created) return results;
  let activeConnector: 'shop' | 'github' = 'shop';
  try {
    const policy = await readPolicy(operation.paths);
    if (policy.shop !== null) {
      const [redirect] = await oauthRedirects(operation.paths, 'shop', operation.instanceId);
      results.push(
        redirect?.redirect_uri
          ? {
              name: 'shop',
              reason: 'shop_redirect_to_allow',
              message: `Allow ${redirect.redirect_uri} in your Shopify client so this assistant's principal can connect Shop.`,
              next_actions: [{ kind: 'external', instruction: allowInstruction(redirect.redirect_uri) }],
            }
          : {
              name: 'shop',
              reason: 'shop_redirect_unavailable',
              message: NO_WEB_ADDRESS,
              next_actions: [{ kind: 'command', argv: ['gws-ea', 'connectors', 'show', 'shop'] }],
            },
      );
    }
    if (policy.github !== null) {
      activeConnector = 'github';
      const [redirect] = await oauthRedirects(operation.paths, 'github', operation.instanceId);
      results.push(
        redirect?.redirect_uri
          ? {
              name: 'github',
              reason: 'github_redirect_to_allow',
              message: `Allow ${redirect.redirect_uri} in your GitHub OAuth app so this assistant's principal can sign in to GitHub with OAuth.`,
              next_actions: [{ kind: 'external', instruction: allowGithubInstruction(redirect.redirect_uri) }],
            }
          : {
              name: 'github',
              reason: 'github_redirect_unavailable',
              message: NO_GITHUB_WEB_ADDRESS,
              next_actions: [{ kind: 'command', argv: ['gws-ea', 'connectors', 'show', 'github'] }],
            },
      );
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- Optional setup reports any failure as pending; it never fails the committed release.
  } catch (cause) {
    results.push({
      name: activeConnector,
      reason: safeErrorCode(cause),
      message: safeErrorMessage(cause),
      next_actions: [{ kind: 'command', argv: ['gws-ea', 'connectors', 'show', activeConnector] }],
    });
  }
  return results;
}

const shellArgument = (value: string): string =>
  /^[\w.@%+=:,/-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const readiness = (checked: boolean, ready: boolean): ConnectorReadiness => ({
  status: checked ? (ready ? 'ready' : 'not_ready') : 'not_checked',
  checked,
});
const command = (action: string, name: CatalogConnectorName): NextAction => ({
  kind: 'command',
  argv: ['gws-ea', 'connectors', action, name],
});

interface CatalogInspection {
  readonly setup: ConnectorObservation['setup'];
  readonly ready: boolean;
  readonly assistants: ConnectorObservation['assistants'];
  readonly reasons: string[];
  readonly actions: NextAction[];
  readonly details: LinkConnectorDetails | ShopConnectorDetails | GithubConnectorDetails;
}

async function inspectLink(
  state: CatalogPolicyState,
  file: string,
  checked: boolean,
  invalidPolicy: string,
): Promise<CatalogInspection> {
  const reasons: string[] = [];
  const actions: NextAction[] = [];
  let setup: ConnectorObservation['setup'];
  let ready = false;
  const pinned = pinnedLinkTransport();
  const link = state.status === 'read' ? state.policy.link : null;
  const versions: LinkConnectorDetails['versions'][number][] = [];
  for (const [version, { installationDir }] of Object.entries(link?.versions ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let receipt: LinkConnectorDetails['versions'][number]['receipt'] = 'not_checked';
    let reason: string | null = null;
    if (checked)
      try {
        await verifyHostCliReceipt(installationDir, { ...pinned, version });
        receipt = 'verified';
        // eslint-disable-next-line no-catch-all/no-catch-all -- A failed verification is the observed fact, never a failed inspection.
      } catch (error) {
        receipt = 'invalid';
        reason = error instanceof Error ? error.message : 'Verification failed.';
      }
    versions.push({
      version,
      installation_dir: installationDir,
      pinned: version === pinned.version,
      receipt,
      reason,
    });
  }
  const details: LinkConnectorDetails = {
    name: 'link',
    policy_file: file,
    pinned_version: pinned.version,
    enabled: state.status === 'invalid' ? null : link?.enabled === true,
    versions,
  };
  const current = versions.find((version) => version.pinned);
  if (state.status === 'invalid') {
    setup = 'unknown';
    reasons.push(invalidPolicy);
  } else if (!link) {
    setup = 'not_installed';
    reasons.push('link is not installed.');
    actions.push(command('install', 'link'));
  } else if (!link.enabled) {
    setup = 'uninstall_incomplete';
    reasons.push('Link uninstall is incomplete: it accepts no new connections, and its versions stay installed.');
    actions.push(command('uninstall', 'link'));
  } else if (!current) {
    setup = 'pending';
    reasons.push(`This release pins Link ${pinned.version}, which is not installed.`);
    actions.push(command('install', 'link'));
  } else {
    setup = 'installed';
    ready = current.receipt === 'verified';
    if (checked && !ready) {
      reasons.push(`Link ${pinned.version} does not verify: ${current.reason ?? 'verification failed'}`);
      actions.push(command('install', 'link'));
    }
  }
  const stale = link?.enabled ? versions.filter((version) => !version.pinned && version.receipt === 'invalid') : [];
  for (const version of stale)
    reasons.push(
      `Link ${version.version}, kept for assistants on a release that pins it, does not verify: ${version.reason ?? 'verification failed'}`,
    );
  if (stale.length)
    actions.push({
      kind: 'external',
      instruction: `Update the assistants on a release that pins Link ${stale.map((version) => version.version).join(' or ')} with gws-ea update --id <instance_id>, or reinstall it by running gws-ea connectors install link from a gws-ea checkout at that release.`,
    });
  return { setup, ready, assistants: [], reasons, actions, details };
}

async function inspectOAuthClient(
  paths: ControlPlanePaths,
  entry: 'shop' | 'github',
  state: CatalogPolicyState,
  file: string,
  checked: boolean,
  invalidPolicy: string,
  instanceId: string | undefined,
): Promise<CatalogInspection> {
  const label = entry === 'shop' ? 'Shop' : 'GitHub';
  const noWebAddress = entry === 'shop' ? NO_WEB_ADDRESS : NO_GITHUB_WEB_ADDRESS;
  const secretErrorCode = entry === 'shop' ? 'shop_client_secret_invalid' : 'github_client_secret_invalid';
  const reasons: string[] = [];
  const actions: NextAction[] = [];
  let setup: ConnectorObservation['setup'];
  let ready = false;
  let assistants: ConnectorObservation['assistants'] = [];
  const client = state.status === 'read' ? state.policy[entry] : null;
  const redirects = client ? await oauthRedirects(paths, entry, instanceId) : [];
  const details: ShopConnectorDetails | GithubConnectorDetails = {
    name: entry,
    policy_file: file,
    client_id: client?.clientId ?? null,
    client_secret: client?.clientSecretFile != null,
    assistants: redirects,
  };
  if (state.status === 'invalid') {
    setup = 'unknown';
    reasons.push(invalidPolicy);
  } else if (!client) {
    if (await exists(connectorRoot(paths, entry))) {
      setup = 'uninstall_incomplete';
      reasons.push(
        `${label} uninstall is incomplete: it accepts no new OAuth connections, and its client secret stays stored.`,
      );
      actions.push(command('uninstall', entry));
    } else {
      setup = 'not_installed';
      reasons.push(`${entry} is not installed.`);
      actions.push(command('install', entry));
    }
  } else {
    setup = 'installed';
    let secretReadable = true;
    if (checked && client.clientSecretFile)
      try {
        const stored = await readOperatorFile(
          client.clientSecretFile,
          paths.configRoot,
          `${label} client secret`,
          secretErrorCode,
        );
        if (!isClientCredential(stored))
          throw new GwsEaError(secretErrorCode, `The stored ${label} client secret is not usable.`);
        // eslint-disable-next-line no-catch-all/no-catch-all -- An unusable secret is the observed fact; its contents never reach output.
      } catch (_error) {
        secretReadable = false;
        reasons.push(`The stored ${label} client secret is missing, not owner-only, or not a usable secret.`);
        actions.push({
          kind: 'external',
          instruction: `Write the ${label} client secret alone to an owner-only (0600) file under ${paths.configRoot}, then run gws-ea connectors install ${entry} --client-id ${shellArgument(client.clientId)} --client-secret-file <that file>.`,
        });
      }
    assistants = redirects.map((redirect) => ({
      instance_id: redirect.instance_id,
      compatibility: 'compatible',
      setup: redirect.redirect_uri ? 'installed' : 'pending',
      readiness: readiness(checked, secretReadable && redirect.redirect_uri !== null),
      reasons: redirect.redirect_uri ? [] : [noWebAddress],
      next_actions: [],
    }));
    ready = secretReadable && redirects.every((redirect) => redirect.redirect_uri !== null);
  }
  return { setup, ready, assistants, reasons, actions, details };
}

/** `show` reads local records only; `check` also verifies receipts and the stored secret, and never repairs. */
export async function inspectCatalogConnector(
  paths: ControlPlanePaths,
  name: CatalogConnectorName,
  options: ConnectorInspection = {},
): Promise<ConnectorObservation> {
  const definition = connectorDefinition(name);
  const checked = options.check === true;
  if (options.instanceId) await getInstanceReservation(paths, options.instanceId);
  const file = catalogPolicyFile(paths);
  const state = await readCatalogPolicy(file);
  const invalidPolicy = `The catalog policy at ${file} is unreadable; nothing it records is offered. Restore a valid owner-only policy, or remove it and reinstall.`;
  const { setup, ready, assistants, reasons, actions, details } =
    name === 'link'
      ? await inspectLink(state, file, checked, invalidPolicy)
      : await inspectOAuthClient(paths, name, state, file, checked, invalidPolicy, options.instanceId);
  return {
    name,
    summary: definition.summary,
    observed_at: new Date().toISOString(),
    target: options.instanceId ?? null,
    actions: CONNECTOR_ACTIONS,
    scope: definition.scope,
    account: definition.account,
    compatibility: 'compatible',
    prerequisites: definition.prerequisites.map((requirement) => ({
      requirement,
      status: 'not_checked',
      reason: null,
    })),
    setup,
    readiness: readiness(checked, ready && setup === 'installed'),
    assistants,
    reasons,
    next_actions: actions,
    details,
  };
}
