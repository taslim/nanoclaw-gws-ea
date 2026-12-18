/**
 * Per-agent capabilities: one allowlist per agent group that decides every
 * agent's tools and reach. A key nobody granted stays off.
 *
 * This is the host-side source of truth. A group stores `all` or a list of
 * keys in `container_configs.capabilities`; `all` means every registered key
 * whose registry default is `on`. A key a module's own setting grants
 * (`grantedTo`) is held exactly where that setting says, whatever a group
 * stores. At spawn the host resolves both to an explicit list in the
 * read-only container.json, where the runner builds the agent's tools from it
 * alone and treats a missing or malformed list as no capabilities at all.
 *
 * Each key declares the tool-module instructions the project document inlines
 * for it and the shared skills that need it; core code keyed by the exported
 * constants applies its other host effects. The runner maps the same keys to
 * its own tools: Claude's built-ins in
 * container/agent-runner/src/providers/claude-config.ts and NanoClaw's tool
 * modules in container/agent-runner/src/mcp-tools/index.ts.
 *
 * `cli_scope` stays the only authority for `ncl`.
 */
import { getDb } from './db/connection.js';
import { getContainerConfig, updateContainerConfigJson } from './db/container-configs.js';
import { log } from './log.js';
import type { ContainerConfigRow } from './types.js';

export type CapabilityDefault = 'on' | 'off';

export interface CapabilityDef {
  description: string;
  /** Whether a group stored as `all` holds it. */
  default: CapabilityDefault;
  /** Tool-module instruction documents (`<name>.instructions.md`) the key brings into the project document. */
  instructions?: readonly string[];
  /** Shared container skills that need the key. A skill no key names needs `shell`. */
  skills?: readonly string[];
  /**
   * For a key a module's own setting grants: whether that setting names
   * `agentGroupId` now. Such a key must default off, and is held by exactly
   * the groups the setting names, whatever they store.
   */
  grantedTo?: (agentGroupId: string) => Promise<boolean>;
}

/** Keys whose host effects core applies directly. */
export const SHELL_CAPABILITY = 'shell';
export const MCP_SERVERS_CAPABILITY = 'mcp-servers';
export const CONVERSATION_CONTEXT_CAPABILITY = 'conversation-context';

export type CapabilitySelection = 'all' | readonly string[];

const KEY_RE = /^[a-z0-9][a-z0-9-]*$/;
const registry = new Map<string, CapabilityDef>();

/** Keys are stored in group configs, so each is a permanent identity. */
export function registerCapability(key: string, def: CapabilityDef): void {
  if (!KEY_RE.test(key) || key === 'all') {
    throw new Error(`Capability key "${key}" must be lowercase letters, digits and "-", and not "all"`);
  }
  if (registry.has(key)) throw new Error(`Capability "${key}" already registered`);
  if (def.grantedTo && def.default !== 'off')
    throw new Error(`Capability "${key}" is granted by a setting, so it defaults off`);
  registry.set(key, def);
}

export function listCapabilityKeys(): string[] {
  return [...registry.keys()];
}

registerCapability('reply', {
  description: 'send_message: reply in the conversation and message its destinations',
  default: 'on',
  instructions: ['core'],
  skills: ['welcome', 'whatsapp-formatting'],
});
registerCapability('files-send', {
  description: 'send_file, edit_message, add_reaction',
  default: 'on',
  instructions: ['files-send'],
});
registerCapability('files-read', { description: 'Read, Glob, Grep', default: 'on' });
registerCapability('files-write', { description: 'Write, Edit, NotebookEdit', default: 'on' });
registerCapability(SHELL_CAPABILITY, {
  description: 'Bash, and with it ncl and every command-line skill',
  default: 'on',
  // `cli` and `scheduling` teach `ncl`, which the agent runs through the
  // shell; `connect` teaches connecting an account through the gateway, whose
  // credentials reach the agent only through commands it runs.
  instructions: ['cli', 'scheduling', 'connect'],
  skills: ['agent-browser', 'frontend-engineer', 'self-customize'],
});
registerCapability('web', { description: 'WebSearch, WebFetch', default: 'on' });
registerCapability('subagents', {
  description: 'Task, Agent, TaskStop, TeamCreate, TeamDelete',
  default: 'on',
});
registerCapability(CONVERSATION_CONTEXT_CAPABILITY, {
  description:
    "context from the conversation's other sessions, by fan-out and backfill, and one provider state (such as Claude's home) shared by all the group's sessions",
  default: 'on',
  // Group memory and the conversation archive are shared by every session;
  // a group without the key keeps neither (the runner's memory/sealed.ts).
  instructions: ['memory'],
});
registerCapability(MCP_SERVERS_CAPABILITY, {
  description: 'configured, plugin, and claude.ai connector MCP servers',
  default: 'on',
});
registerCapability('interactive', {
  description: 'ask_user_question, send_card',
  default: 'on',
  instructions: ['interactive'],
});
registerCapability('agents', { description: 'create_agent', default: 'on', instructions: ['agents'] });
registerCapability('self-mod', {
  description: 'install_packages, add_mcp_server',
  default: 'on',
  instructions: ['self-mod'],
});
registerCapability('time', { description: 'the time_* tools', default: 'on', instructions: ['time'] });
registerCapability('request-status', {
  description: 'request_status: the answer to a request the host was slow to answer, from the session’s own mailbox',
  default: 'on',
});

