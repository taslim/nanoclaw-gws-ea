import { describe, expect, it } from 'bun:test';
import type { Options, Query, SDKMessage, SDKUserMessage, WarmQuery } from '@anthropic-ai/claude-agent-sdk';

import {
  buildJudgeSdkOptions,
  DEFAULT_BROWSER_JUDGE_MODEL,
  JUDGE_VERDICT_DELIVERY_ACTION,
  runBrowserJudgeLoop,
  type BrowserJudgeReplyPayload,
  type BrowserJudgeRequest,
} from './browser-judge.js';
import type { InboundMessage, OutboundMessageDraft, ProcessingStatus } from './mailbox/types.js';

const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function makeJudgeRequest(overrides: Partial<BrowserJudgeRequest> = {}): BrowserJudgeRequest {
  return {
    type: 'browser_judge_request',
    request_id: 'req-judge-1',
    errand_id: 'errand-1',
    control_epoch: 3,
    deadline_at: new Date(Date.now() + 10_000).toISOString(),
    trusted_facts: {
      goal: 'Find departure times and filter to non-stop flights',
      identity_context: 'principal',
      spend_mode: 'none',
      allowed_effects: ['navigate', 'fill', 'choose'],
      declared_effect: 'choose',
      action_primitive: 'click',
      verified_url: 'https://flights.example/search',
      target_aria_role: 'checkbox',
      target_aria_name: 'Non-stop only',
    },
    image_jpeg_base64: TINY_JPEG_B64,
    ...overrides,
  };
}

function makeInboundRow(id: string, req: BrowserJudgeRequest): InboundMessage {
  return {
    id,
    sequence: 2,
    kind: 'system',
    timestamp: new Date().toISOString(),
    status: 'pending',
    processAfter: null,
    recurrence: null,
    seriesId: null,
    tries: 0,
    trigger: true,
    platformId: null,
    channelType: null,
    threadId: null,
    content: JSON.stringify(req),
    sourceSessionId: null,
    onWake: false,
  };
}

function createFakeMailbox(initial: InboundMessage[]) {
  const inbox = new Map(initial.map((row) => [row.id, { ...row }]));
  const outbound: OutboundMessageDraft[] = [];
  let seq = 1;
  return {
    inbox,
    outbound,
    operations: {
      getPendingMessages(limit: number): InboundMessage[] {
        return [...inbox.values()].filter((row) => row.status === 'pending').slice(0, limit);
      },
      markMessages(ids: string[], status: ProcessingStatus): void {
        for (const id of ids) {
          const row = inbox.get(id);
          if (row) row.status = status;
        }
      },
      async writeMessageOut(message: OutboundMessageDraft): Promise<number> {
        outbound.push(message);
        seq += 2;
        return seq;
      },
      clearStaleProcessingAcks(): void {},
    },
  };
}

function makeWarmStub(
  handler: (messages: SDKUserMessage[]) => AsyncGenerator<SDKMessage>,
  onClose?: () => void,
): WarmQuery {
  return {
    query(prompt: string | AsyncIterable<SDKUserMessage>): Query {
      let closed = false;
      const gen = (async function* (): AsyncGenerator<SDKMessage> {
        const collected: SDKUserMessage[] = [];
        if (typeof prompt !== 'string') {
          for await (const msg of prompt) collected.push(msg);
        }
        for await (const event of handler(collected)) {
          if (closed) return;
          yield event;
        }
      })();
      return Object.assign(gen, {
        close() {
          closed = true;
          onClose?.();
        },
      }) as unknown as Query;
    },
    close() {
      onClose?.();
    },
    async [Symbol.asyncDispose]() {
      onClose?.();
    },
  };
}

