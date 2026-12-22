import { query as sdkQuery, type HookCallback, type PreCompactHookInput } from '@anthropic-ai/claude-agent-sdk';

import { acknowledgmentReminder } from '../acknowledge.js';
import { planningAgentsEnabled, runnerCapabilities } from '../config.js';
import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/container-state.js';
import { sessionsSealed } from '../memory/sealed.js';
import type { MemorySessionHookRegistration } from '../memory/session-hook.js';
import { createPlanningRuntime, PLANNING_AGENTS, type PlanningRuntime } from '../planning-agents.js';
import type { ResolvedRuntimeConfiguration } from '../provider-contracts/registry.js';
import { toolEnded, toolStarted, type ToolOutcome } from '../tool-log.js';
// The execution-policy, inference, MCP, and memory derivations live in
// claude-config.ts. The runtime contract (provider-contracts/claude.ts)
// declares them; core calls them and hands the results to this provider's
// constructor and registerMemorySessionHook. This module never imports the
// contract — registration is two-step so it compiles on a core without one.
import {
  allowsBuiltinTool,
  allowsMcpTool,
  resolveClaudeCapabilityPolicy,
  resolveClaudeToolOptions,
  SDK_DISALLOWED_TOOLS,
  type ClaudeCapabilityPolicy,
  type resolveClaudeExecutionPolicy,
  type resolveClaudeInference,
  type resolveClaudeMcpServers,
  type resolveClaudeMemoryRuntime,
} from './claude-config.js';
// Transcript archiving and rotation are this provider's own concern: both
// read the SDK's on-disk .jsonl, which no other provider has.
import { archiveClaudeTranscript, rotateClaudeContinuation } from './claude-history.js';
import { registerProvider } from './provider-registry.js';
import type {
  AgentProvider,
  AgentQuery,
  ProviderEvent,
  ProviderFailure,
  ProviderOptions,
  QueryInput,
} from './types.js';

function log(msg: string): void {
  console.error(`[claude-provider] ${msg}`);
}

export interface SdkRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  errorCode?: string;
  overageDisabledReason?: string;
}

/**
 * Map an SDK `rate_limit_event` to a provider event — or to NOTHING.
 *
 * The SDK emits this "when rate limit info changes": it is TELEMETRY, and
 * `status` is usually 'allowed' (here's your remaining headroom). We used to
 * treat every one as a terminal quota error: on a stock install that logged a
 * spurious "Rate limit (retryable: false, quota)" on perfectly healthy turns
 * (#3016), and any consumer acting on the classification aborted those turns
 * outright. **Only 'rejected' is an actual block.**
 *
 * When it IS rejected the SDK tells us WHY, so we distinguish properly instead
 * of guessing: `errorCode: 'credits_required'` / `overageDisabledReason:
 * 'out_of_credits'` means genuinely out of credits (billing); anything else is a
 * transient window limit that resets (`resetsAt`, `rateLimitType`).
 *
 * Returns null when the event is informational (do not disturb the turn).
 */
export function classifyRateLimitEvent(
  info: SdkRateLimitInfo | undefined,
): { message: string; classification: 'rate_limit' | 'quota' } | null {
  if (info?.status !== 'rejected') return null;
  const outOfCredits = info.errorCode === 'credits_required' || info.overageDisabledReason === 'out_of_credits';
  let detail = '';
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)) {
    const ms = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
    detail = ` (resets ${new Date(ms).toISOString()})`;
  }
  const window = info.rateLimitType ? ` [${info.rateLimitType}]` : '';
  return {
    message: `${outOfCredits ? 'Out of credits' : 'Rate limit'}${window}${detail}`,
    classification: outOfCredits ? 'quota' : 'rate_limit',
  };
}

export { SDK_DISALLOWED_TOOLS, TOOL_ALLOWLIST } from './claude-config.js';

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

/**
 * Push-based async iterable for streaming user messages to the Claude SDK.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

/** The nanoclaw tools that put something in front of a person. */
const SUBAGENT_DENIED_TOOLS: ReadonlySet<string> = new Set(
  ['send_message', 'send_file', 'edit_message', 'add_reaction', 'send_card', 'ask_user_question'].map(
    (name) => `mcp__nanoclaw__${name}`,
  ),
);

