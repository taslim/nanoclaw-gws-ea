import {
  resolveClaudeCapabilityPolicy,
  resolveClaudeExecutionPolicy,
  resolveClaudeInference,
  resolveClaudeMcpServers,
  resolveClaudeToolOptions,
} from '../../container/agent-runner/src/providers/claude-config.js';
import type { McpServerConfig } from '../../container/agent-runner/src/providers/types.js';
import type { ScenarioComposition } from './types.js';

/** The shipped tools, model and effort; the fixture's PreToolUse hook refuses what it cannot serve. */
export function scenarioRuntime(
  composition: Pick<ScenarioComposition, 'capabilities' | 'moduleEnvironment' | 'inference'>,
  mcpServers: Record<string, McpServerConfig>,
  inherited: NodeJS.ProcessEnv,
  isolation: Readonly<Record<string, string>>,
) {
  const execution = resolveClaudeExecutionPolicy();
  const { env, settings, ...tools } = resolveClaudeToolOptions(
    resolveClaudeCapabilityPolicy(new Set(composition.capabilities)),
    resolveClaudeMcpServers(mcpServers, inherited),
    execution.disallowedTools,
  );
  const inference = resolveClaudeInference(composition.inference, inherited);
  const readsProject = tools.settingSources.includes('project');
  return {
    execution,
    // Strict MCP config and project-only settings keep the operator's own MCP servers and CLAUDE.md out of
    // the synthetic session.
    tools: { ...tools, strictMcpConfig: true as const, settingSources: readsProject ? ['project' as const] : [] },
    /** As in the provider, an agent that loads no project settings gets its composed document in the prompt. */
    documentInPrompt: !readsProject,
    inference,
    /** In the provider's order: the capability locks last, so nothing overrides them. */
    settings: { ...inference.settings, ...execution.settings, ...settings },
    env: { ...inherited, ...composition.moduleEnvironment, ...env, ...isolation },
  };
}