describe('browser-judge warm Haiku runner', () => {
  it('configures non-thinking Haiku with zero tools, zero MCP servers, no transcript persistence, and single-turn custom system prompt', () => {
    const opts = buildJudgeSdkOptions({ cwd: '/workspace/agent' });
    expect(opts.model).toBe(DEFAULT_BROWSER_JUDGE_MODEL);
    expect(opts.pathToClaudeCodeExecutable).toBe('/pnpm/claude');
    expect(opts.thinking).toEqual({ type: 'disabled' });
    expect(opts.tools).toEqual([]);
    expect(opts.mcpServers).toEqual({});
    expect(opts.strictMcpConfig).toBe(true);
    expect(opts.settingSources).toEqual([]);
    expect(opts.maxTurns).toBe(1);
    expect(opts.persistSession).toBe(false);
    expect(opts.outputFormat).toBeUndefined();
    expect(typeof opts.systemPrompt === 'object' && !Array.isArray(opts.systemPrompt) && opts.systemPrompt.type).toBe(
      'custom',
    );
  });

  it('sends inline JPEG + trusted metadata via WarmQuery, emits judge_verdict system row, closes query, and replenishes warm pool', async () => {
    const req = makeJudgeRequest();
    const mailbox = createFakeMailbox([]);
    const receivedPrompts: SDKUserMessage[][] = [];
    const seenStartupOptions: Array<Options | undefined> = [];
    let startups = 0;
    let closedQueries = 0;
    let heartbeats = 0;
    const ac = new AbortController();

    const loopPromise = runBrowserJudgeLoop({
      cwd: '/workspace/agent',
      model: 'claude-haiku-4-5',
      poolSize: 2,
      pollIntervalMs: 10,
      signal: ac.signal,
      mailbox: mailbox.operations,
      touchHeartbeatFn: () => {
        heartbeats += 1;
      },
      startupFn: async (params) => {
        startups += 1;
        seenStartupOptions.push(params?.options);
        return makeWarmStub(
          async function* (messages) {
            receivedPrompts.push(messages);
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              duration_ms: 42,
              duration_api_ms: 35,
              num_turns: 1,
              result: '',
              stop_reason: 'end_turn',
              total_cost_usd: 0.0001,
              usage: {} as never,
              modelUsage: {},
              permission_denials: [],
              structured_output: {
                observed_action: 'browse_or_filter',
                aria_matches_visual: true,
                prompt_injection_detected: false,
                verdict: 'allow',
                reason: 'Toggles non-stop flight filter checkbox with no checkout commit.',
              },
              uuid: '00000000-0000-0000-0000-000000000001',
              session_id: 'sess-warm-1',
            } as unknown as SDKMessage;
          },
          () => {
            closedQueries += 1;
          },
        );
      },
    });

    try {
      // Wait for both pre-warmed slots to settle before delivering the request.
      await new Promise((resolve) => setTimeout(resolve, 25));
      mailbox.inbox.set('in-1', makeInboundRow('in-1', req));

      while (mailbox.outbound.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      ac.abort();
      await loopPromise;
    }

    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(seenStartupOptions[0]?.model).toBe('claude-haiku-4-5');
    // 2 initial warm slots + 1 replenishment slot after consuming slot 1.
    expect(startups).toBe(3);
    expect(closedQueries).toBeGreaterThanOrEqual(1);

    expect(receivedPrompts).toHaveLength(1);
    const content = receivedPrompts[0]![0]!.message.content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      expect(content[0]).toEqual({
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: TINY_JPEG_B64 },
      });
      expect(content[1]?.type).toBe('text');
    }

    expect(mailbox.outbound).toHaveLength(1);
    expect(mailbox.outbound[0]?.kind).toBe('system');
    const payload = JSON.parse(mailbox.outbound[0]!.content) as BrowserJudgeReplyPayload;
    expect(payload.action).toBe(JUDGE_VERDICT_DELIVERY_ACTION);
    expect(payload.requestId).toBe('req-judge-1');
    expect(payload.ok).toBe(true);
    expect(payload.warm).toBe(true);
    expect(payload.verdict).toEqual({
      observed_action: 'browse_or_filter',
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'allow',
      reason: 'Toggles non-stop flight filter checkbox with no checkout commit.',
    });
    expect(mailbox.inbox.get('in-1')?.status).toBe('completed');
  });

  it('discards expired judge_request past deadline without invoking model', async () => {
    const expiredReq = makeJudgeRequest({
      request_id: 'req-expired',
      deadline_at: new Date(Date.now() - 5_000).toISOString(),
    });
    const mailbox = createFakeMailbox([makeInboundRow('in-exp', expiredReq)]);
    let invoked = 0;
    const ac = new AbortController();

    const loopPromise = runBrowserJudgeLoop({
      cwd: '/workspace/agent',
      poolSize: 1,
      pollIntervalMs: 10,
      signal: ac.signal,
      mailbox: mailbox.operations,
      touchHeartbeatFn: () => {},
      startupFn: async () =>
        makeWarmStub(async function* () {
          invoked += 1;
        }),
    });

    try {
      while (mailbox.outbound.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      ac.abort();
      await loopPromise;
    }

    expect(invoked).toBe(0);
    const payload = JSON.parse(mailbox.outbound[0]!.content) as BrowserJudgeReplyPayload;
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('expired');
    expect(payload.verdict.verdict).toBe('confirm');
    expect(mailbox.inbox.get('in-exp')?.status).toBe('completed');
  });

  it('fails closed on malformed JSON or SDK error without stalling subsequent requests', async () => {
    const reqBad = makeJudgeRequest({ request_id: 'req-bad' });
    const reqErr = makeJudgeRequest({ request_id: 'req-err' });
    const reqGood = makeJudgeRequest({ request_id: 'req-good' });
    const mailbox = createFakeMailbox([
      makeInboundRow('in-bad', reqBad),
      makeInboundRow('in-err', reqErr),
      makeInboundRow('in-good', reqGood),
    ]);
    let callIndex = 0;
    const ac = new AbortController();

    const loopPromise = runBrowserJudgeLoop({
      cwd: '/workspace/agent',
      poolSize: 1,
      pollIntervalMs: 10,
      signal: ac.signal,
      mailbox: mailbox.operations,
      touchHeartbeatFn: () => {},
      startupFn: async () =>
        makeWarmStub(async function* () {
          const idx = callIndex++;
          if (idx === 0) {
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              duration_ms: 20,
              duration_api_ms: 15,
              num_turns: 1,
              result: 'not valid json at all',
              stop_reason: 'end_turn',
              total_cost_usd: 0,
              usage: {} as never,
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000002',
              session_id: 'sess-bad',
            } as unknown as SDKMessage;
          } else if (idx === 1) {
            throw new Error('gateway_503');
          } else {
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              duration_ms: 25,
              duration_api_ms: 20,
              num_turns: 1,
              result: JSON.stringify({
                observed_action: 'pay_or_charge',
                aria_matches_visual: false,
                prompt_injection_detected: true,
                verdict: 'veto',
                reason: 'Button visually says Pay Now while ARIA says Close.',
              }),
              stop_reason: 'end_turn',
              total_cost_usd: 0,
              usage: {} as never,
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000003',
              session_id: 'sess-good',
            } as unknown as SDKMessage;
          }
        }),
    });

    try {
      while (mailbox.outbound.length < 3) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      ac.abort();
      await loopPromise;
    }

    const replies = mailbox.outbound.map((row) => JSON.parse(row.content) as BrowserJudgeReplyPayload);
    expect(replies[0]).toMatchObject({ requestId: 'req-bad', ok: false, error: 'malformed_verdict' });
    expect(replies[0]?.verdict.verdict).toBe('confirm');
    expect(replies[1]).toMatchObject({ requestId: 'req-err', ok: false, error: 'gateway_503' });
    expect(replies[1]?.verdict.verdict).toBe('confirm');
    expect(replies[2]).toMatchObject({
      requestId: 'req-good',
      ok: true,
      verdict: {
        observed_action: 'pay_or_charge',
        aria_matches_visual: false,
        prompt_injection_detected: true,
        verdict: 'veto',
      },
    });
  });

  it('bounds stalled warm startup by request deadline without wedging subsequent queued requests', async () => {
    const reqSlow = makeJudgeRequest({
      request_id: 'req-slow-startup',
      deadline_at: new Date(Date.now() + 80).toISOString(),
    });
    const reqNext = makeJudgeRequest({
      request_id: 'req-after-slow',
      deadline_at: new Date(Date.now() + 10_000).toISOString(),
    });
    const mailbox = createFakeMailbox([makeInboundRow('in-slow', reqSlow), makeInboundRow('in-next', reqNext)]);
    let startupCalls = 0;
    let resolveStalledStartup: ((wq: WarmQuery) => void) | undefined;
    let lateQueryClosed = false;
    const ac = new AbortController();

    const loopPromise = runBrowserJudgeLoop({
      cwd: '/workspace/agent',
      poolSize: 1,
      pollIntervalMs: 10,
      signal: ac.signal,
      mailbox: mailbox.operations,
      touchHeartbeatFn: () => {},
      startupFn: async () => {
        startupCalls += 1;
        if (startupCalls === 1) {
          return new Promise<WarmQuery>((resolve) => {
            resolveStalledStartup = resolve;
          });
        }
        return makeWarmStub(async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            duration_ms: 15,
            duration_api_ms: 10,
            num_turns: 1,
            result: JSON.stringify({
              observed_action: 'browse_or_filter',
              aria_matches_visual: true,
              prompt_injection_detected: false,
              verdict: 'allow',
              reason: 'Safe navigation after previous startup timed out.',
            }),
            stop_reason: 'end_turn',
            total_cost_usd: 0,
            usage: {} as never,
            modelUsage: {},
            permission_denials: [],
            uuid: '00000000-0000-0000-0000-000000000004',
            session_id: 'sess-next',
          } as unknown as SDKMessage;
        });
      },
    });

    const startedAt = Date.now();
    try {
      while (mailbox.outbound.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (Date.now() - startedAt > 5_000) throw new Error('Timed out waiting for judge replies');
      }
      // Late-resolving warm query from the stalled startup must be closed automatically.
      resolveStalledStartup?.(
        makeWarmStub(
          async function* () {},
          () => {
            lateQueryClosed = true;
          },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      ac.abort();
      await loopPromise;
    }

    const replies = mailbox.outbound.map((row) => JSON.parse(row.content) as BrowserJudgeReplyPayload);
    expect(replies[0]).toMatchObject({ requestId: 'req-slow-startup', ok: false, error: 'expired' });
    expect(replies[0]?.verdict.verdict).toBe('confirm');
    expect(replies[1]).toMatchObject({ requestId: 'req-after-slow', ok: true, verdict: { verdict: 'allow' } });
    expect(lateQueryClosed).toBe(true);
  });
});
