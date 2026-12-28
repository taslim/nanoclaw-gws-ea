/**
 * Pure configuration derivations for the Claude provider. These are the
 * provider-runtime implementations the runtime contract declares for the
 * executionPolicy / inference / mcpServers / memory capabilities — and the
 * exact functions the live query path consumes, so the contract's probe
 * exercises the real wiring, not a parallel description of it.
 */

import type { RuntimeInferenceInput } from '../provider-contracts/registry.js';
import { shimCwd } from './cwd-shim.js';
import type { McpServerConfig } from './types.js';

// Deferred SDK builtins that either sidestep nanoclaw's own scheduling or
// don't fit our async message-passing model (they're designed for Claude
// Code's interactive UI and would hang here).
//
// - CronCreate / CronDelete / CronList / ScheduleWakeup: we have durable
//   scheduling via `ncl tasks`.
// - AskUserQuestion: SDK returns a placeholder instead of blocking on a
//   real answer — we have mcp__nanoclaw__ask_user_question that persists
//   the question and blocks on the real reply.
// - SendMessage: addresses Claude Code's own in-session subagents, which are
//   unrelated to NanoClaw agent groups — but the name reads as the obvious
//   way to message another agent, so an agent that just called
//   mcp__nanoclaw__create_agent reaches for it and gets "No agent named 'x'
//   is currently addressable". mcp__nanoclaw__send_message is the real
//   agent-to-agent path (it resolves the destination map in inbound.db).
// - EnterPlanMode / ExitPlanMode / EnterWorktree / ExitWorktree: Claude
//   Code UI affordances; in a headless container they'd appear stuck.
// - DesignSync: desktop design-tool integration — nothing to sync with in a
//   headless container (~9.3KB/turn schema).
// - ReportFindings: code-review-reporting UI affordance with no headless
//   host surface to receive it (~1.9KB/turn schema).
// - RemoteTrigger: schedules a claude.ai cloud agent, outside the container
//   and outside nanoclaw's follow-through; durable scheduling is `ncl tasks`.
// - PushNotification: notifies the signed-in account's own Claude app, never
//   the person in the conversation; mcp__nanoclaw__send_message reaches them.
export const SDK_DISALLOWED_TOOLS = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'AskUserQuestion',
  'SendMessage',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'DesignSync',
  'ReportFindings',
  'RemoteTrigger',
  'PushNotification',
];

// The built-in half of the SDK's `allowedTools`; `resolveClaudeMcpServers`
// appends one `mcp__<server>__*` pattern per registered MCP server. These are
// permission allow rules: they pre-approve calls, which `bypassPermissions`
// approves anyway, so a built-in missing here (such as the `subagents` key's
// Agent, ListAgents and Workflow) is still offered. What an agent is offered
// comes from `tools` and `disallowedTools`, which `resolveClaudeToolOptions`
// sets from its capabilities. Two entries do widen the pinned Claude Code's
// default set: Glob or Grep adds both, and TodoWrite adds TaskCreate,
// TaskGet, TaskList and TaskUpdate.
export const TOOL_ALLOWLIST = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Task',
  'TaskStop',
  'TeamCreate',
  'TeamDelete',
  'TodoWrite',
  'ToolSearch',
  'Skill',
  'NotebookEdit',
];

/**
 * The runner half of the capability contract for Claude: which built-in tools
 * each capability key grants. The host owns the keys and resolves a group's
 * list; tool names are a Claude concept, so the mapping lives here. A tool
 * listed under several keys is granted by any of them (Claude Code adds
 * TaskStop beside Bash, to stop a background shell).
 */
export const CAPABILITY_BUILTIN_TOOLS: Readonly<Record<string, readonly string[]>> = {
  'files-read': ['Read', 'Glob', 'Grep'],
  'files-write': ['Write', 'Edit', 'NotebookEdit'],
  shell: ['Bash', 'TaskStop'],
  web: ['WebSearch', 'WebFetch'],
  subagents: ['Task', 'Agent', 'TaskStop', 'TeamCreate', 'TeamDelete', 'ListAgents', 'Workflow'],
};

/** Built-ins every agent holding any key keeps: loading its selected skills and keeping its own task list. */
export const BASE_BUILTIN_TOOLS: readonly string[] = [
  'Skill',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
];

/**
 * Built-ins GWS-EA's canonical main is not offered although its keys grant
 * them. It works as an assistant: notebook cells, scripted multi-agent
 * workflows and agent teams are coding machinery that only costs it context,
 * Agent already starts the work it delegates, and ListAgents would show it the
 * machine's other Claude sessions. The outward agents hold neither
 * `files-write` nor `subagents`, so none of these reaches them either.
 */
const MAIN_UNUSED_BUILTIN_TOOLS: readonly string[] = [
  'NotebookEdit',
  'Workflow',
  'ListAgents',
  'TeamCreate',
  'TeamDelete',
];

/** Grants MCP servers other than NanoClaw's own: configured, plugin, and claude.ai connectors. */
export const MCP_SERVERS_CAPABILITY = 'mcp-servers';

