/**
 * The order, outcome and duration of the session's tool calls, for an operator who may not read its transcript. The
 * host reads the file with `src/diagnostics/tool-log.ts`, which shares its names, fields and cap.
 */
import fs from 'node:fs';
import path from 'node:path';

import { heartbeatPath } from './heartbeat.js';

const MAX_BYTES = 1024 * 1024;
const OWN_SERVER = 'mcp__nanoclaw__';

export type ToolOutcome = 'ok' | 'failed' | 'denied';

/** Start times by the provider's tool-use id, which is never written. */
const running = new Map<string, number>();

/** Another server's name, or its tool's, can reveal what the principal uses. */
function loggedName(tool: string): string {
  if (tool.startsWith(OWN_SERVER)) return tool.slice(OWN_SERVER.length);
  return tool.startsWith('mcp__') ? 'connected-app' : tool;
}

function append(line: string): void {
  const directory = path.dirname(heartbeatPath());
  const file = path.join(directory, '.tool-log.jsonl');
  try {
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size + Buffer.byteLength(line) > MAX_BYTES) {
      fs.renameSync(file, path.join(directory, '.tool-log.previous.jsonl'));
    }
    fs.appendFileSync(file, line);
  } catch {
    // A tool call must not fail because its record could not be written.
  }
}

export function toolStarted(id: string): void {
  running.set(id, Date.now());
}

/** A call that never started took no time. */
export function toolEnded(id: string, tool: string, outcome: ToolOutcome): void {
  const now = Date.now();
  const startedAt = running.get(id) ?? now;
  running.delete(id);
  const time = new Date(startedAt).toISOString();
  // The clock may be set back during a call, and the host takes no line with a negative duration.
  const durationMs = Math.max(0, now - startedAt);
  append(`${JSON.stringify({ time, tool: loggedName(tool), outcome, durationMs })}\n`);
}
