import fs from 'node:fs';
import { isRecord } from './state.js';

/** Claude Code replaces a longer output with a file path and a short preview, so nothing past this reaches the turn. */
export const HOOK_OUTPUT_CHARACTERS = 10_000;

export interface ContextHookEvent {
  readonly sessionId: string | undefined;
  readonly start: boolean;
  /** Startup, clear and compaction leave the session only its project document; a resume keeps its transcript. */
  readonly fresh: boolean;
}

export function readHookEvent(): ContextHookEvent | undefined {
  const raw: unknown = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!isRecord(raw) || (raw.hook_event_name !== 'SessionStart' && raw.hook_event_name !== 'UserPromptSubmit'))
    return undefined;
  const start = raw.hook_event_name === 'SessionStart';
  return {
    sessionId: typeof raw.session_id === 'string' && raw.session_id ? raw.session_id : undefined,
    start,
    fresh: start && raw.source !== 'resume',
  };
}

export function writeOutput(text: string): void {
  const bytes = Buffer.from(`${text}\n`);
  for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(1, bytes, offset);
}

/** Context availability must never block a turn. */
export function runContextHook(run: () => void): void {
  try {
    run();
  } catch {
    // The turn goes on without it.
  }
  process.exitCode = 0;
}
