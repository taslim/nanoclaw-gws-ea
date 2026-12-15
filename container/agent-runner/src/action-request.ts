/**
 * A typed request to the host, answered with an `action_response` (the
 * host's `writeActionResponse` in src/cli/delivery-action.ts).
 *
 * The request is a `system` message in the outbound mailbox whose
 * `requestId` is the id of that same message, so the host keys its side
 * effects on it and a replayed delivery returns the first answer. The tool
 * then polls the inbound mailbox for the answer, which the host files under
 * an id made from the `requestId`, and marks it completed. An answer that
 * comes after the tool stopped waiting stays in the mailbox, unseen by the
 * poll loop, and `request_status` reads it, as often as asked.
 *
 * A request that sends a message is marked as one, so the poll loop counts
 * its success as the turn's reply (`deliveredByRequest`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { getMessageIn, markCompleted } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';
import type { McpToolDefinition } from './mcp-tools/types.js';

/** The host's answer: mirrors `ResponseFrame` in src/cli/frame.ts. */
export type ActionResponseFrame =
  | { readonly id: string; readonly ok: true; readonly data: unknown }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
      };
    };

export type ActionRequestResult =
  | { readonly status: 'answered'; readonly frame: ActionResponseFrame }
  /** No answer yet: the request may still go through, and `requestId` finds its answer later (`readAnswer`). */
  | { readonly status: 'timeout'; readonly requestId: string }
  /** Sent, then the wait was cancelled: the request may still go through. */
  | { readonly status: 'cancelled' }
  /** Never written to the outbox, so the host will never see it or answer it. */
  | { readonly status: 'not-sent'; readonly reason: string };

export interface ActionRequestOptions {
  readonly timeoutMs: number;
  /** The request sends a message when the host answers it ok (`deliveredByRequest`). */
  readonly delivers?: boolean;
  /** Optional fixed poll interval override; omitted uses adaptive backoff (10 -> 20 -> 40 -> 50 ms, 250 ms after 10 s). */
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  /**
   * The request's id, when the caller staged something under it first, such
   * as files in the outbox (`newRequestId`); a new one otherwise.
   */
  readonly requestId?: string;
}

/** Stateless adaptive PK-lookup poll delay for action_response waits. */
export function adaptivePollDelayMs(elapsedMs: number): number {
  if (elapsedMs < 20) return 10;
  if (elapsedMs < 60) return 20;
  if (elapsedMs < 140) return 40;
  if (elapsedMs < 10_000) return 50;
  return 250;
}