/** Always reachable: it serves only the tool modules the group holds. */
export const NANOCLAW_MCP_SERVER = 'nanoclaw';

/**
 * `tools` is undefined when every built-in key is held: the SDK then offers
 * its full default set. Otherwise it is the explicit allowlist, and a built-in
 * no held key names is never offered.
 */
export interface ClaudeCapabilityPolicy {
  tools?: readonly string[];
  /** Built-ins of keys the group does not hold, and main's unused ones, disallowed outright. */
  withheldTools: readonly string[];
  /** Whether MCP servers other than NanoClaw's own are reachable. */
  externalMcpServers: boolean;
}

export function resolveClaudeCapabilityPolicy(grants: ReadonlySet<string>): ClaudeCapabilityPolicy {
  const granted = new Set<string>();
  const named = new Set<string>();
  for (const [key, tools] of Object.entries(CAPABILITY_BUILTIN_TOOLS)) {
    for (const tool of tools) {
      named.add(tool);
      if (grants.has(key)) granted.add(tool);
    }
  }
  // Decided before main's trim: main keeps the SDK's default set, less those built-ins.
  const everyKeyHeld = granted.size === named.size;
  if (grants.has('gws-ea-main-context')) for (const tool of MAIN_UNUSED_BUILTIN_TOOLS) granted.delete(tool);
  const withheldTools = [...named].filter((tool) => !granted.has(tool));
  // An agent that holds no key at all (a missing or corrupt list) is offered nothing.
  const base = grants.size === 0 ? [] : BASE_BUILTIN_TOOLS;
  return {
    tools: everyKeyHeld ? undefined : [...base, ...granted],
    withheldTools,
    externalMcpServers: grants.has(MCP_SERVERS_CAPABILITY),
  };
}

export function allowsBuiltinTool(policy: ClaudeCapabilityPolicy, toolName: string): boolean {
  if (policy.withheldTools.includes(toolName)) return false;
  return policy.tools === undefined || policy.tools.includes(toolName);
}

export function allowsMcpTool(
  policy: ClaudeCapabilityPolicy,
  toolName: string,
  allowedPrefixes?: readonly string[],
): boolean {
  if (!policy.externalMcpServers) return toolName.startsWith(`mcp__${NANOCLAW_MCP_SERVER}__`);
  if (!allowsBuiltinTool(policy, 'Bash')) {
    const prefixes = allowedPrefixes ?? [`mcp__${NANOCLAW_MCP_SERVER}__`];
    return prefixes.some((prefix) => toolName.startsWith(prefix));
  }
  return true;
}

export interface ClaudeToolOptions {
  tools?: string[];
  allowedTools: string[];
  disallowedTools: string[];
  mcpServers: Record<string, McpServerConfig>;
  /** Ignore every MCP config file, so only the servers passed here can start. */
  strictMcpConfig?: true;
  /** Which filesystem settings tiers Claude Code may load. */
  settingSources: ('project' | 'user' | 'local')[];
  /** Flag-level settings overrides required by the capability policy. */
  settings: { disableSkillShellExecution?: true };
  /**
   * When defined, only MCP tools matching one of these server prefixes are
   * allowed by PreToolUse / PostToolBatch accounting (strict MCP isolation).
   */
  allowedMcpPrefixes?: readonly string[];
  env: Record<string, string>;
}

/**
 * A policy that grants `shell` and `mcp-servers` changes no MCP or settings
 * isolation option. Any shell-free policy (no `Bash`) or policy without
 * `mcp-servers` enforces `strictMcpConfig`, disables claude.ai connectors, and
 * bounds MCP tool calls to only the explicitly resolved server prefixes so a
 * planted `.mcp.json` or ambient connector can never run. Shell-free policies
 * also exclude writable project/local settings sources and disable inline skill
 * shell execution; `CLAUDE.md` is then loaded explicitly by the provider.
 */
export function resolveClaudeToolOptions(
  policy: ClaudeCapabilityPolicy,
  mcp: { mcpServers: Record<string, McpServerConfig>; allowedTools: readonly string[] },
  disallowedTools: readonly string[],
): ClaudeToolOptions {
  const shellFree = !allowsBuiltinTool(policy, 'Bash');
  const strictMcp = shellFree || !policy.externalMcpServers;
  const mcpServers = policy.externalMcpServers
    ? mcp.mcpServers
    : Object.fromEntries(Object.entries(mcp.mcpServers).filter(([name]) => name === NANOCLAW_MCP_SERVER));
  const allowedMcpPrefixes = strictMcp ? Object.keys(mcpServers).map(mcpToolPrefix) : undefined;
  const allowedTools = mcp.allowedTools.filter((tool) =>
    tool.startsWith('mcp__') ? allowsMcpTool(policy, tool, allowedMcpPrefixes) : allowsBuiltinTool(policy, tool),
  );
  const settingSources: ('project' | 'user' | 'local')[] =
    policy.tools?.length === 0 ? [] : shellFree ? ['user'] : ['project', 'user', 'local'];
  return {
    ...(policy.tools ? { tools: [...policy.tools] } : {}),
    allowedTools,
    disallowedTools: [...disallowedTools, ...policy.withheldTools],
    mcpServers,
    ...(strictMcp ? { strictMcpConfig: true as const } : {}),
    settingSources,
    settings: shellFree ? { disableSkillShellExecution: true as const } : {},
    ...(allowedMcpPrefixes ? { allowedMcpPrefixes } : {}),
    // The pinned CLI reads this switch beside its disableClaudeAiConnectors setting.
    env: strictMcp ? { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } : {},
  };
}