// Durable bad state (a stale key in the DB) would otherwise log on every
// spawn; warn once per distinct problem per host process instead.
const warned = new Set<string>();
function warnOnce(signature: string, message: string, data: Record<string, unknown>): void {
  if (warned.has(signature)) return;
  warned.add(signature);
  log.warn(message, data);
}

/**
 * An absent column (the module migration has not run) is `all`, as every
 * group was before capabilities. An unreadable value is an empty list: an
 * isolation control fails closed, never open.
 */
export function parseStoredCapabilities(raw: string | undefined, groupName: string): CapabilitySelection {
  if (raw === undefined) return 'all';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    parsed = undefined;
  }
  if (parsed === 'all') return 'all';
  if (Array.isArray(parsed) && parsed.every((key): key is string => typeof key === 'string')) return parsed;
  log.error('Stored capabilities are not "all" or a list of keys; granting none', { group: groupName, raw });
  return [];
}

export function resolveCapabilities(selection: CapabilitySelection, groupName: string): string[] {
  if (selection === 'all') return [...registry].filter(([, def]) => def.default === 'on').map(([key]) => key);
  for (const key of selection) {
    if (!registry.has(key)) {
      warnOnce(`${groupName}:${key}`, 'Ignoring unknown stored capability', { group: groupName, key });
    }
  }
  return listCapabilityKeys().filter((key) => selection.includes(key));
}

/** Refuses an unknown key, where a stale stored one is only ignored when resolved. */
export function parseCapabilitiesArg(input: string): CapabilitySelection {
  const value = input.trim();
  if (value === 'all') return 'all';
  const keys = value
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
  if (keys.length === 0) {
    throw new Error(`--capabilities takes "all" or comma-separated keys: ${listCapabilityKeys().join(', ')}`);
  }
  for (const key of keys) {
    if (!registry.has(key)) {
      throw new Error(`unknown capability "${key}" — keys: ${listCapabilityKeys().join(', ')}`);
    }
  }
  return listCapabilityKeys().filter((key) => keys.includes(key));
}

/** Applies `grantedTo` over a group's resolved stored selection, giving the keys the group actually holds. */
export async function grantCapabilities(resolved: readonly string[], agentGroupId: string): Promise<string[]> {
  const held = new Set(resolved);
  for (const [key, def] of registry) {
    if (!def.grantedTo) continue;
    if (await def.grantedTo(agentGroupId)) held.add(key);
    else held.delete(key);
  }
  return listCapabilityKeys().filter((key) => held.has(key));
}

async function selectedCapabilities(
  agentGroupId: string,
  selection: CapabilitySelection,
): Promise<ReadonlySet<string>> {
  return new Set(await grantCapabilities(resolveCapabilities(selection, agentGroupId), agentGroupId));
}

/** A missing row means there is no live configuration to authorize an external grant. */
export async function getConfiguredGroupCapabilities(agentGroupId: string): Promise<ReadonlySet<string> | undefined> {
  const row = await getContainerConfig(agentGroupId);
  if (!row) return undefined;
  return selectedCapabilities(agentGroupId, parseStoredCapabilities(row.capabilities, agentGroupId));
}

/** Read the way a spawn reads them, including defaults for groups awaiting config backfill. */
export async function getGroupCapabilities(agentGroupId: string): Promise<ReadonlySet<string>> {
  return (await getConfiguredGroupCapabilities(agentGroupId)) ?? selectedCapabilities(agentGroupId, 'all');
}

const capabilityUpdates = new Map<string, Promise<unknown>>();

