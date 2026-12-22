/**
 * Reads the order, outcome and duration of a session's tool calls. The runner writes them to the session's workspace
 * (`container/agent-runner/src/tool-log.ts`), which the agent can write to as well, so nothing in the file is trusted.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { DiagnosticsCatalog } from './catalog.js';
import { UNLISTED } from './record.js';

const FILES = ['.tool-log.previous.jsonl', '.tool-log.jsonl'] as const;
const MAX_BYTES = 1024 * 1024;

const OUTCOMES = ['ok', 'failed', 'denied'] as const;
export type ToolOutcome = (typeof OUTCOMES)[number];

export interface ToolCall {
  /** When the call started. ISO, UTC. */
  readonly time: string;
  readonly tool: string;
  readonly outcome: ToolOutcome;
  readonly durationMs: number;
}

export interface ToolLog {
  /** By start time. */
  readonly calls: readonly ToolCall[];
  /** Lines that are not a tool call. Without a trusted time they have no place among the calls. */
  readonly malformed: number;
}

/** A provider's own tools, which no NanoClaw source defines, and the one name every connected app's tools share. */
const PROVIDER_TOOLS: ReadonlySet<string> = new Set([
  'connected-app',
  // Claude, including the tools NanoClaw withholds: an agent can still try one.
  'Agent',
  'AskUserQuestion',
  'Bash',
  'CronCreate',
  'CronDelete',
  'CronList',
  'DesignSync',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'ListAgents',
  'Monitor',
  'NotebookEdit',
  'PushNotification',
  'Read',
  'RemoteTrigger',
  'ReportFindings',
  'ScheduleWakeup',
  'SendMessage',
  'Skill',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskStop',
  'TaskUpdate',
  'TeamCreate',
  'TeamDelete',
  'TodoWrite',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
  // Codex.
  'collabAgentToolCall',
  'commandExecution',
  'dynamicToolCall',
  'fileChange',
  'imageGeneration',
  'imageView',
  'sleep',
  'webSearch',
]);

function isTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

function parseCall(line: string, catalog: DiagnosticsCatalog): ToolCall | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { time, tool, outcome: written, durationMs } = value as Readonly<Record<string, unknown>>;
  const outcome = OUTCOMES.find((candidate) => candidate === written);
  if (!isTime(time) || typeof tool !== 'string' || outcome === undefined) return undefined;
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return undefined;
  return { time, tool: PROVIDER_TOOLS.has(tool) || catalog.tools.has(tool) ? tool : UNLISTED, outcome, durationMs };
}

/** Undefined when there is no such file, or the agent put something else in its place. */
function readCapped(file: string): string | undefined {
  let descriptor: number;
  try {
    // O_NONBLOCK: opening a pipe nobody writes to would otherwise never return.
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error) return undefined;
    throw error;
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) return undefined;
    const content = Buffer.alloc(MAX_BYTES);
    return content.toString('utf8', 0, fs.readSync(descriptor, content, 0, MAX_BYTES, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * `sessionDirectory` is the host's side of `/workspace`. Undefined when the session has no log, as under a provider
 * that writes none.
 */
export function readToolLog(sessionDirectory: string, catalog: DiagnosticsCatalog): ToolLog | undefined {
  const contents = FILES.map((name) => readCapped(path.join(sessionDirectory, name))).filter(
    (content) => content !== undefined,
  );
  if (contents.length === 0) return undefined;
  const lines = contents.flatMap((content) => content.split('\n')).filter((line) => line !== '');
  const calls = lines.map((line) => parseCall(line, catalog)).filter((call) => call !== undefined);
  return {
    calls: calls.sort((left, right) => (left.time < right.time ? -1 : Number(left.time > right.time))),
    malformed: lines.length - calls.length,
  };
}
