/**
 * NanoClaw Agent Runner v2
 *
 * Runs inside a container. All message IO goes through the registered mailbox.
 *
 * Config is read from /workspace/agent/container.json (mounted RO).
 * Only TZ and gateway networking vars come from env.
 *
 * Mount structure:
 *   /workspace/
 *     mailbox state     ← selected implementation
 *     .heartbeat        ← container touches for liveness detection
 *     outbox/           ← outbound files
 *     agent/            ← agent group folder (CLAUDE.md, container.json, working files)
 *       CLAUDE.md       ← composed project document (RO nested mount)
 *       container.json  ← per-group config (RO nested mount)
 *   /app/src/           ← shared agent-runner source (RO)
 *   /app/skills/        ← shared skills (RO)
 *   /home/node/.claude/ ← Claude SDK state + skill symlinks (RW)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { runBrowserJudgeLoop } from './browser-judge.js';
import { trustGatewayCaForChromium } from './browser-trust.js';
import { loadConfig } from './config.js';
import { buildSystemPromptAddendum } from './destinations.js';
import { getTaskSeriesId } from './db/session-routing.js';
import { prepareSessionMemory, sessionsSealed } from './memory/sealed.js';
// Module barrel — loads registration modules, including the singular mailbox slot.
import './modules/index.js';
import { getAgentMailbox, readMailboxContext } from './mailbox/index.js';
// Providers barrel — each enabled provider self-registers on import.
// Provider skills append imports to providers/index.ts.
import './providers/index.js';
// Provider-contracts barrel — each provider's runtime contract attaches to its
// registration on import. Provider skills append imports to
// provider-contracts/index.ts alongside the providers barrel line.
import './provider-contracts/index.js';
import { createProvider } from './providers/factory.js';
import { getProviderRuntimeContract, requireProviderName } from './providers/provider-registry.js';
import { resolvePluginServer } from './plugin-mcp.js';
import { registerProviderMemorySessionHook } from './provider-contracts/realize.js';
import { allowsBuiltinTool, resolveClaudeCapabilityPolicy } from './providers/claude-config.js';
import type { McpServerConfig } from './providers/types.js';
import { runPollLoop } from './poll-loop.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

const CWD = '/workspace/agent';

async function main(): Promise<void> {
  const config = loadConfig();
  const providerName = requireProviderName(config.provider);
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());

  log(`Starting v2 agent-runner (provider: ${providerName})`);

  if (config.capabilities.has('browser-judge')) {
    try {
      await runBrowserJudgeLoop({
        cwd: CWD,
        model: config.model,
        env: { ...process.env },
      });
    } finally {
      await mailbox.stop();
    }
    return;
  }

  // Every provider shares one persistent memory tree. Legacy imports are an
  // operator-run migration and never happen in this normal startup path. A
  // sealed session (one whose group lacks conversation-context) keeps no
  // group memory and archives no conversation: see memory/sealed.ts.
  const sealed = sessionsSealed(config.capabilities);
  const memoryHook = prepareSessionMemory(sealed);

  // The agent browser trusts only NSS, not the gateway CA env vars.
  trustGatewayCaForChromium({ log });

  // Runtime-generated system-prompt addendum: agent identity (name) plus
  // the live destinations map, worded for the delivery tools the group's
  // capabilities hold. Everything else (per-module instructions,
  // per-channel formatting) is loaded by Claude Code from
  // /workspace/agent/CLAUDE.md — one flat file the host composes per spawn
  // with every instruction source inlined, no imports. Memory is supplied
  // separately by each provider's native lifecycle hook.
  const taskId = getTaskSeriesId();
  const instructions = buildSystemPromptAddendum(
    config.assistantName || undefined,
    taskId ? { kind: 'task', taskId } : { kind: 'chat' },
    config.capabilities,
  );

  // Discover additional directories mounted at /workspace/extra/*
  const additionalDirectories: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        additionalDirectories.push(fullPath);
      }
    }
    if (additionalDirectories.length > 0) {
      log(`Additional directories: ${additionalDirectories.join(', ')}`);
    }
  }

  // MCP server path — bun runs TS directly; no tsc build step in-image.
  // Launch from read-only /app with --config=/dev/null so an agent-written
  // bunfig.toml in /workspace/agent can never preload into the trusted server.
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'mcp-tools', 'index.ts');
  const shellFree = !allowsBuiltinTool(resolveClaudeCapabilityPolicy(config.capabilities), 'Bash');

  // Build MCP servers config: nanoclaw built-in + any from container.json
  const mcpServers: Record<string, McpServerConfig> = {
    nanoclaw: {
      command: 'bun',
      args: ['--config=/dev/null', '--no-env-file', 'run', mcpServerPath],
      cwd: '/app',
      env: {},
    },
  };

  for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
    // Plugin-shipped servers get ${PLUGIN_ROOT}/${PLUGIN_DATA} expansion and
    // the two injected env vars; everything else passes through untouched.
    // Shell-free stdio servers without an explicit cwd start in read-only /app
    // so they cannot import agent-written files from /workspace/agent.
    const resolved = resolvePluginServer(serverConfig);
    mcpServers[name] = shellFree && resolved.type !== 'http' && !resolved.cwd ? { ...resolved, cwd: '/app' } : resolved;
    log(
      serverConfig.type === 'http'
        ? `Additional MCP server: ${name} (HTTP)`
        : `Additional MCP server: ${name} (${serverConfig.command})`,
    );
  }

  const provider = createProvider(providerName, {
    assistantName: config.assistantName || undefined,
    mcpServers,
    env: { ...process.env },
    additionalDirectories: additionalDirectories.length > 0 ? additionalDirectories : undefined,
    model: config.model,
    effort: config.effort,
    speed: config.speed,
  });
  registerProviderMemorySessionHook(providerName, provider, memoryHook);
  // A provider that persists each exchange into the group's conversations/
  // archives nothing for a sealed session.
  if (sealed) delete provider.onExchangeComplete;

  try {
    await runPollLoop({
      provider,
      providerContract: getProviderRuntimeContract(providerName),
      providerName,
      cwd: CWD,
      systemContext: { instructions },
    });
  } finally {
    await mailbox.stop();
  }
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