/** Serialize an edit with readers that enforce the selection outside the DB, including session admission. */
export async function withGroupCapabilityLock<T>(agentGroupId: string, work: () => Promise<T>): Promise<T> {
  const previous = capabilityUpdates.get(agentGroupId) ?? Promise.resolve();
  const run = previous.then(work, work);
  capabilityUpdates.set(agentGroupId, run);
  try {
    return await run;
  } finally {
    if (capabilityUpdates.get(agentGroupId) === run) capabilityUpdates.delete(agentGroupId);
  }
}

type AfterCommit = () => Promise<void>;
type CapabilityChange = (agentGroupId: string, next: ReadonlySet<string>) => Promise<AfterCommit | undefined>;
const capabilityChanges: CapabilityChange[] = [];

/** Revoke obsolete access before the write. Return a callback to grant new access after commit. */
export function onGroupCapabilityChange(prepare: CapabilityChange): void {
  capabilityChanges.push(prepare);
}

/** Live edits run on the host. Only the config writes may hold the database lock. */
export async function updateGroupCapabilities(
  agentGroupId: string,
  selection: CapabilitySelection,
  saveRelatedConfig: (current: ContainerConfigRow) => Promise<void>,
  validateRelatedConfig?: (current: ContainerConfigRow) => void,
): Promise<void> {
  await withGroupCapabilityLock(agentGroupId, async () => {
    // A deletion or provider change may have won the lock since dispatch.
    // Reject the whole edit before a preparation hook can revoke access.
    const current = await getContainerConfig(agentGroupId);
    if (!current) throw new Error(`No container config for group: ${agentGroupId}`);
    validateRelatedConfig?.(current);
    const next = await selectedCapabilities(agentGroupId, selection);
    const afterCommit: AfterCommit[] = [];
    for (const prepare of capabilityChanges) {
      try {
        const apply = await prepare(agentGroupId, next);
        if (apply) afterCommit.push(apply);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'The host could not verify access.';
        throw new Error(`Capabilities unchanged. ${reason}`, { cause: error });
      }
    }
    await getDb().transaction(async () => {
      const row = await getContainerConfig(agentGroupId);
      if (!row) throw new Error(`No container config for group: ${agentGroupId}`);
      validateRelatedConfig?.(row);
      await saveRelatedConfig(row);
      if (row.capabilities !== JSON.stringify(selection)) {
        await updateContainerConfigJson(agentGroupId, 'capabilities', selection);
      }
    });
    for (const apply of afterCommit) await apply();
  });
}

/** A document no registered key names is left out: its tools have no key, so no agent can call them. */
export function grantsInstructions(moduleName: string, grants: ReadonlySet<string>): boolean {
  let named = false;
  for (const [key, def] of registry) {
    if (!def.instructions?.includes(moduleName)) continue;
    named = true;
    if (grants.has(key)) return true;
  }
  if (!named) {
    warnOnce(`instructions:${moduleName}`, 'Tool-module instructions no capability names are left out', {
      module: moduleName,
    });
  }
  return false;
}

const instructionWithholdings: {
  key: string;
  appliesTo: (agentGroupId: string) => Promise<boolean>;
}[] = [];

/**
 * For a product that supplies its own instructions for a capability. The
 * documents are read from its registry entry when composing, so a renamed one
 * stays withheld; the capability's tools stay held.
 */
export function withholdCapabilityInstructions(
  key: string,
  appliesTo: (agentGroupId: string) => Promise<boolean>,
): void {
  instructionWithholdings.push({ key, appliesTo });
}

export async function getWithheldModuleInstructions(agentGroupId: string): Promise<ReadonlySet<string>> {
  const modules = new Set<string>();
  for (const withholding of instructionWithholdings) {
    if (!(await withholding.appliesTo(agentGroupId))) continue;
    for (const module of registry.get(withholding.key)?.instructions ?? []) modules.add(module);
  }
  return modules;
}

/** A skill no key names needs `shell`, because a skill's commands run through the shell. */
export function skillsWithinCapabilities(skills: readonly string[], grants: ReadonlySet<string>): string[] {
  return skills.filter((skill) => {
    const needs = [...registry].filter(([, def]) => def.skills?.includes(skill)).map(([key]) => key);
    return (needs.length > 0 ? needs : [SHELL_CAPABILITY]).every((key) => grants.has(key));
  });
}

/** The gateway is taught only with `shell`: credentials reach the agent only through commands it runs. */
export function teachesGateway(grants: ReadonlySet<string>): boolean {
  return grants.has(SHELL_CAPABILITY);
}
