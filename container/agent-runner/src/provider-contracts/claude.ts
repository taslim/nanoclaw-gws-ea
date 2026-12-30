import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { runnerCapabilities } from '../config.js';
import { WEEK_VIEW_HOOK_COMMAND } from '../week-view/hook.js';
import { OPEN_MATTERS_HOOK_COMMAND } from '../week-view/matters-hook.js';

import {
  allowsBuiltinTool,
  resolveClaudeCapabilityPolicy,
  resolveClaudeExecutionPolicy,
  resolveClaudeInference,
  resolveClaudeMcpServers,
  resolveClaudeMemoryRuntime,
} from '../providers/claude-config.js';
import { claudeConfigDirectory, newestClaudeTranscript } from '../providers/claude-history.js';

import { registerProviderContract } from '../providers/provider-registry.js';
import {
  PROVIDER_RUNTIME_CONTRACT_SEAM_VERSION,
  type ProviderRuntimeContract,
  type RuntimeMemoryHookInput,
} from './registry.js';

const provider = 'claude';
// Claude Code's own default output style. With a named style (such as Concise) Claude Code adds a style message to every
// request, and the conversation is then not read back from the prompt cache: each request writes it to the cache again.
// The concise instruction is in the agent's CLAUDE.md (container/CLAUDE.md, Communication), in the cached prefix.
const tone = { default: 'default', toSettings: (tone: string) => ({ outputStyle: tone }) };

export const claudeRuntimeContract: ProviderRuntimeContract = {
  seamVersion: PROVIDER_RUNTIME_CONTRACT_SEAM_VERSION,
  configuration: {
    // Claude's stance is fixed — the container and the credential gateway's
    // allow-list are the boundary — so it is declared as the constant it is.
    executionPolicy: { constant: resolveClaudeExecutionPolicy() },
    inference: resolveClaudeInference,
    tone,
    // The memory runtime env is likewise fixed: auto-memory stays off whatever
    // hook core registers, so it is a constant, not a function of the hook.
    memory: { constant: resolveClaudeMemoryRuntime() },
    mcpServers: resolveClaudeMcpServers,
  },
  lifecycle: { memorySessionHookRegistration: writeMemorySessionHook },
  // Pre-compact archiving and continuation rotation are provider-internal
  // (providers/claude-history.ts); core only needs the trace lookup.
  history: { readTrace: newestClaudeTranscript },
  textDelivery: 'mid-turn-complete',
  // Aliases are listed with their command, as in the host contract.
  commands: {
    formatting: 'native',
    nativeAdmin: [
      '/remote-control',
      '/rc',
      '/compact',
      '/context',
      '/cost',
      '/usage',
      '/stats',
      '/files',
      '/reset',
      '/new',
    ],
    nativeFiltered: ['/help', '/login', '/logout', '/doctor', '/checkup', '/config', '/settings', '/start'],
  },
};

registerProviderContract(provider, claudeRuntimeContract);

const HARDENED_PRE_COMPACT_COMMAND = 'bun --config=/dev/null --no-env-file /app/src/compact-instructions.ts';
/** Separate commands, because Claude Code limits each hook's output on its own. */
const MAIN_CONTEXT_HOOK_COMMANDS = [WEEK_VIEW_HOOK_COMMAND, OPEN_MATTERS_HOOK_COMMAND] as const;
const TRUSTED_SHARED_SKILLS_ROOT = '/app/skills';

/** Top-level `~/.claude` entries Claude Code loads as instructions, hooks, plugins, or agents. */
const UNTRUSTED_USER_CLAUDE_ENTRIES: ReadonlySet<string> = new Set([
  'claude.md',
  'claude.local.md',
  'rules',
  'agents',
  'commands',
  'output-styles',
  'plugins',
  'remote-settings.json',
  'settings.local.json',
  '.mcp.json',
]);

function foldName(name: string): string {
  return name.normalize('NFKC').toUpperCase().toLowerCase();
}

function hardenBunHookCommand(command: string): string {
  return command.startsWith('bun ') && !command.includes('--config=')
    ? `bun --config=/dev/null --no-env-file ${command.slice(4)}`
    : command;
}

function allHardenedForms(command: string): readonly string[] {
  const previous =
    command.startsWith('bun ') && !command.includes('--config=') ? [`bun --config=/dev/null ${command.slice(4)}`] : [];
  return [command, hardenBunHookCommand(command), ...previous];
}

