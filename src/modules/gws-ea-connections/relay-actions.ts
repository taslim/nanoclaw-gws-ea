import { setTimeout as delay } from 'node:timers/promises';

import {
  ActionRefusal,
  answeredGuard,
  forbidden,
  invalidArgs,
  requestIdOf,
  writeActionResponse,
} from '../../cli/delivery-action.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { getSession } from '../../db/sessions.js';
import type { GuardedDeliveryHandler } from '../../delivery-guard.js';
import { registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { clearOutbox, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { requireActiveJobGrantForSession } from '../gws-ea-chat-agents/job-app-grants.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { APP_SERVER_PREFIX } from './apply.js';
import { getAppRelay, RELAY_SHUTDOWN_WAIT_MS, type AppRelay } from './relay.js';
import { ConnectionsStoreError, getConnectionsStore, type ConnectionsStore } from './store.js';

export const APP_RELAY_ACTION = 'app_relay';

const RELAY_OPS = new Set(['initialize', 'tools/list', 'tools/call']);
const SUMMARY_MAX = 500;

export const appRelayGuard = defineGuardedAction({
  action: 'gws_ea_connections.app_relay',
  async decide({ actor, payload }) {
    if (actor.kind !== 'agent') {
      return DENY('Only main or an approved job agent may reach connected principal apps through the host relay.');
    }
    if (actor.agentGroupId === (await readMainAgentGroupId())) {
      return ALLOW('Main reaches its connected principal apps through the host relay.');
    }
    if (actor.sessionId === undefined) {
      return DENY('Only a live serving job session may reach a granted app through the host relay.');
    }
    const serverKey = isRecord(payload) && typeof payload.serverKey === 'string' ? payload.serverKey : undefined;
    if (!serverKey || !serverKey.startsWith(APP_SERVER_PREFIX)) {
      return DENY('Only main or an approved job agent may reach connected principal apps through the host relay.');
    }
    const session = await getSession(actor.sessionId);
    if (!session || session.agent_group_id !== actor.agentGroupId) {
      return DENY('This is not a live serving job session.');
    }
    try {
      await requireActiveJobGrantForSession(session, serverKey);
      return ALLOW('Live job agent with an active principal-approved app grant.');
    } catch (error) {
      if (error instanceof ActionRefusal) {
        return DENY('Only main or an approved job agent may reach connected principal apps through the host relay.');
      }
      throw error;
    }
  },
});

export interface RelayActionDependencies {
  readonly relay: () => Promise<AppRelay | undefined>;
  readonly store?: () => Promise<ConnectionsStore | undefined>;
}

type ParsedRelayRequest =
  | { readonly op: 'initialize'; readonly serverKey: string }
  | { readonly op: 'tools/list'; readonly serverKey: string }
  | {
      readonly op: 'tools/call';
      readonly serverKey: string;
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly summary?: string;
    };

function parseRelayRequest(content: Record<string, unknown>): ParsedRelayRequest {
  const op = content.op;
  if (typeof op !== 'string' || !RELAY_OPS.has(op)) {
    throw invalidArgs('op must be initialize, tools/list, or tools/call.');
  }
  const serverKey = content.serverKey;
  if (typeof serverKey !== 'string' || !serverKey.startsWith(APP_SERVER_PREFIX)) {
    throw invalidArgs('serverKey must name a principal-connected app.');
  }
  if (op === 'initialize') return { op, serverKey };
  if (op === 'tools/list') return { op, serverKey };
  const tool = content.tool;
  if (typeof tool !== 'string' || !tool.trim()) {
    throw invalidArgs('tool is required for tools/call.');
  }
  const rawArgs = content.arguments;
  if (rawArgs !== undefined && !isRecord(rawArgs)) {
    throw invalidArgs('arguments must be a JSON object.');
  }
  const cleanArgs: Record<string, unknown> = rawArgs ? { ...rawArgs } : {};
  const rawSummary = content.summary;
  if (rawSummary !== undefined && typeof rawSummary !== 'string') {
    throw invalidArgs('summary must be a string.');
  }
  const summary =
    typeof rawSummary === 'string' && rawSummary.trim() ? rawSummary.trim().slice(0, SUMMARY_MAX) : undefined;
  return {
    op: 'tools/call',
    serverKey,
    tool,
    args: cleanArgs,
    ...(summary === undefined ? {} : { summary }),
  };
}

function errorFrame(requestId: string, error: unknown): ResponseFrame {
  if (error instanceof ActionRefusal) {
    return { id: requestId, ok: false, error: { code: error.code, message: error.message } };
  }
  if (error instanceof ConnectionsStoreError) {
    const code = error.reason === 'app_not_found' ? 'forbidden' : 'handler-error';
    const message =
      error.reason === 'app_not_found' ? 'That app is not connected.' : 'Connected apps are unavailable right now.';
    return { id: requestId, ok: false, error: { code, message } };
  }
  return {
    id: requestId,
    ok: false,
    error: { code: 'handler-error', message: 'The app relay could not finish this request.' },
  };
}

const activeDeferred = new Set<Promise<void>>();

export async function drainRelayActions(waitMs = RELAY_SHUTDOWN_WAIT_MS): Promise<void> {
  if (activeDeferred.size === 0 || waitMs <= 0) return;
  const bound = new AbortController();
  await Promise.race([
    Promise.allSettled([...activeDeferred]),
    delay(waitMs, undefined, { signal: bound.signal }).catch(() => undefined),
  ]);
  bound.abort();
}

const MAX_SETTLED_FRAMES = 64;

interface SettledFrameEntry {
  readonly frame: ResponseFrame;
  readonly op: ParsedRelayRequest['op'];
  readonly jobGrantBinding?: {
    readonly serverKey: string;
    readonly grantRevision: number;
    readonly grantGeneration: number;
  };
}

export function createRelayAction(dependencies: RelayActionDependencies): GuardedDeliveryHandler {
  const inFlight = new Map<string, Promise<ResponseFrame>>();
  const settledFrames = new Map<string, SettledFrameEntry>();

  function rememberFrame(key: string, entry: SettledFrameEntry): void {
    settledFrames.delete(key);
    settledFrames.set(key, entry);
    if (settledFrames.size > MAX_SETTLED_FRAMES) {
      const oldest = settledFrames.keys().next().value;
      if (oldest !== undefined) settledFrames.delete(oldest);
    }
  }

  function withheldJobFrame(requestId: string, op: ParsedRelayRequest['op']): ResponseFrame {
    return op === 'tools/call'
      ? {
          id: requestId,
          ok: true,
          data: {
            status: 'unknown',
            text: 'Access to this app changed before the result could be returned; check before retrying.',
          },
        }
      : errorFrame(requestId, forbidden('Access to this app was revoked or changed.'));
  }

  async function currentJobGrantBinding(
    session: Session,
    serverKey: string,
  ): Promise<SettledFrameEntry['jobGrantBinding']> {
    try {
      const live = await requireActiveJobGrantForSession(session, serverKey);
      if (dependencies.store) {
        const store = await dependencies.store();
        if (!store) return undefined;
        const app = await store.byServerKey(serverKey);
        if (!app || app.status !== 'connected') return undefined;
        const liveGrant = await store.currentGrant(app.id);
        if (!liveGrant || liveGrant.generation !== live.grantGeneration) return undefined;
      }
      return { serverKey, grantRevision: live.grantRevision, grantGeneration: live.grantGeneration };
    } catch (error) {
      if (error instanceof ActionRefusal || error instanceof ConnectionsStoreError) return undefined;
      throw error;
    }
  }

  async function computeFrame(
    parsed: ParsedRelayRequest,
    session: Session,
    requestId: string,
    key: string,
  ): Promise<ResponseFrame> {
    /* eslint-disable no-catch-all/no-catch-all -- every relay request must produce one authoritative response frame */
    try {
      const isJobSession = session.agent_group_id !== (await readMainAgentGroupId());
      const beforeBinding = isJobSession ? await currentJobGrantBinding(session, parsed.serverKey) : undefined;
      let frame: ResponseFrame;
      try {
        const relay = await dependencies.relay();
        if (!relay) {
          throw forbidden('The app relay is not running.');
        }
        let data: Record<string, unknown>;
        switch (parsed.op) {
          case 'initialize':
            data = { ...(await relay.initializeApp(parsed.serverKey, session)) };
            break;
          case 'tools/list':
            data = { ...(await relay.listToolsForSession(parsed.serverKey, session)) };
            break;
          case 'tools/call':
            data = {
              ...(await relay.callTool({
                serverKey: parsed.serverKey,
                toolName: parsed.tool,
                args: parsed.args,
                ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
                session,
                requestId,
              })),
            };
            break;
        }
        frame = { id: requestId, ok: true, data };
      } catch (error) {
        if (!(error instanceof ActionRefusal) && !(error instanceof ConnectionsStoreError)) {
          log.warn('App relay request failed', {
            op: parsed.op,
            serverKey: parsed.serverKey,
            requestId,
            sessionId: session.id,
          });
        }
        frame = errorFrame(requestId, error);
      }
      if (!isJobSession) {
        rememberFrame(key, { frame, op: parsed.op });
      } else if (beforeBinding) {
        const afterBinding = await currentJobGrantBinding(session, parsed.serverKey);
        if (
          afterBinding &&
          afterBinding.grantRevision === beforeBinding.grantRevision &&
          afterBinding.grantGeneration === beforeBinding.grantGeneration
        ) {
          rememberFrame(key, { frame, op: parsed.op, jobGrantBinding: afterBinding });
        } else {
          // Keep pre-dial `unsent` outcomes intact (nothing reached the app); withhold any result that
          // may have been dispatched or carries data from before the grant/connection changed.
          const isUnsent =
            parsed.op === 'tools/call' && frame.ok && isRecord(frame.data) && frame.data.status === 'unsent';
          if (!isUnsent) {
            frame = withheldJobFrame(requestId, parsed.op);
          }
        }
      } else if (frame.ok) {
        const isUnsent = parsed.op === 'tools/call' && isRecord(frame.data) && frame.data.status === 'unsent';
        if (!isUnsent) {
          frame = withheldJobFrame(requestId, parsed.op);
        }
      }
      return frame;
    } finally {
      inFlight.delete(key);
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  return async (content, session) => {
    const requestId = requestIdOf(content);
    if (requestId === undefined) {
      log.warn('Action request without a request id: nothing to answer', {
        action: APP_RELAY_ACTION,
        sessionId: session.id,
      });
      return;
    }
    const answered = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox.hasMessage(`action-resp-${requestId}`),
    );
    const key = `${session.id}:${requestId}`;
    if (answered === true) {
      log.info('Action request already answered; not done again', {
        action: APP_RELAY_ACTION,
        requestId,
        sessionId: session.id,
      });
      clearOutbox(session.agent_group_id, session.id, requestId);
      settledFrames.delete(key);
      return;
    }
    const cached = settledFrames.get(key);
    let frame = cached?.frame;
    if (cached && session.agent_group_id !== (await readMainAgentGroupId())) {
      const serverKey = typeof content.serverKey === 'string' ? content.serverKey : undefined;
      const binding = cached.jobGrantBinding;
      const live =
        binding && serverKey === binding.serverKey ? await currentJobGrantBinding(session, serverKey) : undefined;
      if (
        !binding ||
        !live ||
        live.grantRevision !== binding.grantRevision ||
        live.grantGeneration !== binding.grantGeneration
      ) {
        settledFrames.delete(key);
        await writeActionResponse(session, requestId, APP_RELAY_ACTION, withheldJobFrame(requestId, cached.op));
        clearOutbox(session.agent_group_id, session.id, requestId);
        return;
      }
    }
    if (!frame) {
      let parsed: ParsedRelayRequest;
      try {
        parsed = parseRelayRequest(content);
      } catch (error) {
        if (error instanceof ActionRefusal) {
          log.info('Action request refused', {
            action: APP_RELAY_ACTION,
            requestId,
            sessionId: session.id,
            reason: error.message,
          });
          await writeActionResponse(session, requestId, APP_RELAY_ACTION, errorFrame(requestId, error));
          clearOutbox(session.agent_group_id, session.id, requestId);
          return;
        }
        throw error;
      }
      let task = inFlight.get(key);
      if (!task) {
        task = computeFrame(parsed, session, requestId, key);
        inFlight.set(key, task);
        const tracked: Promise<void> = task.then(
          () => undefined,
          () => undefined,
        );
        activeDeferred.add(tracked);
        void tracked.finally(() => activeDeferred.delete(tracked));
      }
      frame = await task;
    }
    await writeActionResponse(session, requestId, APP_RELAY_ACTION, frame);
    clearOutbox(session.agent_group_id, session.id, requestId);
    settledFrames.delete(key);
  };
}

export function registerRelayAction(
  dependencies: RelayActionDependencies = {
    relay: async () => getAppRelay(),
    store: () => getConnectionsStore(),
  },
): void {
  registerDeliveryAction(APP_RELAY_ACTION, createRelayAction(dependencies), answeredGuard(appRelayGuard), {
    concurrency: (content) =>
      typeof content.serverKey === 'string' && content.serverKey.startsWith(APP_SERVER_PREFIX)
        ? `app:${content.serverKey}`
        : 'serial',
  });
}
