/**
 * Inbound message routing.
 *
 * Channel adapter event → resolve messaging group → sender resolver →
 * resolve/pick agent → access gate → resolve/create session → write
 * messages_in → wake container.
 *
 * Two module hooks (registered by the permissions module):
 *   - `setSenderResolver` runs BEFORE agent resolution so user rows get
 *     upserted even if the message ends up dropped by agent wiring.
 *     Without the module, userId is null and downstream code tolerates it.
 *   - `setAccessGate` runs AFTER agent resolution so policy decisions can
 *     branch on the target agent group. Without the module, access is
 *     allow-all.
 *
 * `dropped_messages` is core audit infra. Core writes rows for structural
 * drops (no agent wired, no trigger match); the access gate writes rows
 * for policy refusals.
 *
 * Reactions and quiet events take the quiet path instead (routeQuietly):
 * a side-effect-free access check, and no messaging group, drop record, or
 * approval request is ever created for them. A quiet event only reaches a
 * session that already exists.
 */
import { getChannelAdapter, getChannelDefaults } from './channels/channel-registry.js';
import { resolveThreadPolicy, resolveUnknownSenderPolicy } from './channels/channel-defaults.js';
import { gateCommand } from './command-gate.js';
import { getDeliveryAdapter } from './delivery.js';
import { getAgentGroup } from './db/agent-groups.js';
import { recordDroppedMessage } from './db/dropped-messages.js';
import { isUniqueViolation } from './db/errors.js';
import { prepareInboundContent } from './inbound-preparation.js';
import {
  createMessagingGroupIfAbsent,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from './db/messaging-groups.js';
import { findSessionForAgent } from './db/sessions.js';
import { backfillSession, fanInboundMessage } from './modules/cross-session-context/index.js';
import { canAccessAgentGroup } from './modules/permissions/access.js';
import { gatherWakeContext, takeWriteTurn } from './wake-context.js';
import { startTypingRefresh, stopTypingRefresh } from './modules/typing/index.js';
import { log } from './log.js';
import {
  effectiveSessionMode,
  findSession,
  resolveSession,
  withExistingMailboxSession,
  writeSessionMessage,
} from './session-manager.js';
import { requestWake } from './request-wake.js';
import { clearNextWakeRequiresDue, markNextWakeRequiresDue } from './wake-guard.js';
import { onHostShutdown } from './host-lifecycle.js';
import { getSession } from './db/sessions.js';
import { commandText, slashCommandName } from './slash-command.js';
import type { AgentGroup, MessagingGroup, MessagingGroupAgent, Session } from './types.js';
import type { WakeEvidence } from './mailbox/types.js';
import type { InboundEvent } from './channels/adapter.js';

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Sender-resolver hook. Runs before agent resolution.
 *
 * The permissions module registers this to extract the sender's namespaced
 * user id and upsert the users row. Returns null when the payload doesn't
 * carry enough info to identify a sender. Without the hook, every message
 * arrives at the gate with userId=null.
 */
export type SenderResolverFn = (event: InboundEvent) => string | null | Promise<string | null>;

let senderResolver: SenderResolverFn | null = null;

export function setSenderResolver(fn: SenderResolverFn): void {
  if (senderResolver) {
    log.warn('Sender resolver overwritten');
  }
  senderResolver = fn;
}

/**
 * Access-gate hook. Runs after agent resolution.
 *
 * The permissions module registers this; without it, core defaults to
 * allow-all. The gate receives the raw event so it can extract the sender
 * name for audit-trail purposes, and it is responsible for recording its
 * own `dropped_messages` row on refusal (structural drops are already
 * recorded by core before the gate runs).
 */
export type AccessGateResult = { allowed: true } | { allowed: false; reason: string };

export type AccessGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agentGroupId: string,
) => AccessGateResult | Promise<AccessGateResult>;

let accessGate: AccessGateFn | null = null;

export function setAccessGate(fn: AccessGateFn): void {
  if (accessGate) {
    log.warn('Access gate overwritten');
  }
  accessGate = fn;
}

/**
 * Per-wiring sender-scope hook. Runs alongside the access gate for each
 * agent that would otherwise engage — lets the permissions module enforce
 * `sender_scope='known'` on wirings that are stricter than the messaging
 * group's `unknown_sender_policy`. When the hook isn't registered (module
 * not installed), sender_scope is a no-op.
 */
export type SenderScopeGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agent: MessagingGroupAgent,
) => AccessGateResult | Promise<AccessGateResult>;

let senderScopeGate: SenderScopeGateFn | null = null;

export function setSenderScopeGate(fn: SenderScopeGateFn): void {
  if (senderScopeGate) {
    log.warn('Sender-scope gate overwritten');
  }
  senderScopeGate = fn;
}

/**
 * Per-wiring engagement-gate hook. For each wired agent, core decides whether
 * an inbound message will 'wake' the agent, 'accumulate' (stored as context),
 * or 'drop'. Registered gates then run in registration order before the
 * message is delivered to that wiring's session mailbox (when core engagement
 * fires and the access or sender-scope gate refuses, those gates have already
 * run and may have recorded a drop or sender-approval prompt).
 *
 * A gate can only narrow the outcome ('wake' -> 'accumulate' -> 'drop'), so it
 * can never admit a sender refused by the access or sender-scope gate. A gate
 * returning 'accumulate' on a wiring whose ignored_message_policy is 'drop'
 * clamps immediately to 'drop' so subsequent gates see the effective outcome.
 * Gates are invoked even when the outcome is already 'drop' so rate or loop
 * limiters can observe unaddressed traffic — note that core only runs access
 * and sender-scope gates when engagement fires, so 'drop' and 'accumulate' do
 * not imply an admitted sender.
 *
 * Gates receive shallow-isolated snapshots of event, mg, and wiring so
 * mutations inside a gate cannot alter routing or subsequent wirings. A throw
 * or invalid return value logs an error and fails closed to 'drop' for that
 * wiring (later gates for the same wiring see 'drop' and cannot widen it)
 * without aborting delivery to other wired agents. Returns an idempotent
 * unregister function.
 */