// Like the host's prepareClaudeMemorySettings, never let a bad settings.json
// stop an unrestricted session. For shell-free agents, fail closed so the
// container never starts with untrusted ~/.claude settings or hooks.
function writeMemorySessionHook(hook: RuntimeMemoryHookInput): void {
  const filePath = path.join(claudeConfigDirectory(), 'settings.json');
  const capabilities = runnerCapabilities();
  const shellFree = capabilities.size > 0 && !allowsBuiltinTool(resolveClaudeCapabilityPolicy(capabilities), 'Bash');
  try {
    updateMemorySessionHook(filePath, hook);
  } catch (err) {
    console.error(`[claude] Not registering the memory hook: ${err instanceof Error ? err.message : String(err)}`);
    if (shellFree) throw err;
  }
}

export interface UpdateMemorySessionHookOptions {
  /** Override for unit tests; production always trusts only read-only `/app/skills`. */
  readonly trustedSkillRoot?: string;
}

export function updateMemorySessionHook(
  filePath: string,
  hook: RuntimeMemoryHookInput,
  options: UpdateMemorySessionHookOptions = {},
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const capabilities = runnerCapabilities();
  const shellFree = capabilities.size > 0 && !allowsBuiltinTool(resolveClaudeCapabilityPolicy(capabilities), 'Bash');

  if (shellFree) {
    writeTrustedRestrictedSettings(
      filePath,
      hook,
      capabilities.has('gws-ea-main-context'),
      options.trustedSkillRoot ?? TRUSTED_SHARED_SKILLS_ROOT,
    );
    return;
  }

  const text = readSettingsFile(filePath);
  if (text === null) return;
  const parsed: unknown = text === undefined ? {} : JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object`);

  const hooks = parsed.hooks === undefined ? {} : parsed.hooks;
  if (!isRecord(hooks)) throw new Error(`${filePath} hooks must be a JSON object`);

  const sessionStart = hooks.SessionStart === undefined ? [] : hooks.SessionStart;
  if (!Array.isArray(sessionStart)) throw new Error(`${filePath} hooks.SessionStart must be an array`);

  const memoryCommands = new Set([...allHardenedForms(hook.command), ...hook.legacyCommands]);
  const mainContextCommands = new Set(MAIN_CONTEXT_HOOK_COMMANDS.flatMap(allHardenedForms));
  const nextSessionStart = sessionStart
    .map((entry) => removeMemoryCommands(entry, new Set([...memoryCommands, ...mainContextCommands])))
    .filter((entry) => entry !== undefined);
  // A registration with no sources keeps memory off: the hook is only removed.
  if (hook.sources.length > 0) {
    nextSessionStart.push({
      matcher: hook.sources.join('|'),
      hooks: [{ type: 'command', command: hook.command, timeout: 10 }],
    });
  }

  const mainContext = capabilities.has('gws-ea-main-context');
  const promptSubmit = hooks.UserPromptSubmit ?? [];
  if (!Array.isArray(promptSubmit)) throw new Error(`${filePath} hooks.UserPromptSubmit must be an array`);
  const nextPromptSubmit = promptSubmit
    .map((entry) => removeMemoryCommands(entry, mainContextCommands))
    .filter((entry) => entry !== undefined);
  if (mainContext) {
    const commands = MAIN_CONTEXT_HOOK_COMMANDS.map((command) => ({ type: 'command', command, timeout: 10 }));
    nextSessionStart.push({ matcher: 'startup|resume|clear|compact', hooks: commands });
    nextPromptSubmit.push({ hooks: commands });
  }
  if (nextPromptSubmit.length) hooks.UserPromptSubmit = nextPromptSubmit;
  else delete hooks.UserPromptSubmit;

  if (nextSessionStart.length > 0) hooks.SessionStart = nextSessionStart;
  else delete hooks.SessionStart;
  parsed.hooks = hooks;
  // Seed user defaults; existing values and higher-priority project/local settings win.
  const settings = { ...tone.toSettings(tone.default), ...parsed };
  const next = JSON.stringify(settings, null, 2) + '\n';
  if (next !== text) replaceFile(filePath, next);
}

/**
 * Shell-free agents never inherit arbitrary keys (hooks, apiKeyHelper, env,
 * statusLine, plugins) or pre-existing user-tier customization files from
 * persistent `~/.claude`. Clean untrusted entries, synthesize only NanoClaw's
 * own runtime settings (launching Bun hooks with `--config=/dev/null` so an
 * agent-written `bunfig.toml` can never preload), and fail closed if the
 * settings file cannot be replaced cleanly.
 */
function writeTrustedRestrictedSettings(
  filePath: string,
  hook: RuntimeMemoryHookInput,
  mainContext: boolean,
  trustedSkillRoot: string,
): void {
  const configDir = path.dirname(filePath);
  sanitizeShellFreeUserDir(configDir, trustedSkillRoot);

  let existingText: string | undefined;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isDirectory()) {
      throw new Error(`${filePath} is a directory and cannot be replaced safely`);
    }
    if (stat.isFile()) {
      try {
        existingText = readSettingsFile(filePath) ?? undefined;
      } catch {
        // An unreadable existing file must not block atomic replacement.
        existingText = undefined;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const sessionStart: Array<{ matcher: string; hooks: Array<{ type: 'command'; command: string; timeout: number }> }> =
    [];
  if (hook.sources.length > 0) {
    sessionStart.push({
      matcher: hook.sources.join('|'),
      hooks: [{ type: 'command', command: hardenBunHookCommand(hook.command), timeout: 10 }],
    });
  }
  const hooks: Record<string, unknown> = {
    PreCompact: [{ hooks: [{ type: 'command', command: HARDENED_PRE_COMPACT_COMMAND }] }],
  };
  if (mainContext) {
    // Harden the main-context hooks on the shell-free path so a leftover workspace
    // bunfig.toml or .env cannot inject into hook execution. (Unrestricted main
    // takes the branch above and keeps the canonical command verbatim.)
    const commands = MAIN_CONTEXT_HOOK_COMMANDS.map((command) => ({
      type: 'command' as const,
      command: hardenBunHookCommand(command),
      timeout: 10,
    }));
    sessionStart.push({ matcher: 'startup|resume|clear|compact', hooks: commands });
    hooks.UserPromptSubmit = [{ hooks: commands }];
  }
  if (sessionStart.length > 0) hooks.SessionStart = sessionStart;
  const settings = {
    ...tone.toSettings(tone.default),
    autoMemoryEnabled: false,
    env: {
      CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    },
    hooks,
  };
  const next = JSON.stringify(settings, null, 2) + '\n';
  if (next !== existingText) replaceFile(filePath, next);
}

/**
 * Remove pre-existing user-tier customization surfaces under `~/.claude` and
 * any skill entry that is not a symlink to a single child under the read-only
 * shared skills root (`/app/skills`). Fails closed if cleanup cannot complete.
 */
function sanitizeShellFreeUserDir(configDir: string, trustedSkillRoot: string): void {
  const normalizedSkillRoot = path.resolve(trustedSkillRoot);
  for (const name of fs.readdirSync(configDir)) {
    const folded = foldName(name);
    const fullPath = path.join(configDir, name);
    if (UNTRUSTED_USER_CLAUDE_ENTRIES.has(folded)) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      continue;
    }
    if (folded !== 'skills') continue;
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      continue;
    }
    for (const skillName of fs.readdirSync(fullPath)) {
      const skillPath = path.join(fullPath, skillName);
      const skillStat = fs.lstatSync(skillPath);
      if (!skillStat.isSymbolicLink()) {
        fs.rmSync(skillPath, { recursive: true, force: true });
        continue;
      }
      const target = fs.readlinkSync(skillPath);
      const expectedPrefix = `${normalizedSkillRoot}${path.sep}`;
      const resolvedTarget = path.isAbsolute(target) ? path.resolve(target) : '';
      const relative = resolvedTarget.startsWith(expectedPrefix) ? resolvedTarget.slice(expectedPrefix.length) : '';
      const isSingleTrustedChild =
        relative.length > 0 && !relative.includes(path.sep) && relative !== '.' && relative !== '..';
      if (!isSingleTrustedChild) {
        fs.rmSync(skillPath, { force: true });
      }
    }
  }
}

// settings.json lives in the group's persistent, agent-writable .claude dir,
// shared by every session of the group. Read it the way the host's
// prepareClaudeMemorySettings does: O_NOFOLLOW refuses a symlink, and
// O_NONBLOCK + the isFile check refuse a FIFO that would otherwise block
// startup forever. A refused entry is logged and left alone, as on the host,
// so the session still starts (without the memory hook).
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

/** The file's text, `undefined` when absent, or `null` when refused. */
function readSettingsFile(filePath: string): string | undefined | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EISDIR') return refuse(filePath);
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return refuse(filePath);
    return fs.readFileSync(fd, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

function refuse(filePath: string): null {
  console.error(
    `[claude] Not registering the memory hook: ${filePath} is not a regular file. Remove it so it can be recreated.`,
  );
  return null;
}

/** Write a sibling temp file and rename it over the name: never truncate in place or write through a link. */
function replaceFile(filePath: string, content: string): void {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function removeMemoryCommands(value: unknown, commands: ReadonlySet<string>): unknown {
  if (!isRecord(value) || !Array.isArray(value.hooks)) return value;
  const hooks = value.hooks.filter((hook) => {
    if (!isRecord(hook)) return true;
    return typeof hook.command !== 'string' || !commands.has(hook.command);
  });
  return hooks.length > 0 ? { ...value, hooks } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