function allowsTool(policy: ClaudeCapabilityPolicy, toolName: string): boolean {
  return toolName.startsWith('mcp__') ? allowsMcpTool(policy, toolName) : allowsBuiltinTool(policy, toolName);
}

/** Calls already in the tool log, until the batch they belong to ends. */
const loggedCalls = new Set<string>();

function logCall(call: { tool_use_id: string; tool_name: string }, outcome: ToolOutcome): void {
  toolEnded(call.tool_use_id, call.tool_name, outcome);
  loggedCalls.add(call.tool_use_id);
}

/**
 * PreToolUse hook factory — the one place every tool deny is decided, built
 * per provider because the group's capabilities shape it:
 *   - a built-in that NanoClaw replaces (SDK_DISALLOWED_TOOLS) is blocked if
 *     it slips through, instead of letting the agent hang;
 *   - a tool outside the group's capabilities is denied: a built-in no held
 *     key grants, or an MCP server other than NanoClaw's own without
 *     `mcp-servers` (the SDK's `tools` option does not govern MCP servers);
 *   - a subagent never puts anything in front of a person.
 * Anything allowed is recorded as in flight, with its declared timeout, so
 * the host sweep can widen its stuck tolerance while Bash runs a long script.
 */
export function createPreToolUseHook(policy: ClaudeCapabilityPolicy, planning?: PlanningRuntime): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    const planningDecision = planning?.preToolUse(input);
    if (
      planningDecision?.hookSpecificOutput?.hookEventName === 'PreToolUse' &&
      planningDecision.hookSpecificOutput.permissionDecision === 'deny'
    ) {
      logCall(input, 'denied');
      return planningDecision;
    }
    const i = input as { tool_name?: string; tool_input?: Record<string, unknown>; agent_id?: string };
    const toolName = i.tool_name ?? '';
    if (SDK_DISALLOWED_TOOLS.includes(toolName)) {
      logCall(input, 'denied');
      return {
        decision: 'block',
        stopReason: `Tool '${toolName}' is not available in this environment — use the nanoclaw equivalent.`,
      } as unknown as ReturnType<HookCallback>;
    }
    if (!allowsTool(policy, toolName)) {
      logCall(input, 'denied');
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `Tool '${toolName}' is not available to this agent. Work with the tools you have.`,
        },
      };
    }
    // The SDK sets agent_id only on calls made inside a subagent. A subagent
    // works for the agent that started it and reports back through its result;
    // only the agent itself speaks in the conversation.
    if (i.agent_id !== undefined && SUBAGENT_DENIED_TOOLS.has(toolName)) {
      logCall(input, 'denied');
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'A subagent does not message anyone. Return what you found as your result; the agent that started you decides what to send.',
        },
      };
    }
    // Bash exposes its timeout via the tool_input.timeout field (ms). Any other
    // tool: no declared timeout.
    const declaredTimeoutMs =
      toolName === 'Bash' && typeof i.tool_input?.timeout === 'number' ? (i.tool_input.timeout as number) : null;
    try {
      setContainerToolInFlight(toolName, declaredTimeoutMs);
    } catch (err) {
      log(`PreToolUse: failed to record container_state: ${err instanceof Error ? err.message : String(err)}`);
    }
    toolStarted(input.tool_use_id);
    return planningDecision ?? { continue: true };
  };
}