export function newRequestId(): string {
  return `act-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const OUTBOX = '/workspace/outbox';

/**
 * Where a request's files are staged, under its id: the host reads them from
 * there alone, and clears it once it has answered the request.
 */
export function requestOutbox(requestId: string): string {
  return path.join(OUTBOX, requestId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function frameOf(content: string, requestId: string): ActionResponseFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }
  const frame = isRecord(parsed) ? parsed.frame : undefined;
  if (isRecord(frame) && frame.ok === true) return { id: requestId, ok: true, data: frame.data };
  if (
    isRecord(frame) &&
    frame.ok === false &&
    isRecord(frame.error) &&
    typeof frame.error.code === 'string' &&
    typeof frame.error.message === 'string'
  ) {
    return {
      id: requestId,
      ok: false,
      error: {
        code: frame.error.code,
        message: frame.error.message,
        ...(isRecord(frame.error.metadata) ? { metadata: frame.error.metadata } : {}),
      },
    };
  }
  return { id: requestId, ok: false, error: { code: 'transport-error', message: "The host's answer was unreadable" } };
}

/**
 * The host's answer to one of this session's requests, once it has come; it
 * is marked completed as it is read. It is found by its id
 * (`writeActionResponse` in src/cli/delivery-action.ts), whatever its
 * status, so a second read still finds an answer the host has since filed
 * as completed. A session's mailbox holds only its own requests' answers.
 */
export function readAnswer(requestId: string): ActionResponseFrame | undefined {
  const answer = getMessageIn(`action-resp-${requestId}`);
  if (!answer) return undefined;
  markCompleted([answer.id]);
  return frameOf(answer.content, requestId);
}

/**
 * Whether an outbound row is a request that sends a message and the host
 * answered it ok: the message went out, as surely as a chat row does. Reads
 * the answer without marking it completed, so the tool that waits for it, or
 * `request_status`, still finds it.
 */
export function deliveredByRequest(row: { readonly kind: string; readonly content: string }): boolean {
  if (row.kind !== 'system') return false;
  let request: unknown;
  try {
    request = JSON.parse(row.content);
  } catch {
    return false;
  }
  if (!isRecord(request) || request.delivers !== true || typeof request.requestId !== 'string') return false;
  const answer = getMessageIn(`action-resp-${request.requestId}`);
  return answer !== undefined && frameOf(answer.content, request.requestId).ok;
}

/** The action name, request id and `delivers` mark override any same-named `fields`. */
export async function requestAction(
  action: string,
  fields: Readonly<Record<string, unknown>>,
  options: ActionRequestOptions,
): Promise<ActionRequestResult> {
  const { signal } = options;
  if (signal?.aborted) return { status: 'not-sent', reason: 'The request was cancelled before it was sent.' };
  const requestId = options.requestId ?? newRequestId();
  try {
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      // An unmarked request carries no `delivers` at all: JSON leaves out an undefined value.
      content: JSON.stringify({ ...fields, action, requestId, delivers: options.delivers === true || undefined }),
    });
  } catch (error) {
    return {
      status: 'not-sent',
      reason: `The request could not be sent: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const startedAt = Date.now();
  const deadline = startedAt + options.timeoutMs;
  for (;;) {
    if (signal?.aborted) return { status: 'cancelled' };
    const frame = readAnswer(requestId);
    if (frame) return { status: 'answered', frame };
    const now = Date.now();
    const remaining = deadline - now;
    if (remaining <= 0) return { status: 'timeout', requestId };
    const delayMs = options.pollMs ?? adaptivePollDelayMs(now - startedAt);
    try {
      await sleep(Math.min(delayMs, remaining), undefined, { signal });
    } catch (error) {
      if (signal?.aborted) return { status: 'cancelled' };
      throw error;
    }
  }
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text: `Error: ${text}` }], isError: true };
}

/** Images in a host answer travel as MCP content, never as encoded text. */
export interface ActionResponseImage {
  readonly mime_type: string;
  readonly data: string;
}

function responseImage(value: unknown): value is ActionResponseImage {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'mime_type' || key === 'data') &&
    typeof value.mime_type === 'string' &&
    /^image\/[a-z0-9][a-z0-9.+-]*$/iu.test(value.mime_type) &&
    typeof value.data === 'string' &&
    value.data.length > 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.data)
  );
}

export function answerResult(frame: ActionResponseFrame): CallToolResult {
  if (!frame.ok)
    return errorResult(
      frame.error.message +
        (frame.error.metadata ? `\n${JSON.stringify({ code: frame.error.code, metadata: frame.error.metadata })}` : ''),
    );
  let data = frame.data;
  let images: ActionResponseImage[] = [];
  if (isRecord(data) && Object.hasOwn(data, 'images')) {
    if (!Array.isArray(data.images) || !data.images.every(responseImage)) {
      return errorResult("The host's image answer was unreadable.");
    }
    images = data.images;
    const { images: _images, ...textData } = data;
    data = textData;
  }
  const message = isRecord(data) && typeof data.message === 'string' ? data.message : JSON.stringify(data);
  return {
    content: [
      { type: 'text', text: message },
      ...images.map((image) => ({ type: 'image' as const, mimeType: image.mime_type, data: image.data })),
    ],
  };
}