// MCP server names are sanitized by the SDK when forming tool prefixes:
// any character outside [A-Za-z0-9_-] becomes '_'. Mirror that here so our
// allowlist patterns match what the SDK actually exposes.
export function mcpToolPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
}

export function mcpAllowPattern(serverName: string): string {
  return `${mcpToolPrefix(serverName)}*`;
}

/** Claude Code's built-in plugin for authoring mods to its own interface, which a headless agent has no use for. */
export const BUILTIN_PLUGIN_AUTHORING = 'plugin-authoring@builtin';

export interface ClaudePolicySettings {
  syncClaudeAiSkills: false;
  syncClaudeAiPlugins: false;
  disableBundledSkills: true;
  skillOverrides: { design: 'off'; doctor: 'off' };
  enabledPlugins: { [BUILTIN_PLUGIN_AUTHORING]: false };
}

/**
 * Claude runs unrestricted inside the container: NanoClaw's container
 * isolation and the credential gateway's allow-list are the security
 * boundary, not the SDK's own permission prompts. The disallowed builtins are policy too —
 * they are the SDK surfaces that would bypass nanoclaw's scheduling or hang
 * a headless session.
 *
 * `settings` rides the SDK's flag-level settings, which outrank the group's
 * own settings files, so it holds for every group, existing ones included.
 * Since 2.1.275 Claude Code syncs the skills and plugins enabled on the
 * signed-in claude.ai account into terminal sessions; the sync keys opt out,
 * so an agent gets the skills nanoclaw mounts, not the operator's own. For
 * the same reason the skills Claude Code ships are off: they claim
 * reminders, loops and coding chores that nanoclaw's own tools own. The
 * two bundled skills the switch spares, both typed by a user only, are
 * turned off by name: `design` (Claude Design consent, for an account that
 * has it) and `doctor` (a check of the operator's own Claude Code setup), so
 * a session advertises only the skills nanoclaw mounts. The bundled-skills
 * switch leaves plugins alone, so the built-in plugin that teaches making
 * Claude Code mods is switched off by its id; the mounted skills stay listed.
 */
export function resolveClaudeExecutionPolicy(): {
  permissionMode: 'bypassPermissions';
  allowDangerouslySkipPermissions: true;
  disallowedTools: string[];
  settings: ClaudePolicySettings;
} {
  return {
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    // A copy: the contract value is deep-frozen on registration, and the
    // exported constant must stay a plain mutable array.
    disallowedTools: [...SDK_DISALLOWED_TOOLS],
    settings: {
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
      disableBundledSkills: true,
      skillOverrides: { design: 'off', doctor: 'off' },
      enabledPlugins: { [BUILTIN_PLUGIN_AUTHORING]: false },
    },
  };
}

/**
 * Model and reasoning effort pass to the SDK verbatim; the SDK owns defaults.
 * `speed: 'fast'` maps to the SDK's `fastMode` settings key (the `/fast`
 * toggle); `standard` keeps the SDK default. Unknown values are ignored.
 */
export function resolveClaudeInference(
  input: RuntimeInferenceInput,
  _environment: NodeJS.ProcessEnv,
): { model?: string; effort?: string; settings?: { fastMode: boolean } } {
  return {
    model: input.model,
    effort: input.effort,
    ...(input.speed === 'fast' ? { settings: { fastMode: true } } : {}),
  };
}

/**
 * The SDK's stdio server config has no cwd field, so stdio servers with a
 * cwd are wrapped through the shell shim; the allowlist gains one pattern
 * per server so the SDK's tool filter doesn't drop their namespaces.
 */
export function resolveClaudeMcpServers(
  input: Record<string, McpServerConfig>,
  _environment: NodeJS.ProcessEnv,
): { mcpServers: Record<string, McpServerConfig>; allowedTools: string[] } {
  const mcpServers = Object.fromEntries(Object.entries(input).map(([name, server]) => [name, shimCwd(server)]));
  return {
    mcpServers,
    allowedTools: [...TOOL_ALLOWLIST, ...Object.keys(mcpServers).map(mcpAllowPattern)],
  };
}

/**
 * NanoClaw owns persistent memory across providers: the session hook injects
 * the shared memory tree, and the SDK's own auto-memory stays disabled so the
 * two never diverge. The hook itself is file-carried (settings.json); this is
 * the runtime half of the same capability.
 */
export function resolveClaudeMemoryRuntime(): { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } {
  return { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
}