/** Clear in-flight tool on PostToolUse / PostToolUseFailure, and log how the call ended. */
const postToolUseHook: HookCallback = async (input) => {
  try {
    clearContainerToolInFlight();
  } catch (err) {
    log(`PostToolUse: failed to clear container_state: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (input.hook_event_name === 'PostToolUse') logCall(input, 'ok');
  if (input.hook_event_name === 'PostToolUseFailure') logCall(input, 'failed');
  return { continue: true };
};

/**
 * Claude Code turns away a call to an unknown or withheld tool, or one with
 * invalid input, before any other hook runs, so only its batch reports it.
 */
function createRejectedCallsHook(policy: ClaudeCapabilityPolicy): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolBatch') return { continue: true };
    for (const call of input.tool_calls) {
      if (!loggedCalls.has(call.tool_use_id)) {
        const offered = !SDK_DISALLOWED_TOOLS.includes(call.tool_name) && allowsTool(policy, call.tool_name);
        logCall(call, offered ? 'failed' : 'denied');
      }
      loggedCalls.delete(call.tool_use_id);
    }
    return { continue: true };
  };
}

/**
 * After each batch of tool calls, the reminder to acknowledge a person left
 * waiting (acknowledge.ts). A subagent speaks to no one, so it gets none.
 */
const acknowledgeHook: HookCallback = async (input) => {
  const reminder = input.agent_id === undefined ? acknowledgmentReminder() : undefined;
  return reminder === undefined
    ? { continue: true }
    : { hookSpecificOutput: { hookEventName: 'PostToolBatch', additionalContext: reminder } };
};

/** Minimum spacing between `activity` frames derived from streaming deltas. */
const STREAM_ACTIVITY_INTERVAL_MS = 1000;

// The notices are written for a terminal user; a chat user can't act on them
// and must never be invited to paste a key.
const OWNER_FIX_HINT =
  "Whoever runs this NanoClaw needs to fix this outside the chat. Please don't send keys or passwords here.";

/**
 * The Claude CLI's own fixed failure notices (exact strings), safe to show in
 * a channel, the hint added to each, and the cause each names.
 */
const SDK_NOTICES = new Map<string, { hint: string; failure?: ProviderFailure }>([
  ['Not logged in · Please run /login', { hint: OWNER_FIX_HINT, failure: 'credentials' }],
  ['Invalid API key · Fix external API key', { hint: OWNER_FIX_HINT, failure: 'credentials' }],
  ['Invalid auth token · Fix external auth token', { hint: OWNER_FIX_HINT, failure: 'credentials' }],
  ['Credit balance is too low', { hint: OWNER_FIX_HINT, failure: 'billing' }],
  ['Prompt is too long', { hint: 'This conversation got too long. An admin can send /clear to start a new one.' }],
]);

/**
 * A billing failure the SDK reports in `errors[]` rather than as a fixed
 * notice: `<status> billing_error: <message>`, the API's own error type.
 */
const BILLING_ERROR_ENTRY = /^\d{3} billing_error:/u;
const REVOKED_OAUTH_NOTICE =
  'Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.';

/** Claude Code deletes transcripts after 30 days by default; a sealed session remembers nothing else. */
const SEALED_TRANSCRIPT_DAYS = 3650;

/** The real clock for archive names and rotation stamps; tests hand the history functions a fixed one. */
const REAL_CLOCK = { now: () => Date.now() };

// The PreCompact hook is provider-originated: the SDK raises it from inside
// the query, and the archive it triggers reads the SDK's own transcript.
function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input) => {
    const preCompact = input as PreCompactHookInput;
    archiveClaudeTranscript(
      {
        transcriptPath: preCompact.transcript_path,
        sessionId: preCompact.session_id,
        assistantName,
        log,
      },
      REAL_CLOCK,
    );
    return {};
  };
}

// ── Provider ──

/**
 * Claude Code auto-compacts context at this window (tokens). Kept here so
 * the generic bootstrap doesn't need to know about Claude-specific env vars.
 *
 * Operator override: set CLAUDE_CODE_AUTO_COMPACT_WINDOW in the host env or
 * `.env`; the host-side claude provider (src/providers/claude.ts) passes it
 * into the container. Useful with a 1M-context model variant.
 */
const CLAUDE_CODE_AUTO_COMPACT_WINDOW = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '165000';

/**
 * Stale-session detection. Matches Claude Code's error text when a
 * resumed session can't be found — missing transcript .jsonl, unknown
 * session ID, etc.
 */
const STALE_SESSION_RE = /no conversation found|ENOENT.*\.jsonl|session.*not found/i;

export class ClaudeProvider implements AgentProvider {
  private assistantName?: string;
  private mcp: ReturnType<typeof resolveClaudeMcpServers>;
  private inference: ReturnType<typeof resolveClaudeInference>;
  private executionPolicy: ReturnType<typeof resolveClaudeExecutionPolicy>;
  private env: Record<string, string | undefined>;
  private additionalDirectories?: string[];
  private memorySessionHook?: MemorySessionHookRegistration;
  private capabilities: ClaudeCapabilityPolicy;
  private preToolUseHook: HookCallback;
  /** A sealed session keeps its own transcript and archives none into the group's conversations/ (memory/sealed.ts). */
  private sealed: boolean;

  /**
   * `configuration` is the contract's configuration as resolved by core
   * (createProvider): execution policy, inference, and MCP servers. This
   * provider does not call the resolves itself.
   */
  constructor(options: ProviderOptions, configuration: ResolvedRuntimeConfiguration) {
    this.assistantName = options.assistantName;
    this.mcp = configuration.mcpServers as ReturnType<typeof resolveClaudeMcpServers>;
    this.additionalDirectories = options.additionalDirectories;
    this.inference = configuration.inference as ReturnType<typeof resolveClaudeInference>;
    this.executionPolicy = configuration.executionPolicy as ReturnType<typeof resolveClaudeExecutionPolicy>;
    this.env = {
      ...(options.env ?? {}),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    };
    // The group's capabilities, as the host resolved them into container.json.
    // Fixed for the life of the container, so the policy and hook are built once.
    this.capabilities = resolveClaudeCapabilityPolicy(runnerCapabilities());
    this.preToolUseHook = createPreToolUseHook(this.capabilities);
    this.sealed = sessionsSealed(runnerCapabilities());
  }

  /**
   * `memory` is the contract's resolved memory capability (the runtime env
   * that keeps the SDK's own auto-memory off). Core registers the hook before
   * any query, so the SDK sees the same env it always did.
   */
  registerMemorySessionHook(hook: MemorySessionHookRegistration, memory?: unknown): void {
    this.memorySessionHook = hook;
    this.env = {
      ...this.env,
      ...((memory as ReturnType<typeof resolveClaudeMemoryRuntime> | undefined) ?? {}),
    };
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_SESSION_RE.test(msg);
  }

  /**
   * Pre-resume maintenance: drop a transcript too large or too old to
   * cold-resume within the host's idle ceiling (see claude-history.ts).
   */
  maybeRotateContinuation(continuation: string, _cwd: string): string | null {
    return rotateClaudeContinuation(
      { continuation, assistantName: this.assistantName, sealed: this.sealed, log },
      REAL_CLOCK,
    );
  }

  query(input: QueryInput): AgentQuery {
    if (!this.memorySessionHook) throw new Error('Claude memory session hook was not registered');
    const stream = new MessageStream();
    stream.push(input.prompt);

    const instructions = input.systemContext?.instructions;
    const toolOptions = resolveClaudeToolOptions(this.capabilities, this.mcp, this.executionPolicy.disallowedTools);
    const planning = planningAgentsEnabled(runnerCapabilities()) ? createPlanningRuntime(input.cwd) : undefined;

    const sdkResult = sdkQuery({
      prompt: stream,
      options: {
        cwd: input.cwd,
        additionalDirectories: this.additionalDirectories,
        resume: input.continuation,
        pathToClaudeCodeExecutable: '/pnpm/claude',
        // The append (agent name + destinations) is rebuilt at every container
        // start. Left to the SDK default, Claude Code records the prompt on a
        // session's first request and resends that record on every resume, so
        // a resumed agent would keep its old name and destination list until
        // compaction. snapshot: false renders it fresh each time.
        systemPrompt: instructions
          ? { type: 'preset' as const, preset: 'claude_code' as const, append: instructions, snapshot: false }
          : undefined,
        ...(toolOptions.tools ? { tools: toolOptions.tools } : {}),
        allowedTools: toolOptions.allowedTools,
        disallowedTools: toolOptions.disallowedTools,
        // The SDK emits `assistant` only per completed content block, so a long
        // block is silent and the host sweep kills the container mid-generation.
        // Streaming deltas are the liveness signal for that window; translateEvents
        // turns them into throttled `activity` and nothing else.
        includePartialMessages: true,
        env: { ...this.env, ...toolOptions.env },
        model: this.inference.model,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        effort: this.inference.effort as any,
        permissionMode: this.executionPolicy.permissionMode,
        allowDangerouslySkipPermissions: this.executionPolicy.allowDangerouslySkipPermissions,
        settingSources: ['project', 'user', 'local'],
        // Flag-level settings: `fastMode` only when the install turns it on,
        // then the execution policy's fixed keys, spread last so per-group
        // input can never override them. Both are Settings members rather
        // than query options, which is why they ride `settings`.
        settings: {
          ...this.inference.settings,
          ...(this.sealed ? { cleanupPeriodDays: SEALED_TRANSCRIPT_DAYS } : {}),
          ...this.executionPolicy.settings,
        },
        mcpServers: toolOptions.mcpServers,
        ...(planning ? { agents: PLANNING_AGENTS } : {}),
        ...(toolOptions.strictMcpConfig ? { strictMcpConfig: true } : {}),
        hooks: {
          PreToolUse: [
            {
              hooks: [planning ? createPreToolUseHook(this.capabilities, planning) : this.preToolUseHook],
              onFailure: 'block',
            },
          ],
          ...(planning ? { SubagentStart: [{ hooks: [planning.start] }] } : {}),
          PostToolUse: [{ hooks: [postToolUseHook] }],
          PostToolUseFailure: [{ hooks: [postToolUseHook] }],
          PostToolBatch: [{ hooks: [acknowledgeHook, createRejectedCallsHook(this.capabilities)] }],
          ...(this.sealed ? {} : { PreCompact: [{ hooks: [createPreCompactHook(this.assistantName)] }] }),
        },
      },
    });

    let aborted = false;

    async function* translateEvents(): AsyncGenerator<ProviderEvent> {
      let messageCount = 0;
      let lastStreamActivityAt = 0;
      let turnFailure: ProviderFailure | undefined;
      for await (const message of sdkResult) {
        if (aborted) return;

        // Yield activity for every SDK event so the poll loop knows the agent
        // is working. Deltas arrive per token and carry no content for us, so
        // they count at most once per second, and not as messages.
        if (message.type === 'stream_event') {
          const now = Date.now();
          if (now - lastStreamActivityAt < STREAM_ACTIVITY_INTERVAL_MS) continue;
          lastStreamActivityAt = now;
          yield { type: 'activity' };
          continue;
        }
        messageCount++;
        yield { type: 'activity' };

        if (message.type === 'system' && message.subtype === 'init') {
          yield { type: 'init', continuation: message.session_id };
        } else if (message.type === 'assistant') {
          // The SDK also streams child text; only main may turn a planning result into a delivered message.
          if (planning && typeof message.parent_tool_use_id === 'string') continue;
          // Surface each assistant message's text as it streams in. The final
          // `result` event only carries the LAST assistant text — a wrapped
          // <message> block composed between tool calls would otherwise be
          // invisible to the poll-loop and silently lost.
          //
          // ONE text event per assistant message, joining its text blocks in
          // content order ('' separator — the blocks are adjacent output).
          // Emitting per-BLOCK events would hand the poll-loop's block parser
          // fragments: a <message> block (or an <internal> span) spanning two
          // text blocks of the same assistant message would look unterminated
          // in each event, while the turn's result text — which reports the
          // final message's text as a whole — could still contain it complete.
          // Joining pins the containment premise at the granularity the
          // result reports. Blocks split across ASSISTANT MESSAGES (a tool
          // call between them) remain unparseable mid-turn by design; the
          // poll-loop's midTurnSent===0 fallback and wrap-nudge cover that.
          const content = (message as { message?: { content?: Array<{ type?: string; text?: string }> } }).message
            ?.content;
          if (Array.isArray(content)) {
            const text = content
              .filter((block) => block.type === 'text' && block.text)
              .map((block) => block.text)
              .join('');
            if (
              'is_api_error_message' in message &&
              message.is_api_error_message === true &&
              message.error === 'authentication_failed' &&
              text === REVOKED_OAUTH_NOTICE
            )
              turnFailure = 'credentials';
            if (text) yield { type: 'text', text };
          }
        } else if (message.type === 'result') {
          // `result` text exists only on subtype:"success"; error subtypes
          // (e.g. a non-retryable 403 billing_error) carry their message in
          // `errors[]` instead. Keep that actionable notice separate from
          // model output so the poll-loop can deliver it without scratchpad.
          const m = message as {
            result?: string;
            is_error?: boolean;
            errors?: string[];
            api_error_status?: number | null;
          };
          const confirmedFailure = m.api_error_status === 401 ? turnFailure : undefined;
          const isError = m.is_error === true || confirmedFailure !== undefined;
          // Some failures (e.g. an invalid API key) leave errors[] empty and put
          // the SDK's own notice in `result`. Other result text can echo upstream
          // bodies, so only exact fixed notices are reused; the rest stay generic.
          const candidate = isError && !m.errors?.length ? (m.result?.trim() ?? '') : '';
          // Notice first, hint on its own line: setup's ping shows only the first line.
          const notice = SDK_NOTICES.get(candidate);
          const resultAsError = notice ? `${candidate}\n${notice.hint}` : '';
          const failure: ProviderFailure | undefined =
            confirmedFailure ??
            notice?.failure ??
            (isError && m.errors?.some((entry) => BILLING_ERROR_ENTRY.test(entry.trim())) ? 'billing' : undefined);
          turnFailure = undefined;
          yield {
            type: 'result',
            text: resultAsError ? null : (m.result ?? null),
            isError,
            error: m.errors?.length ? m.errors.join('\n') : resultAsError || undefined,
            ...(failure ? { failure } : {}),
          };
        } else if (message.type === 'system' && (message as { subtype?: string }).subtype === 'api_retry') {
          yield { type: 'error', message: 'API retry', retryable: true };
        } else if (message.type === 'rate_limit_event') {
          // The SDK emits this "when rate limit info CHANGES" — it is telemetry,
          // not necessarily an error. `rate_limit_info.status` is usually
          // 'allowed' (here's your remaining headroom). Treating every one of
          // these as a terminal quota error logged a spurious rate-limit line
          // on healthy turns (#3016) — and aborted them outright wherever the
          // classification is acted on. ONLY 'rejected' is an actual block.
          //
          // When it IS rejected the SDK tells us WHY, so we can finally
          // distinguish the two cases properly instead of guessing:
          //   errorCode 'credits_required' / overageDisabledReason
          //   'out_of_credits'  → genuinely out of credits (billing)
          //   otherwise         → a transient window limit that resets.
          const info = (message as { rate_limit_info?: SdkRateLimitInfo }).rate_limit_info;
          const blocked = classifyRateLimitEvent(info);
          if (!blocked) {
            // Informational ('allowed' / 'allowed_warning') — never kill the turn.
            if (info?.status === 'allowed_warning') {
              log(
                `rate-limit warning: ${info.rateLimitType ?? 'window'} at ${
                  info.utilization != null ? `${Math.round(info.utilization * 100)}%` : 'high'
                } utilization`,
              );
            }
          } else {
            yield { type: 'error', message: blocked.message, retryable: false, classification: blocked.classification };
          }
        } else if (message.type === 'system' && (message as { subtype?: string }).subtype === 'compact_boundary') {
          const meta = (message as { compact_metadata?: { pre_tokens?: number } }).compact_metadata;
          const detail = meta?.pre_tokens ? ` (${meta.pre_tokens.toLocaleString()} tokens compacted)` : '';
          // Not a `result`: the poll loop treats result text as the agent's turn
          // output — a synthetic "Context compacted." result has no <message>
          // block, so it triggers the "response was not delivered — please
          // re-send" nudge and the agent duplicates its previous message.
          // Compaction is bookkeeping: log it, count it as activity only.
          log(`Context compacted${detail}.`);
          yield { type: 'activity' };
        } else if (message.type === 'system' && (message as { subtype?: string }).subtype === 'task_notification') {
          const tn = message as { summary?: string };
          yield { type: 'progress', message: tn.summary || 'Task notification' };
        }
      }
      log(`Query completed after ${messageCount} SDK messages`);
    }

    return {
      push: (msg) => stream.push(msg),
      end: () => stream.end(),
      events: translateEvents(),
      abort: () => {
        aborted = true;
        stream.end();
      },
    };
  }
}

// Function-form registration only; the runtime contract attaches itself from
// provider-contracts/claude.ts through the same two-step path any
// skill-installed provider uses.
registerProvider('claude', (opts, configuration) => {
  if (!configuration) {
    throw new Error('Claude provider requires its runtime contract; construct it through createProvider');
  }
  return new ClaudeProvider(opts, configuration);
});