export interface RequestToolSpec {
  readonly name: string;
  /** The host action it sends, when not its own name. */
  readonly action?: string;
  readonly description: string;
  /** The fields the tool takes; only these are sent. */
  readonly properties: Readonly<Record<string, object>>;
  readonly required: readonly string[];
  /** Always false on the emitted schema; accepted for callers that state it explicitly. */
  readonly additionalProperties?: false;
  readonly oneOf?: readonly object[];
  /** Whether making the same call again is safe: a repeat changes nothing twice. */
  readonly repeatable: boolean;
  /** The host delivers a late answer in a message that wakes the session. */
  readonly lateAnswer?: true;
  readonly timeoutMs: number;
  /**
   * The action sends a message when the host answers it ok, so its success
   * is the turn's reply and draws no nudge to re-send one.
   */
  readonly delivers?: true;
  /**
   * The request's fields made ready under its id, such as files staged in its
   * outbox (`requestOutbox`), or why the call cannot go as asked. Runs before
   * anything is sent.
   */
  readonly prepare?: (fields: Record<string, unknown>, requestId: string) => Record<string, unknown> | string;
}

function timeoutText(requestId: string, repeatable: boolean, lateAnswer = false): string {
  if (lateAnswer) {
    return (
      `The host has not answered request ${requestId} yet, and it may still go through. ` +
      'The answer will arrive in a host message. Do not send this request again.'
    );
  }
  return (
    `The host has not answered request ${requestId} yet, and it may still go through. ` +
    (repeatable
      ? 'Check it with request_status, or make the same call again: a repeat changes nothing twice.'
      : 'Check it with request_status before you do anything else, and do not send it again.')
  );
}

/**
 * The host checks what each request means; the tool checks that required fields
 * are present and rejects unknown argument keys before preparing or sending
 * anything.
 */
export function requestTool(spec: RequestToolSpec): McpToolDefinition {
  return {
    tool: {
      name: spec.name,
      description: spec.description,
      inputSchema: {
        type: 'object',
        properties: { ...spec.properties },
        required: [...spec.required],
        additionalProperties: spec.additionalProperties ?? false,
        ...(spec.oneOf ? { oneOf: [...spec.oneOf] } : {}),
      },
    },
    async handler(args, context) {
      const missing = spec.required.find((field) => args[field] === undefined || args[field] === null);
      if (missing !== undefined) return errorResult(`${missing} is required`);
      const unexpected = Object.keys(args).filter(
        (key) => args[key] !== undefined && !Object.prototype.hasOwnProperty.call(spec.properties, key),
      );
      if (unexpected.length > 0) {
        const allowed = Object.keys(spec.properties);
        const accepted =
          allowed.length > 0 ? `Accepted parameters: ${allowed.join(', ')}.` : 'This tool takes no parameters.';
        const label = unexpected.length === 1 ? 'Unexpected parameter' : 'Unexpected parameters';
        return errorResult(`${label}: ${unexpected.join(', ')}. ${accepted}`);
      }
      const signal = context?.signal;
      if (signal?.aborted) return errorResult('The request was cancelled before the host answered.');
      const given = Object.fromEntries(
        Object.keys(spec.properties).flatMap((field) => (args[field] === undefined ? [] : [[field, args[field]]])),
      );
      const requestId = newRequestId();
      let fields: Record<string, unknown> | string;
      try {
        fields = spec.prepare ? spec.prepare(given, requestId) : given;
      } catch (error) {
        // Nothing was sent, so no answer will come to clear what was staged.
        fs.rmSync(requestOutbox(requestId), { recursive: true, force: true });
        return errorResult(
          `The request could not be made ready: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (typeof fields === 'string') return errorResult(fields);
      const result = await requestAction(spec.action ?? spec.name, fields, {
        timeoutMs: spec.timeoutMs,
        signal,
        requestId,
        delivers: spec.delivers,
      });
      switch (result.status) {
        case 'not-sent':
          // Nothing reached the host, so no answer will come to clear what was staged.
          fs.rmSync(requestOutbox(requestId), { recursive: true, force: true });
          return errorResult(result.reason);
        case 'cancelled':
          return errorResult('The request was cancelled before the host answered.');
        case 'timeout':
          return errorResult(timeoutText(result.requestId, spec.repeatable, spec.lateAnswer));
        case 'answered':
          return answerResult(result.frame);
        default: {
          const unreachable: never = result;
          throw new Error(`Unknown request result ${JSON.stringify(unreachable)}`);
        }
      }
    },
  };
}