export type EngagementOutcome = 'wake' | 'accumulate' | 'drop';

export interface EngagementGateInput {
  event: Readonly<InboundEvent>;
  userId: string | null;
  mg: Readonly<MessagingGroup>;
  wiring: Readonly<MessagingGroupAgent>;
  /** Thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  outcome: EngagementOutcome;
}

export type EngagementGateFn = (input: EngagementGateInput) => EngagementOutcome | Promise<EngagementOutcome>;

const OUTCOME_RANK: Record<EngagementOutcome, number> = { drop: 0, accumulate: 1, wake: 2 };

interface EngagementGateEntry {
  gate: EngagementGateFn;
}

const engagementGates = new Set<EngagementGateEntry>();

export function registerEngagementGate(fn: EngagementGateFn): () => void {
  const entry: EngagementGateEntry = { gate: fn };
  engagementGates.add(entry);
  return () => {
    engagementGates.delete(entry);
  };
}

async function applyEngagementGates(input: EngagementGateInput): Promise<EngagementOutcome> {
  const clamp = (value: EngagementOutcome): EngagementOutcome =>
    value === 'accumulate' && input.wiring.ignored_message_policy !== 'accumulate' ? 'drop' : value;
  let outcome = clamp(input.outcome);
  if (engagementGates.size === 0) return outcome;
  const snapshot = [...engagementGates];
  for (const { gate } of snapshot) {
    const gateEvent: InboundEvent = {
      ...input.event,
      message: { ...input.event.message },
      ...(input.event.replyTo ? { replyTo: { ...input.event.replyTo } } : {}),
    };
    let asked: unknown;
    try {
      asked = await gate({
        event: gateEvent,
        userId: input.userId,
        mg: { ...input.mg },
        wiring: { ...input.wiring },
        threadId: input.threadId,
        outcome,
      });
    } catch (err) {
      log.error('Engagement gate threw; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        err,
      });
      outcome = 'drop';
      continue;
    }
    if (typeof asked !== 'string' || !Object.hasOwn(OUTCOME_RANK, asked)) {
      log.error('Engagement gate returned invalid outcome; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        returned: asked,
      });
      outcome = 'drop';
      continue;
    }
    const candidate = asked as EngagementOutcome;
    if (OUTCOME_RANK[candidate] < OUTCOME_RANK[outcome]) outcome = clamp(candidate);
  }
  return outcome;
}

/**
 * Message-interceptor hook. Runs at the very top of routeInbound, before
 * messaging-group resolution. When an interceptor returns true the message is
 * consumed and routing stops. Multiple interceptors may register; they run in
 * registration order and the first to claim the message (return true) wins.
 *
 * Used by modules to capture free-text DM replies during multi-step approval
 * flows — the permissions module (agent naming during channel registration)
 * and the approvals module (reject-with-reason capture).
 */
export type MessageInterceptorFn = (event: InboundEvent) => Promise<boolean>;

const messageInterceptors: MessageInterceptorFn[] = [];

export function registerMessageInterceptor(fn: MessageInterceptorFn): void {
  messageInterceptors.push(fn);
}

/**
 * Channel-registration hook. Runs when the router sees a mention/DM on a
 * messaging group that has no wirings AND hasn't been denied. The hook is
 * expected to escalate to an owner (card, etc.) and arrange for future
 * replay via routeInbound after approval. Fire-and-forget from the
 * router's perspective.
 *
 * Registered by the permissions module. Without the module the router
 * silently records the drop with reason='no_agent_wired' and moves on.
 */
export type ChannelRequestGateFn = (mg: MessagingGroup, event: InboundEvent) => Promise<void>;

let channelRequestGate: ChannelRequestGateFn | null = null;

export function setChannelRequestGate(fn: ChannelRequestGateFn): void {
  if (channelRequestGate) {
    log.warn('Channel-request gate overwritten');
  }
  channelRequestGate = fn;
}

/**
 * Session-created hook. When an engaged (waking) message creates a
 * brand-new session, registered hooks are notified after the triggering
 * message is written to the session's inbound DB, with the resolved
 * messaging group, thread id, session mode, and triggering message.
 *
 * Channel modules can use it for platform-specific conversation bootstrap
 * (thread naming, retiring onboarding affordances) without the router
 * carrying platform timing knowledge. The hook fires for every
 * created+engaged session — is_group / session-mode filtering is the
 * consumer's business.
 *
 * Fire-and-forget: hooks are try/caught (and async rejections logged), so
 * a failing hook can never affect routing or the container wake. No-op
 * when nothing is registered.
 */
export interface SessionCreatedEvent {
  /** The just-created session. */
  session: Session;
  /** The messaging group the triggering message arrived on. */
  mg: MessagingGroup;
  /** Platform address of the triggering inbound event. */
  platformId: string;
  /** Resolved thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  /** Resolved session mode after the wiring's thread policy. */
  sessionMode: MessagingGroupAgent['session_mode'];
  /** The triggering inbound message as received from the adapter. */
  message: { id: string; kind: string; content: string; timestamp: string };
}

export type SessionCreatedHook = (event: SessionCreatedEvent) => void | Promise<void>;

const sessionCreatedHooks: SessionCreatedHook[] = [];

export function registerSessionCreatedHook(hook: SessionCreatedHook): void {
  sessionCreatedHooks.push(hook);
}

function dispatchSessionCreated(event: SessionCreatedEvent): void {
  for (const hook of sessionCreatedHooks) {
    try {
      Promise.resolve(hook(event)).catch((err) =>
        log.error('Session-created hook failed', { sessionId: event.session.id, err }),
      );
    } catch (err) {
      log.error('Session-created hook threw', { sessionId: event.session.id, err });
    }
  }
}

export const HOLD_UNTIL_RELEASED: unique symbol = Symbol('hold-until-released');

/** A time the message waits until, a hold, or null for due now. */
export type InboundDelay = string | typeof HOLD_UNTIL_RELEASED | null;

/**
 * Runs as the router writes a message into the session it resolved for an
 * agent, after the command gate. A time keeps the session from reading the
 * message before then (the row's `process_after`); with several hooks the
 * latest time wins. A delayed message does not wake the container: the host
 * sweep wakes the session once the message is due.
 *
 * HOLD_UNTIL_RELEASED wins over any time. The message is written `held`: no
 * turn reads it, no other session is given a copy, and nothing wakes for it
 * until a module releases the session's held messages (the mailbox's
 * `releaseHeldMessages`), which makes them due, or settles them unread
 * (`settleHeldMessages`).
 */
export type InboundDelayFn = (event: InboundEvent, session: Session) => InboundDelay | Promise<InboundDelay>;

const inboundDelays: InboundDelayFn[] = [];

export function registerInboundDelay(fn: InboundDelayFn): void {
  inboundDelays.push(fn);
}

export interface EngagementDecisionRequest {
  readonly event: InboundEvent;
  readonly session: Session;
  readonly messagingGroup: MessagingGroup;
  readonly wiring: MessagingGroupAgent;
}

export type EngagementDecider = (request: EngagementDecisionRequest) => boolean | Promise<boolean>;

const engagementDeciders = new Map<string, EngagementDecider>();

/**
 * Decides engagement for this channel's `module` wirings, once the sender is
 * admitted. Preparation may add recognized speech to the content; the
 * authenticated sender and message metadata arrive unchanged. False, or no
 * registered decider, keeps the message as silent context without typing or
 * a container wake.
 */
export function registerEngagementDecider(channelType: string, decide: EngagementDecider): void {
  if (engagementDeciders.has(channelType)) log.warn('Engagement decider overwritten', { channelType });
  engagementDeciders.set(channelType, decide);
}

async function inboundDelay(event: InboundEvent, session: Session): Promise<InboundDelay> {
  let latest: string | null = null;
  let held = false;
  for (const delay of inboundDelays) {
    const until = await delay(event, session);
    if (until === HOLD_UNTIL_RELEASED) held = true;
    else if (until !== null && (latest === null || Date.parse(until) > Date.parse(latest))) latest = until;
  }
  return held ? HOLD_UNTIL_RELEASED : latest;
}

function safeParseContent(raw: string): { text?: string; sender?: string; senderId?: string } {
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

const conversationTails = new Map<string, Promise<void>>();

/**
 * Runs host work in the conversation's inbound order: after the work already
 * queued there, routing included, and before the next. The caller receives
 * its result or failure; failures never poison the tail.
 */
export async function runInConversationTail<T>(
  address: Pick<InboundEvent, 'channelType' | 'instance' | 'platformId'>,
  work: () => Promise<T>,
): Promise<T> {
  const conversation = JSON.stringify([
    address.instance ?? address.channelType,
    address.channelType,
    address.platformId,
  ]);
  const previous = conversationTails.get(conversation) ?? Promise.resolve();
  const result = previous.then(work);
  // The caller sees routing failures, while the next event gets a settled tail.
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  conversationTails.set(conversation, tail);
  try {
    return await result;
  } finally {
    if (conversationTails.get(conversation) === tail) conversationTails.delete(conversation);
  }
}

interface PendingDetachedWake {
  readonly session: Session;
  readonly typingGeneration: number;
}

const pendingDetachedWakes = new Set<Promise<void>>();

function dispatchDetachedWake(pending: PendingDetachedWake): void {
  markNextWakeRequiresDue(pending.session.id);
  let wakePromise: Promise<boolean>;
  try {
    wakePromise = requestWake(pending.session, 'inbound-message');
  } finally {
    clearNextWakeRequiresDue(pending.session.id);
  }
  const tracked = Promise.resolve(wakePromise)
    .then((woke) => {
      // requestWake never throws — it returns false on transient spawn
      // failure or veto (host-sweep retries). Stop the typing indicator only
      // if no newer turn has replaced it.
      if (!woke) stopTypingRefresh(pending.session.id, pending.typingGeneration);
    })
    .catch((err) => {
      log.warn('Detached inbound wake failed', { sessionId: pending.session.id, err });
      stopTypingRefresh(pending.session.id, pending.typingGeneration);
    })
    .finally(() => {
      pendingDetachedWakes.delete(tracked);
    });
  pendingDetachedWakes.add(tracked);
}

/** Wait for all detached inbound wakes queued by `routeInbound` to settle (used by shutdown and tests). */
export async function flushPendingWakes(): Promise<void> {
  while (pendingDetachedWakes.size > 0) {
    await Promise.allSettled([...pendingDetachedWakes]);
  }
}

onHostShutdown(() => flushPendingWakes());

/**
 * Route an inbound message from a channel adapter to the correct session.
 * Creates messaging group + session if they don't exist yet.
 */
export async function routeInbound(event: InboundEvent): Promise<void> {
  const pendingWakes: PendingDetachedWake[] = [];
  try {
    await runInConversationTail(event, () => routeInboundOrdered(event, pendingWakes));
  } finally {
    for (const pending of pendingWakes) {
      dispatchDetachedWake(pending);
    }
  }
}

async function routeInboundOrdered(event: InboundEvent, pendingWakes: PendingDetachedWake[]): Promise<void> {
  // Pre-route interceptors — let modules consume messages before any routing
  // (e.g. free-text DM replies during multi-step approval flows). They run in
  // registration order; the first to claim the message stops routing. The
  // sequential await is intentional — first-to-claim is order-dependent.
  for (const intercept of messageInterceptors) {
    if (await intercept(event)) return;
  }

  // 0. Apply the adapter's thread policy. Non-threaded adapters (Telegram,
  //    WhatsApp, iMessage, email) collapse threads to the channel. Resolved
  //    by the RECEIVING instance — sibling instances of one platform can
  //    differ in thread support.
  const adapter = getChannelAdapter(event.instance ?? event.channelType);
  if (adapter && !adapter.supportsThreads) {
    event = { ...event, threadId: null };
  }

  if (event.message.quiet === true || event.message.reaction === true) {
    await routeQuietly(event, adapter?.supportsThreads === true, pendingWakes);
    return;
  }

  const isMention = event.message.isMention === true;

  // 1. Combined lookup: messaging_group row + count of wired agents in a
  //    single query. Cheap short-circuit for the common "unwired channel"
  //    case — one DB read and we're out, no auto-create, no sender
  //    resolution, no log spam. Exact-on-instance: an unknown named
  //    instance falls through to auto-create rather than hijacking a
  //    sibling instance's row.
  const found = await getMessagingGroupWithAgentCount(
    event.channelType,
    event.platformId,
    event.instance ?? event.channelType,
  );

  let mg: MessagingGroup;
  let agentCount: number;
  if (!found) {
    // No messaging_groups row. Auto-create only when the message warrants
    // attention (the bot was addressed — @mention or DM). Plain chatter in
    // channels we merely sit in stays silent — no row, no DB writes.
    if (!isMention) return;
    const mgId = `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mg = {
      id: mgId,
      channel_type: event.channelType,
      platform_id: event.platformId,
      // Persist the receiving instance — without this, the first bot's row
      // would absorb every sibling instance's traffic.
      instance: event.instance ?? event.channelType,
      name: null,
      is_group: event.message.isGroup ? 1 : 0,
      // Policy from the receiving channel's declared defaults (DM vs group
      // context); undeclared adapters resolve through the behavior-faithful
      // fallback, which is 'request_approval' in both contexts — identical
      // to the historical hardcode.
      unknown_sender_policy: resolveUnknownSenderPolicy(
        event.instance ?? event.channelType,
        event.message.isGroup === true,
        event.channelType,
      ),
      denied_at: null,
      created_at: new Date().toISOString(),
    };
    const created = await createMessagingGroupIfAbsent(mg);
    const resolved = await getMessagingGroupWithAgentCount(
      event.channelType,
      event.platformId,
      event.instance ?? event.channelType,
    );
    if (!resolved) throw new Error('Messaging group disappeared after first-message insert');
    mg = resolved.mg;
    agentCount = resolved.agentCount;
    if (created) {
      log.info('Auto-created messaging group', {
        id: mgId,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
  } else {
    mg = found.mg;
    agentCount = found.agentCount;
  }

  // 1b. No wirings — either silent drop (plain chatter / denied channel) or
  //     escalate to owner for channel-registration approval.
  if (agentCount === 0) {
    if (!isMention) return;
    if (mg.denied_at) {
      log.debug('Message dropped — channel was denied by owner', {
        messagingGroupId: mg.id,
        deniedAt: mg.denied_at,
      });
      return;
    }

    const parsed = safeParseContent(event.message.content);
    const authenticatedSender = event.message.authenticatedSender;
    const userId = authenticatedSender && senderResolver ? await senderResolver(event) : null;
    await recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      instance: event.instance ?? event.channelType,
      user_id: userId,
      sender_name: authenticatedSender?.displayName ?? parsed.sender ?? null,
      sender_authenticated: authenticatedSender !== undefined && userId !== null,
      sender_kind: authenticatedSender?.kind ?? 'unknown',
      is_group: event.message.isGroup ?? mg.is_group === 1,
      message_id: event.message.id,
      message_timestamp: event.message.timestamp,
      reason: 'no_agent_wired',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });

    if (channelRequestGate) {
      // Fire-and-forget escalation. The gate is expected to build a card,
      // persist pending_channel_approvals, and replay the event via
      // routeInbound after approval. Errors are logged internally — the
      // user's message still stays dropped here either way.
      void channelRequestGate(mg, event).catch((err) =>
        log.error('Channel-request gate threw', { messagingGroupId: mg.id, err }),
      );
    } else {
      log.warn('MESSAGE DROPPED — no agent groups wired and no channel-request gate registered', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
    return;
  }

  // 2. Sender resolution (permissions module upserts the users row as a
  //    side effect so later role/access lookups find a real record).
  //    Without the module, userId is null — downstream tolerates it.
  const userId: string | null = senderResolver ? await senderResolver(event) : null;

  // 3. Fetch wired agents in full (we already know the count is > 0; now
  //    we need their actual rows for fan-out).
  const agents = await getMessagingGroupAgents(mg.id);

  // 4. Fan-out: evaluate each wired agent independently against engage_mode,
  //    sender_scope, and access gate. An agent that engages gets its own
  //    session and container wake. An agent that declines but has
  //    ignored_message_policy='accumulate' still gets the message stored in
  //    its session without triggering a wake so the context is available when it does
  //    engage later. Drop policy = skip silently.
  //
  //    Subscribe (for mention-sticky wirings on threaded platforms) fires
  //    once per message from this loop — the first engaging mention-sticky
  //    wiring triggers adapter.subscribe(...); subsequent wirings don't
  //    re-subscribe (chat.subscribe is idempotent anyway, but the flag
  //    avoids the extra await).
  const parsed = safeParseContent(event.message.content);
  const messageText = parsed.text ?? '';

  // Per-wiring thread policy inputs, resolved once per event. Each wiring's
  // threads override (NULL = inherit) resolves against the channel's declared
  // defaults, hard-bounded by the live adapter's raw capability. Undeclared
  // adapters resolve through the behavior-faithful fallback, so a NULL-threads
  // wiring reproduces the historical supportsThreads-derived routing exactly.
  const channelDefaults = getChannelDefaults(mg.instance ?? mg.channel_type, mg.channel_type);
  const supportsThreads = adapter?.supportsThreads === true;

  let engagedCount = 0;
  let accumulatedCount = 0;
  let subscribed = false;
  let prepared: Promise<InboundEvent> | undefined;
  const prepare = (session: Session): Promise<InboundEvent> => {
    prepared ??= prepareInboundContent({
      content: event.message.content,
      channelType: event.channelType,
      instance: event.instance ?? event.channelType,
      platformId: event.platformId,
      messageId: event.message.id,
      timestamp: event.message.timestamp,
      ...(event.message.authenticatedSender === undefined
        ? {}
        : {
            authenticatedSender: { ...event.message.authenticatedSender },
          }),
      session: { ...session },
      messagingGroup: { ...mg },
    }).then((content) => ({ ...event, message: { ...event.message, content } }));
    return prepared;
  };

  for (const agent of agents) {
    const agentGroup = await getAgentGroup(agent.agent_group_id);
    if (!agentGroup) continue;

    // Effective thread id for THIS wiring: the event-derived address is
    // policy-stripped when the wiring (or its channel declaration) opts out
    // of threads. event.replyTo is operator intent from the CLI admin
    // transport and is never nulled. Guard: platform thread ids must never
    // collide with the reserved 'system:%' session namespace
    // (src/db/sessions.ts) — they are platform-native identifiers, and this
    // is the only place an inbound thread id enters session resolution.
    const threadsEnabled = resolveThreadPolicy(
      agent.threads ?? null,
      channelDefaults,
      mg.is_group === 1,
      supportsThreads,
    );
    const effectiveThreadId = threadsEnabled ? event.threadId : null;

    const engages = await evaluateEngage(agent, messageText, isMention, mg, effectiveThreadId);

    const needsAdmission = engages !== false;
    const accessOk =
      needsAdmission && (!accessGate || (await accessGate(event, userId, mg, agent.agent_group_id)).allowed);
    const scopeOk = needsAdmission && (!senderScopeGate || (await senderScopeGate(event, userId, mg, agent)).allowed);

    // Accumulate stores the message as silent context. We allow it when
    // engagement simply didn't fire, but NOT when engagement fired and
    // the access/scope gate refused — those refusals are security
    // decisions about an untrusted sender, and silently storing their
    // message (which also stages their attachments to disk via
    // writeSessionMessage → extractAttachmentFiles) is exactly what the
    // gate is meant to prevent. A module wiring (engages === undefined)
    // always needs admission, so a refusal there never accumulates.
    const accumulates = engages === false && agent.ignored_message_policy === 'accumulate';
    // An admitted module wiring offers the gates a wake, its ceiling: its
    // channel's decider then chooses wake or accumulate after preparation.
    const outcome = await applyEngagementGates({
      event,
      userId,
      mg,
      wiring: agent,
      threadId: effectiveThreadId,
      outcome: needsAdmission && accessOk && scopeOk ? 'wake' : accumulates ? 'accumulate' : 'drop',
    });

    if (outcome === 'wake') {
      const woke = await deliverToAgent(
        agent,
        agentGroup,
        mg,
        event,
        userId,
        threadsEnabled,
        effectiveThreadId,
        engages === undefined ? 'module' : 'wake',
        prepare,
        pendingWakes,
      );
      if (woke === false) accumulatedCount++;
      else engagedCount++;

      // Mention-sticky: ask the adapter to subscribe the thread so the
      // platform's subscribed-message path carries follow-ups without
      // requiring another @mention. Uses this wiring's OWN effective thread
      // id — a non-null value already implies the adapter supports threads
      // (resolveThreadPolicy hard-ANDs the capability). DMs, non-threaded
      // platforms, and thread-opted-out wirings skip.
      if (
        !subscribed &&
        agent.engage_mode === 'mention-sticky' &&
        adapter?.subscribe &&
        effectiveThreadId !== null &&
        mg.is_group !== 0
      ) {
        subscribed = true;
        // Fire-and-forget — subscribe is platform-side bookkeeping and
        // shouldn't block message routing. Errors are logged inside the
        // adapter (or by the promise rejection handler below).
        void adapter.subscribe(event.platformId, effectiveThreadId).catch((err) => {
          log.warn('adapter.subscribe failed', { channelType: event.channelType, threadId: effectiveThreadId, err });
        });
      }
    } else if (outcome === 'accumulate') {
      await deliverToAgent(
        agent,
        agentGroup,
        mg,
        event,
        userId,
        threadsEnabled,
        effectiveThreadId,
        'accumulate',
        prepare,
        pendingWakes,
      );
      accumulatedCount++;
    } else {
      log.debug('Message not engaged for agent (drop policy)', {
        agentGroupId: agent.agent_group_id,
        engage_mode: agent.engage_mode,
        engages,
        accessOk,
        scopeOk,
      });
    }
  }

  if (engagedCount + accumulatedCount === 0) {
    await recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      instance: mg.instance ?? event.channelType,
      user_id: userId,
      sender_name: parsed.sender ?? null,
      reason: 'no_agent_engaged',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });
  }
}

/**
 * The quiet path, for reactions and quiet events. Neither is something a
 * person wrote to an agent, so neither sets off what a message from someone
 * unknown does: no messaging group is created, no channel or sender approval
 * is requested, and no drop is recorded. Each wired agent the sender may
 * reach (mayReachQuietly) gets the event: a quiet one as context in the
 * session the conversation already has, never waking it. A reaction on the
 * assistant's own message is addressed to it as a mention is, so it engages
 * the wiring whatever its engage mode and wakes the agent.
 */
async function routeQuietly(
  event: InboundEvent,
  supportsThreads: boolean,
  pendingWakes: PendingDetachedWake[],
): Promise<void> {
  const found = await getMessagingGroupWithAgentCount(
    event.channelType,
    event.platformId,
    event.instance ?? event.channelType,
  );
  if (!found || found.agentCount === 0) return;
  const { mg } = found;

  const userId: string | null = senderResolver ? await senderResolver(event) : null;
  const channelDefaults = getChannelDefaults(mg.instance ?? mg.channel_type, mg.channel_type);
  const delivery = event.message.quiet === true ? 'quiet' : 'wake';

  for (const agent of await getMessagingGroupAgents(mg.id)) {
    const agentGroup = await getAgentGroup(agent.agent_group_id);
    if (!agentGroup) continue;
    if (!(await mayReachQuietly(userId, mg, agent))) {
      log.debug('Quiet event dropped — sender has no access', { agentGroupId: agent.agent_group_id, userId });
      continue;
    }
    const threadsEnabled = resolveThreadPolicy(
      agent.threads ?? null,
      channelDefaults,
      mg.is_group === 1,
      supportsThreads,
    );
    const effectiveThreadId = threadsEnabled ? event.threadId : null;
    await deliverToAgent(
      agent,
      agentGroup,
      mg,
      event,
      userId,
      threadsEnabled,
      effectiveThreadId,
      delivery,
      undefined,
      pendingWakes,
    );
  }
}

/**
 * The access and sender-scope gates' decision (a public conversation and a
 * wiring open to all senders, or owner / admin / member access) without their
 * side effects: the access gate records the drop and asks an approver about an
 * unknown sender, and a reaction must never raise a request.
 */
async function mayReachQuietly(
  userId: string | null,
  mg: MessagingGroup,
  agent: MessagingGroupAgent,
): Promise<boolean> {
  if (mg.unknown_sender_policy === 'public' && agent.sender_scope === 'all') return true;
  return userId !== null && (await canAccessAgentGroup(userId, agent.agent_group_id)).allowed;
}

/**
 * Decide whether a given wired agent should engage on this message.
 *
 *   'pattern'        — regex test on text; '.' = always
 *   'mention'        — bot must be mentioned on the platform. Resolved by
 *                      the adapter (SDK-level) and forwarded as
 *                      `event.message.isMention`. Agent display name
 *                      (`agent_group.name`) is irrelevant — users address
 *                      the bot via its platform username (@botname on
 *                      Telegram, user-id mention on Slack/Discord), not
 *                      via the agent's NanoClaw-side display name. If a
 *                      user wants to disambiguate between multiple agents
 *                      wired to one chat, use engage_mode='pattern' with
 *                      the disambiguator as the regex.
 *   'mention-sticky' — platform mention OR this agent was already woken
 *                      in an active per-thread session for (agent, mg,
 *                      thread). A session that holds only accumulated
 *                      chatter does not count.
 *   'module'         — undefined: the channel's `registerEngagementDecider`
 *                      decides.
 */
async function evaluateEngage(
  agent: MessagingGroupAgent,
  text: string,
  isMention: boolean,
  mg: MessagingGroup,
  threadId: string | null,
): Promise<boolean | undefined> {
  switch (agent.engage_mode) {
    case 'module':
      return undefined;
    case 'pattern': {
      const pat = agent.engage_pattern ?? '.';
      if (pat === '.') return true;
      try {
        return new RegExp(pat).test(text);
      } catch {
        // Bad regex: fail open so admin sees the agent responding + can fix.
        return true;
      }
    }
    case 'mention':
      return isMention;
    case 'mention-sticky': {
      if (isMention) return true;
      if (mg.is_group === 0) return false; // DMs never use mention-sticky sensibly
      const existing = await findSessionForAgent(agent.agent_group_id, mg.id, threadId);
      if (!existing) return false;
      // An inbox with no evidence (e.g. after a folder reset) keeps the thread active.
      return (await inboxWakeEvidence(agent.agent_group_id, existing.id)) !== 'chatter';
    }
    default:
      // Unrecognized engage_mode (e.g. stale data from a past CLI version,
      // or a direct DB write — the column has no CHECK constraint). Fail
      // closed but leave a trail so this doesn't look like a mystery drop.
      log.warn('Unknown engage_mode — treating as no-engage. Check wiring configuration.', {
        engage_mode: agent.engage_mode,
        wiring_id: agent.id,
      });
      return false;
  }
}

/**
 * How a routed message reaches an agent. `wake`: as a trigger. `accumulate`:
 * as context (trigger=0) for its next wake, in a session created if need be.
 * `quiet`: as context only in a session that already exists. `module`: as the
 * channel's engagement decider chooses, `wake` or `accumulate`.
 */
type Delivery = 'wake' | 'accumulate' | 'quiet' | 'module';

/**
 * What a session's inbox shows: 'woken' once anything woke the agent there,
 * 'chatter' when it holds only silent context (ignored_message_policy=
 * 'accumulate'), 'none' when missing, empty or unreadable.
 */
async function inboxWakeEvidence(agentGroupId: string, sessionId: string): Promise<WakeEvidence> {
  try {
    return (await withExistingMailboxSession(agentGroupId, sessionId, (mailbox) => mailbox.wakeEvidence())) ?? 'none';
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable inbox must not drop the message
  } catch (err) {
    log.warn('mention-sticky: could not read session inbox, treating thread as active', { sessionId, err });
    return 'none';
  }
}

async function deliverToAgent(
  agent: MessagingGroupAgent,
  agentGroup: AgentGroup,
  mg: MessagingGroup,
  event: InboundEvent,
  userId: string | null,
  threadsEnabled: boolean,
  effectiveThreadId: string | null,
  delivery: Delivery,
  prepare?: (session: Session) => Promise<InboundEvent>,
  pendingWakes?: PendingDetachedWake[],
): Promise<boolean | undefined> {
  // Apply the resolved thread policy (wiring override AND channel declaration
  // AND adapter capability — resolveThreadPolicy at fanout) to the wiring's
  // session_mode.
  const sessionMode = effectiveSessionMode(agent, mg, threadsEnabled);

  // The inbound row's (channel_type, platform_id, thread_id) is the address
  // the agent's reply will be delivered to. Normally it mirrors the source
  // (stamped from the event, with the wiring's thread policy applied). When
  // the caller supplied `replyTo` (CLI admin transport acting on operator
  // intent), the reply is redirected there — replyTo is exempt from
  // thread-policy stripping.
  const deliveryAddr = event.replyTo ?? {
    channelType: event.channelType,
    platformId: event.platformId,
    threadId: effectiveThreadId,
  };
  const replyInstance = event.replyTo ? undefined : mg.instance;

  // Command gate: classify slash commands before they reach the container.
  // Filtered commands are dropped silently. A denied admin command gets a
  // permission-denied reply sent straight to the chat (outbound.db belongs
  // to the container, and a host write there can collide with its writes),
  // but only when it was addressed to the agent: never as accumulated or
  // quiet context, and in a module wiring only when the module wakes the
  // agent for it and nothing holds it.
  let deniedCommand: string | undefined;
  if (event.message.kind === 'chat' || event.message.kind === 'chat-sdk') {
    const gate = await gateCommand(event.message.content, userId, agent.agent_group_id);
    if (gate.action === 'filter') {
      log.debug('Filtered command dropped by gate', { agentGroupId: agent.agent_group_id });
      return;
    }
    if (gate.action === 'deny') deniedCommand = gate.command;
  }
  if (deniedCommand !== undefined && delivery !== 'module') {
    if (delivery === 'wake')
      await replyPermissionDenied(deniedCommand, deliveryAddr, replyInstance, userId, agent.agent_group_id);
    return;
  }

  let session: Session;
  let created = false;
  if (delivery === 'quiet') {
    const existing = await findSession(agent.agent_group_id, mg.id, effectiveThreadId, sessionMode);
    if (!existing) {
      log.debug('Quiet event dropped — the conversation has no session', { agentGroupId: agent.agent_group_id });
      return;
    }
    session = existing;
  } else {
    ({ session, created } = await resolveSession(agent.agent_group_id, mg.id, effectiveThreadId, sessionMode));
  }

  // Admission and typed command classification used the original event.
  // Preparation replaces only content and is reused across admitted targets.
  if (prepare) event = await prepare(session);

  const messageId = messageIdForAgent(event.message.id, agent.agent_group_id);
  if (delivery === 'module') {
    if (
      event.message.deduplicate &&
      event.message.id &&
      (await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => mailbox.hasMessage(messageId)))
    )
      return;
    const decide = engagementDeciders.get(event.channelType);
    delivery = decide && (await decide({ event, session, messagingGroup: mg, wiring: agent })) ? 'wake' : 'accumulate';
  }
  const wake = delivery === 'wake';
  const delay = await inboundDelay(event, session);
  const held = delay === HOLD_UNTIL_RELEASED;
  if (deniedCommand !== undefined) {
    if (wake && !held)
      await replyPermissionDenied(deniedCommand, deliveryAddr, replyInstance, userId, agent.agent_group_id);
    return;
  }

  const processAfter = delay === HOLD_UNTIL_RELEASED ? null : delay;
  // In arrival order: a message waiting for wake context is not overtaken. The
  // finally releases the turn on every way out, so no exit holds the next message.
  const turn = takeWriteTurn(session.id);
  try {
    await turn.previous;
    if (wake) {
      // Cross-session context backfill: a just-born or long-idle session is
      // seeded with its conversation's recent top-level timeline from the
      // conversation's hot set BEFORE the triggering message is written, so
      // replying to something said in another thread lands with that context
      // in view. Bounded (K sources, read concurrently); a hot session is a
      // one-query no-op. Never throws.
      await backfillSession(agentGroup, session, mg, { created });
      // The runner runs a command only when nothing comes before it; a delayed or held
      // message does not wake the session now.
      if (delay === null && slashCommandName(commandText(event.message.content)) === null) {
        await gatherWakeContext({ agentGroup, session, mg, wiring: agent, created, trigger: event.message });
      }
    }

    try {
      await writeSessionMessage(session.agent_group_id, session.id, {
        id: messageId,
        kind: event.message.kind,
        timestamp: event.message.timestamp,
        platformId: deliveryAddr.platformId,
        channelType: deliveryAddr.channelType,
        threadId: deliveryAddr.threadId,
        content: event.message.content,
        processAfter,
        trigger: wake,
        status: held ? 'held' : 'pending',
      });
    } catch (error) {
      if (!event.message.deduplicate || !isDuplicateInboundMessageIdViolation(error)) throw error;
      // The first copy already set off everything below: typing, the wake (or
      // the sweep's, when that wake failed), and the fan-out to sibling sessions.
      log.info('Duplicate retry-safe inbound message already queued', { messageId, sessionId: session.id });
      return;
    }
  } finally {
    turn.release();
  }

  if (wake && created) {
    // A brand-new engaged session: notify registered modules with the
    // resolved wiring context (fire-and-forget — see dispatchSessionCreated).
    dispatchSessionCreated({
      session,
      mg,
      platformId: event.platformId,
      threadId: effectiveThreadId,
      sessionMode,
      message: {
        id: event.message.id,
        kind: event.message.kind,
        content: event.message.content,
        timestamp: event.message.timestamp,
      },
    });
  }

  log.info('Message routed', {
    sessionId: session.id,
    agentGroup: agent.agent_group_id,
    engage_mode: agent.engage_mode,
    kind: event.message.kind,
    userId,
    delivery,
    created,
    ...(processAfter === null ? {} : { processAfter }),
    ...(held ? { held } : {}),
    agentGroupName: agentGroup.name,
  });

  if (wake && delay === null) {
    // Typing indicator + wake are only for the engaged branch; accumulated
    // messages sit silently until a real trigger fires, a delayed one until
    // the host sweep wakes the session once it is due, and a held one until
    // a module releases it.
    // Typing fires via the adapter instance that owns this chat's row. Its
    // anchor is the platform's id for the message the turn now works on; a
    // reaction is no one's message, so it leaves the conversation's anchor be.
    const typingGeneration = startTypingRefresh(
      session.id,
      session.agent_group_id,
      event.channelType,
      event.platformId,
      effectiveThreadId,
      mg.instance,
      event.message.reaction === true ? undefined : event.message.id,
    );
    const freshSession = await getSession(session.id);
    if (freshSession) {
      if (pendingWakes) {
        pendingWakes.push({ session: freshSession, typingGeneration });
      } else {
        dispatchDetachedWake({ session: freshSession, typingGeneration });
      }
    }
  }

  if (wake && !held) {
    // Cross-session context: fan the triggering message into the
    // conversation's recently active sibling sessions as trigger=0
    // 'session-echo' rows. Only the engaged branch fans — the accumulate
    // branch (trigger=0) never does, so ambient backlog is never copied
    // twice — and a held message never fans, so no sibling reads what its
    // own session may not yet. Fired AFTER the wake and left unawaited:
    // echoes are ambient context for OTHER sessions and must never sit
    // between a user's message and its container. Bounded audience +
    // concurrent writes; never throws.
    void fanInboundMessage({
      session,
      mg,
      messageId,
      kind: event.message.kind,
      channelType: deliveryAddr.channelType,
      content: event.message.content,
      timestamp: event.message.timestamp,
    });
  }
  return wake;
}

async function replyPermissionDenied(
  command: string,
  address: { channelType: string; platformId: string; threadId: string | null },
  instance: string | undefined,
  userId: string | null,
  agentGroupId: string,
): Promise<void> {
  log.info('Admin command denied by gate', { command, userId, agentGroupId });
  const adapter = getDeliveryAdapter();
  if (!adapter) {
    log.warn('Permission-denied reply not sent: no delivery adapter', { command });
    return;
  }
  try {
    await adapter.deliver(
      address.channelType,
      address.platformId,
      address.threadId,
      'chat',
      JSON.stringify({ text: `You need admin access to run ${command}.` }),
      undefined,
      instance,
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- a failed reply must not fail inbound routing
  } catch (err) {
    log.error('Failed to deliver permission-denied reply', { command, err });
  }
}

function isDuplicateInboundMessageIdViolation(error: unknown): boolean {
  if (!isUniqueViolation(error) || !(error instanceof Error)) return false;
  // messages_in.seq is independently unique. Only the exact id constraint
  // proves this is the same routed event; a concurrent seq collision must be
  // retried by the normal failure path, never mistaken for deduplication.
  return /(?:UNIQUE|PRIMARY KEY) constraint failed:\s*messages_in\.id\b/iu.test(error.message);
}

/**
 * When fanning out, the same inbound message lands in multiple per-agent
 * session DBs. messages_in.id is PRIMARY KEY, so reuse of the raw id would
 * collide across sessions (or, more subtly, within one session if re-routed
 * after a retry). Namespace by agent_group_id to keep ids unique per session.
 */
function messageIdForAgent(baseId: string | undefined, agentGroupId: string): string {
  const id = baseId && baseId.length > 0 ? baseId : generateId();
  return `${id}:${agentGroupId}`;
}
