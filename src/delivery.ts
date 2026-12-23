/**
 * Poll outbound mailboxes and deliver undelivered messages through channel adapters.
 * SQLite reads runner-owned outbound state read-only and records delivery in
 * host-owned inbound state; other implementations preserve that ownership.
 *
 * Two poll loops share one body (`deliverToSessions`): the active poll every
 * ~1s over sessions with a running/idle container, the sweep poll every ~60s
 * over every active session. Each visits up to DELIVERY_CONCURRENCY sessions
 * at once and re-arms at a fixed rate measured from the tick's START, so a
 * slow tick (remote mailbox, many sessions) neither serializes every
 * session's latency nor adds a full interval of dead time after it.
 */
import type fs from 'fs';

import { AnchoredDir } from './anchored-dir.js';
import {
  getRunningSessions,
  getActiveSessions,
  getSession,
  createPendingQuestion,
  getAskQuestionRender,
  getPendingQuestion,
  isTaskThread,
  TASKS_SYSTEM_THREAD_ID,
} from './db/sessions.js';
import { appendRunLog } from './modules/scheduling/run-log.js';
import { parseTaskContent } from './modules/scheduling/task-content.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getDb, hasTable } from './db/connection.js';
import {
  getMessagingGroup,
  getMessagingGroupByPlatform,
  getMessagingGroupForOwnDestination,
} from './db/messaging-groups.js';
import { clearDeliveryAttempt, listExhaustedDeliveryAttempts, recordDeliveryAttempt } from './db/coordination.js';
import { runGuarded, type DeliveryGuardSpec, type GuardedDeliveryHandler } from './delivery-guard.js';
import { isUnguarded, type Unguarded } from './guard/index.js';
import { mapConcurrent } from './concurrency.js';
import { fanOutboundMessage } from './modules/cross-session-context/index.js';
import { log } from './log.js';
import { normalizeOptions } from './channels/ask-question.js';
import { requestWake } from './request-wake.js';
import { mailboxWork, retriedWork } from './retried-work.js';
import {
  clearOutbox,
  readOutboxFiles,
  sessionDir,
  withExistingMailboxSession,
  writeSessionMessage,
} from './session-manager.js';
import { endTypingInConversation, pauseTypingRefreshAfterDelivery, setTypingAdapter } from './modules/typing/index.js';
import { ChannelNotConnectedError, isThreadNotFoundError, type OutboundFile } from './channels/adapter.js';
import type { AgentGroup, PendingApproval, Session } from './types.js';
import type { OutboundMessage } from './mailbox/index.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;
const EMPTY_DRAIN_COOLDOWN_MS = 150;
const MAX_DELIVERY_ATTEMPTS = 3;
/**
 * Sessions drained in parallel per poll tick. A visit is one mailbox round
 * trip (read the queue) plus the channel sends; serially, a tick scaled as
 * sessions × mailbox latency, so ~12 running sessions on a 40 ms/hop remote
 * mailbox already overran the 1 s active interval. Sessions are independent
 * (per-session re-entry is guarded by `inflightDeliveries`; the two polls
 * already interleave across sessions), and message order WITHIN a session is
 * unchanged — drainSession still delivers its rows one by one.
 */
const DELIVERY_CONCURRENCY = 8;

/** How long a drain waits on one send. Past it the row is parked (overdueDeliveries) and the drain sends no more. */
const DELIVERY_DEADLINE_MS = 60_000;
/**
 * How long a poll tick waits on one session's drain. A slower drain finishes in the background, still holding
 * inflightDeliveries, so later ticks skip that session; backgroundDrains caps how many.
 */
const TICK_DRAIN_WAIT_MS = 5_000;
/**
 * How long a parked send may stay unsettled before its row is given up on. One hour, a policy set well past the
 * retry and timeout bounds channel SDKs already have; any send still pending then is given up on.
 */
const OVERDUE_GIVE_UP_MS = 60 * 60_000;
/** How soon a given-up row whose failure could not be recorded tries the record again; it stays parked meanwhile. */
const GIVEN_UP_RECORD_RETRY_MS = 60_000;
/**
 * Parked sends one session may have at once; past it the session sends nothing new. A given-up send frees its
 * slot while it may still be out, so this bounds new sends per give-up window, not sends outstanding.
 */
const MAX_PARKED_PER_SESSION = 3;

const activePoll = retriedWork('Active delivery poll failed');
const sweepPoll = retriedWork('Sweep delivery poll failed');
const sessionDelivery = retriedWork('Session delivery failed');
const detachedAction = retriedWork('Detached delivery action failed unexpectedly');

/**
 * Attempt counts live in the `delivery_attempts` table, so they survive a
 * host restart: a poison message gets MAX_DELIVERY_ATTEMPTS total, not
 * MAX_DELIVERY_ATTEMPTS per process lifetime (the old in-memory counter
 * reset on every restart, so a crash-looping host retried it forever).
 * Bookkeeping failures must never break delivery: a failed record skips the
 * give-up decision for this tick (the message just retries next poll), and a
 * failed clear leaves a stale row the next lifecycle of the same id clears.
 */
async function recordAttemptRow(messageId: string, sessionId: string, err: unknown): Promise<number | null> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    const nowMs = Date.now();
    return await recordDeliveryAttempt({
      messageId,
      sessionId,
      now: new Date(nowMs).toISOString(),
      nextAttemptAt: new Date(nowMs + ACTIVE_POLL_MS).toISOString(),
      error: err instanceof Error ? err.message : String(err),
    });
  } catch (recordErr) {
    log.warn('Failed to record delivery attempt — retrying next poll without a count', {
      messageId,
      sessionId,
      err: recordErr,
    });
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Messages given up on whose failure is not recorded yet; none when the bookkeeping cannot be read. */
async function exhaustedAttempts(sessionId: string): Promise<Set<string>> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    return await listExhaustedDeliveryAttempts(sessionId, MAX_DELIVERY_ATTEMPTS);
  } catch (err) {
    log.warn('Failed to read spent delivery attempts — retrying them as usual this poll', { sessionId, err });
    return new Set();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Messages whose failed attempt is still within its retry backoff window.
 * Gated on doorbell wakes and periodic polls so rapid `.wake/outbox` touches
 * cannot burn through MAX_DELIVERY_ATTEMPTS in milliseconds.
 */
async function deferredAttempts(sessionId: string): Promise<Set<string>> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    const rows = await getDb().all<{ message_id: string }>(
      'SELECT message_id FROM delivery_attempts WHERE session_id = ? AND next_attempt_at IS NOT NULL AND next_attempt_at > ?',
      sessionId,
      new Date().toISOString(),
    );
    return new Set(rows.map((row) => row.message_id));
  } catch (err) {
    log.warn('Failed to read deferred delivery attempts — retrying them as usual this pass', { sessionId, err });
    return new Set();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function clearAttemptRow(messageId: string): Promise<void> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    await clearDeliveryAttempt(messageId);
  } catch (err) {
    log.warn('Failed to clear delivery attempt row', { messageId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Sessions whose outbound queue is currently being drained, each with the
 * pass's completion, so a stop can wait for it (`stopDeliveryPolls`).
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages, and a running session
 * is in *both* result sets. Without this guard, the two timer chains can
 * race on the same outbound row: both read it as undelivered, both call
 * the channel adapter, both markDelivered (idempotent in the DB via
 * INSERT OR IGNORE — but the user has already seen the message twice).
 *
 * Skipping (vs. queueing) is correct: any message left over when the
 * second caller skips will be picked up on the next poll tick (~1s).
 */
const inflightDeliveries = new Map<string, Promise<void>>();

/**
 * Channel sends a drain entered and has not recorded yet, per session and row.
 * A parked send keeps its claim until it settles or is given up on, so a
 * cleanup waiting here never records a row whose send can still land.
 */
const inflightChannelDeliveries = new Map<
  string,
  Map<string, { readonly done: Promise<void>; readonly finish: () => void }>
>();

/** How long a stop waits for delivery passes under way, so one is not cut between a send and its record. */
const STOP_WAIT_MS = 10_000;

/** Waits only for channel sends already entered, up to STOP_WAIT_MS; queued guards and host actions do not block. */
export async function waitForSessionChannelDelivery(sessionId: string): Promise<void> {
  const claims = inflightChannelDeliveries.get(sessionId);
  if (!claims) return;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all([...claims.values()].map((claim) => claim.done)),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('A channel send has not settled; conversation cleanup will resume.')),
          STOP_WAIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
/** Host-wide delivery key for one session's outbound row (same across retries). */
export function deliveryIdFor(sessionId: string, messageId: string): string {
  return `${sessionId}:${messageId}`;
}

function claimChannelDelivery(sessionId: string, deliveryId: string): void {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const claims = inflightChannelDeliveries.get(sessionId) ?? new Map();
  claims.set(deliveryId, { done, finish });
  inflightChannelDeliveries.set(sessionId, claims);
}
function finishChannelDelivery(sessionId: string, deliveryId: string): void {
  const claims = inflightChannelDeliveries.get(sessionId);
  const claim = claims?.get(deliveryId);
  if (!claims || !claim) return;
  claims.delete(deliveryId);
  if (claims.size === 0) inflightChannelDeliveries.delete(sessionId);
  claim.finish();
}

/**
 * Per session, ids of rows whose send passed its deadline and has not settled. Drains skip them, so a send that
 * may still land is not repeated once its row is recorded: a late success marks the row delivered, a late failure
 * counts an attempt and the next tick retries, and at OVERDUE_GIVE_UP_MS the row is reported to the delivery-failed
 * hooks and marked failed (it stays failed if the send lands later). A row leaves only after that bookkeeping. Later
 * rows keep going meanwhile, so a parked row can land after them, the same reordering a failed-then-retried row
 * already has.
 */
const overdueDeliveries = new Map<string, Set<string>>();

function unparkDelivery(sessionId: string, messageId: string): void {
  const parked = overdueDeliveries.get(sessionId);
  if (!parked) return;
  parked.delete(messageId);
  if (parked.size === 0) overdueDeliveries.delete(sessionId);
}

/**
 * Drains a tick stopped waiting on (see TICK_DRAIN_WAIT_MS), shared by both
 * polls. Capped at DELIVERY_CONCURRENCY, so drains in flight stay bounded:
 * each poll's DELIVERY_CONCURRENCY plus this many. Past the cap a tick waits
 * on its drains again, so with more hung sessions than the cap a tick slows
 * by about one deadline per DELIVERY_CONCURRENCY of them.
 */
const backgroundDrains = new Set<Promise<void>>();

/**
 * Detached opt-in concurrent system actions currently running per session,
 * keyed by outbound row id. Active-tick drains skip these ids so an in-flight
 * detached action is never launched twice, while serial/barrier rows wait on
 * them before executing.
 */
const inflightDetachedActions = new Map<string, Map<string, Promise<void>>>();

/** Per-session tails for detached actions sharing an explicit domain concurrency key (e.g. `app:<serverKey>`). */
const detachedKeyTails = new Map<string, Map<string, Promise<void>>>();

/** Pinned `.wake` directory watchers for running/adopted sessions (best-effort doorbell over 1s poll floor). */
const wakeWatchers = new Map<string, { readonly dir: AnchoredDir; readonly watcher: fs.FSWatcher }>();

/** Sessions that received a doorbell event while `inflightDeliveries` was held and must immediately re-drain. */
const pendingRedrains = new Set<string>();

/** Per-session cooldown after a doorbell-triggered drain observed zero due rows (mitigates empty-touch DoS). */
const emptyDrainUntil = new Map<string, number>();

/** Sessions that paused launching additional detached actions at MAX_PARKED_PER_SESSION and should redrain on completion. */
const capDeferredSessions = new Set<string>();

let stoppingPolls = false;

export function _resetDeliveryStateForTesting(): void {
  for (const sessionId of [...wakeWatchers.keys()]) stopSessionWakeWatcher(sessionId);
  inflightDeliveries.clear();
  inflightChannelDeliveries.clear();
  inflightDetachedActions.clear();
  detachedKeyTails.clear();
  overdueDeliveries.clear();
  backgroundDrains.clear();
  pendingRedrains.clear();
  emptyDrainUntil.clear();
  capDeferredSessions.clear();
  stoppingPolls = false;
}

/**
 * Open and watch the host-owned `<sessionDir>` root strictly through an
 * `AnchoredDir`, filtering for `.outbox-wake` touches from the container.
 * Because the container cannot replace its own mount root (`<sessionDir>`),
 * watching the root avoids opening any container-writable child path on macOS,
 * while Linux watches `/proc/self/fd/<fd>` directly. Any failure degrades
 * cleanly to the 1s active poll floor.
 */
export function startSessionWakeWatcher(agentGroupId: string, sessionId: string): void {
  stopSessionWakeWatcher(sessionId);
  let dir: AnchoredDir | null = null;
  /* eslint-disable no-catch-all/no-catch-all -- best-effort doorbell; 1s active poll remains authoritative */
  try {
    dir = AnchoredDir.open(sessionDir(agentGroupId, sessionId), []);
    if (!dir) return;
    const watcher = dir.watch((_eventType, filename) => {
      if (filename !== null && filename !== '' && filename !== '.outbox-wake') return;
      void notifySessionOutbound(sessionId);
    });
    watcher.on('error', (err) => {
      log.debug('Session wake watcher errored — falling back to active poll', { sessionId, err });
      stopSessionWakeWatcher(sessionId);
    });
    wakeWatchers.set(sessionId, { dir, watcher });
  } catch (err) {
    dir?.close();
    log.debug('Could not start session wake watcher — falling back to active poll', { sessionId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Close a session's `.wake` watcher and release its pinned directory descriptor. */
export function stopSessionWakeWatcher(sessionId: string): void {
  const entry = wakeWatchers.get(sessionId);
  if (entry) {
    wakeWatchers.delete(sessionId);
    /* eslint-disable no-catch-all/no-catch-all -- best-effort close of watcher and pinned descriptor */
    try {
      entry.watcher.close();
    } catch {
      /* already closed */
    }
    try {
      entry.dir.close();
    } catch {
      /* already closed */
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  pendingRedrains.delete(sessionId);
  emptyDrainUntil.delete(sessionId);
}

/**
 * Doorbell wakeup for a session's outbound mailbox. If a drain is already in
 * flight, marks `pendingRedrains` so the active drain re-reads immediately
 * before returning to idle. Empty doorbell drains arm a short cooldown so a
 * container touching `.wake/outbox` in a tight loop cannot spin host SQLite.
 */
export async function notifySessionOutbound(sessionId: string): Promise<void> {
  if (stoppingPolls) return;
  const cooldownUntil = emptyDrainUntil.get(sessionId);
  if (cooldownUntil !== undefined && Date.now() < cooldownUntil) return;
  if (inflightDeliveries.has(sessionId)) {
    pendingRedrains.add(sessionId);
    return;
  }
  /* eslint-disable no-catch-all/no-catch-all -- doorbell wakeups are best-effort; 1s active poll retries */
  try {
    const session = await getSession(sessionId);
    if (!session || session.status !== 'active') return;
    await deliverSessionMessages(session, { fromDoorbell: true });
  } catch (err) {
    log.debug('Doorbell session delivery failed — active poll will retry', { sessionId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
    /** Delivering adapter instance (defaults to channelType downstream).
     *  Host-internal only — containers never see instance. */
    instance?: string,
    /** Session and outbound row id, unique host-wide and the same on every retry: lets a split reply resume. */
    deliveryId?: string,
    /** Original outbound row time, independent of when the adapter first sees it. */
    timestamp?: string,
    /** Host-owned source session; its closure revokes a mailbox send even after guards awaited. */
    sourceSessionId?: string,
  ): Promise<string | undefined>;
  setTyping?(
    channelType: string,
    platformId: string,
    threadId: string | null,
    instance?: string,
    status?: string,
    statusKind?: 'auto' | 'agent',
    /** The message the turn works on in this conversation (ChannelAdapter.setTyping). */
    anchor?: string,
  ): Promise<void>;
  /** The work on the message `anchor` ended (ChannelAdapter.endTyping). */
  endTyping?(
    channelType: string,
    platformId: string,
    threadId: string | null,
    anchor: string,
    instance?: string,
  ): Promise<void>;
}

/**
 * Outbound guards.
 *
 * Every send through the delivery adapter (an agent's reply, an approval
 * card, a host notice) passes each registered guard, in registration order,
 * before the channel sees it. The check lives in the adapter that
 * setDeliveryAdapter installs, so a module sending through
 * getDeliveryAdapter() cannot route around it.
 *
 * A guard allows the send or refuses it with a reason the sender may read.
 * A refusal throws OutboundRefusedError and nothing reaches the channel; the
 * delivery poll closes such a row as a third outcome beside delivered and
 * failed (see closeRefused). A guard that throws fails closed: the send
 * fails into the caller's normal failure path and the error is logged. With
 * no guard registered, every send goes straight to the adapter.
 */
export interface OutboundSend {
  readonly channelType: string;
  readonly platformId: string;
  readonly threadId: string | null;
  /** Delivering adapter instance; undefined means the channel type's default. */
  readonly instance: string | undefined;
  readonly kind: string;
  /** The serialized message, exactly as the adapter receives it. */
  readonly content: string;
  readonly files: readonly OutboundFile[] | undefined;
  /** Host-owned source session for container-originated sends; absent on host-authored sends. */
  readonly sourceSessionId?: string;
}

export type OutboundGuardDecision =
  | { readonly effect: 'allow' }
  | {
      readonly effect: 'refuse';
      /** Shown to the sender. Says why without repeating what was refused. */
      readonly reason: string;
    };

export type OutboundGuard = (send: OutboundSend) => OutboundGuardDecision | Promise<OutboundGuardDecision>;

/** A guard refused the send; nothing reached the channel. */
export class OutboundRefusedError extends Error {
  constructor(
    readonly guardId: string,
    readonly reason: string,
  ) {
    super(`Outbound send refused by ${guardId}`);
    this.name = 'OutboundRefusedError';
  }
}

const outboundGuards = new Map<string, OutboundGuard>();
const OUTBOUND_GUARD_ID = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/u;

export function registerOutboundGuard(id: string, guard: OutboundGuard): void {
  if (!OUTBOUND_GUARD_ID.test(id)) throw new Error(`Invalid outbound guard ID: ${id}`);
  if (outboundGuards.has(id)) throw new Error(`Outbound guard already registered: ${id}`);
  outboundGuards.set(id, guard);
}

/** Only an explicit allow from every guard lets a send through. */
export async function assertOutboundAllowed(send: OutboundSend): Promise<void> {
  for (const [id, guard] of outboundGuards) {
    let decision: OutboundGuardDecision;
    try {
      decision = await guard(send);
    } catch (err) {
      log.warn('Outbound guard threw — the send fails closed', { guardId: id, channelType: send.channelType, err });
      throw new Error(`Outbound guard ${id} failed; nothing was sent`, { cause: err });
    }
    if (decision.effect === 'allow') continue;
    throw new OutboundRefusedError(id, decision.reason);
  }
}

function guardAdapter(adapter: ChannelDeliveryAdapter): ChannelDeliveryAdapter {
  const disconnected = new Map<string, { readonly until: number; readonly error: ChannelNotConnectedError }>();
  return {
    async deliver(
      channelType,
      platformId,
      threadId,
      kind,
      content,
      files,
      instance,
      deliveryId,
      timestamp,
      sourceSessionId,
    ) {
      await assertOutboundAllowed({
        channelType,
        platformId,
        threadId,
        instance,
        kind,
        content,
        files,
        ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
      });
      // Claim before the async status read so closure cannot finish between that read and adapter entry.
      if (sourceSessionId !== undefined && deliveryId !== undefined && inflightDeliveries.has(sourceSessionId))
        claimChannelDelivery(sourceSessionId, deliveryId);
      if (sourceSessionId !== undefined && (await getSession(sourceSessionId))?.status !== 'active')
        throw new OutboundRefusedError('core:session-closed', 'The conversation that produced this message ended.');
      const key = instance ?? channelType;
      const unavailable = disconnected.get(key);
      if (unavailable !== undefined && unavailable.until > Date.now()) throw unavailable.error;
      disconnected.delete(key);
      let platformMessageId: string | undefined;
      try {
        platformMessageId = await adapter.deliver(
          channelType,
          platformId,
          threadId,
          kind,
          content,
          files,
          instance,
          deliveryId,
          timestamp,
        );
      } catch (error) {
        if (error instanceof ChannelNotConnectedError)
          disconnected.set(key, { until: Date.now() + ACTIVE_POLL_MS, error });
        throw error;
      }
      // Whatever reached the conversation (a reply, a reaction, a host's
      // approval request) ends the work each turn anchored there was showing.
      endTypingInConversation(channelType, platformId, threadId, instance);
      return platformMessageId;
    },
    ...(adapter.setTyping && { setTyping: adapter.setTyping.bind(adapter) }),
  };
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;
let activePolling = false;
let sweepPolling = false;

/**
 * Callbacks fired when the delivery adapter is first set (and again if it's
 * replaced). Lets modules that need the adapter at boot (e.g. approvals →
 * gateway approval handlers) hook in without core calling into the module directly.
 *
 * Not a general-purpose registry — narrow lifecycle hook only.
 */
type AdapterReadyCallback = (adapter: ChannelDeliveryAdapter) => void | Promise<void>;
const adapterReadyCallbacks: AdapterReadyCallback[] = [];

/** Current delivery adapter or null if not yet set. Modules use this in live
 *  message-flow handlers where the adapter is guaranteed to be set. For
 *  boot-time setup (before the adapter is ready), use onDeliveryAdapterReady.
 *  Its sends pass the outbound guards. */
export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function onDeliveryAdapterReady(cb: AdapterReadyCallback): void {
  adapterReadyCallbacks.push(cb);
  if (deliveryAdapter) {
    // Already set — fire immediately so late registrations still run.
    void Promise.resolve()
      .then(() => cb(deliveryAdapter as ChannelDeliveryAdapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

/**
 * Install the channel adapter and return its guarded form, which every host
 * caller should use so its sends pass the registered outbound guards too.
 */
export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter): ChannelDeliveryAdapter {
  const guarded = guardAdapter(adapter);
  deliveryAdapter = guarded;
  // Forward to the typing module so it can fire setTyping on its own
  // interval. Direct call, not a registry — typing is a default module.
  setTypingAdapter(adapter);
  for (const cb of adapterReadyCallbacks) {
    void Promise.resolve()
      .then(() => cb(guarded))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
  return guarded;
}

/** Start the active container poll loop (~1s). */
export function startActiveDeliveryPoll(): void {
  if (activePolling) return;
  activePolling = true;
  void pollActive();
}

/** Start the sweep poll loop (~60s). */
export function startSweepDeliveryPoll(): void {
  if (sweepPolling) return;
  sweepPolling = true;
  void pollSweep();
}

async function pollActive(): Promise<void> {
  if (!activePolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getRunningSessions(), { respectRetryAfter: true });
    activePoll.over();
  } catch (err) {
    activePoll.failed({ err });
  }

  if (!activePolling) return;
  setTimeout(() => void pollActive(), nextTickDelay(startedAt, ACTIVE_POLL_MS));
}

async function pollSweep(): Promise<void> {
  if (!sweepPolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getActiveSessions(), { respectRetryAfter: true });
    sweepPoll.over();
  } catch (err) {
    sweepPoll.failed({ err });
  }

  if (!sweepPolling) return;
  setTimeout(() => void pollSweep(), nextTickDelay(startedAt, SWEEP_POLL_MS));
}

/**
 * Fixed-rate cadence: the next tick starts `intervalMs` after this one
 * STARTED, never before this one ended (ticks don't overlap — the same
 * promise chain arms the next). A tick that overran its interval re-arms
 * after a short breather (a tenth of the interval) rather than spinning.
 */
function nextTickDelay(startedAt: number, intervalMs: number): number {
  return Math.max(Math.floor(intervalMs / 10), intervalMs - (Date.now() - startedAt));
}

/**
 * One poll tick's body: drain every listed session, DELIVERY_CONCURRENCY at a
 * time. A session whose drain throws (central lookup failed, mailbox
 * unavailable) is logged and skipped; it never costs the other sessions
 * their turn this tick.
 */
export async function deliverToSessions(
  sessions: readonly Session[],
  options: { readonly respectRetryAfter?: boolean } = {},
): Promise<void> {
  const results = await mapConcurrent(sessions, DELIVERY_CONCURRENCY, (session) => drainWithinTick(session, options));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      sessionDelivery.failed({ sessionId: sessions[i].id, err: result.reason }, sessions[i].id);
    }
  });
}

/** Drain a session, but hand it to the background past TICK_DRAIN_WAIT_MS. */
async function drainWithinTick(
  session: Session,
  options: { readonly respectRetryAfter?: boolean } = {},
): Promise<void> {
  const drain = deliverSessionMessages(session, options);
  if ((await settlesWithin(drain, TICK_DRAIN_WAIT_MS)) || backgroundDrains.size >= DELIVERY_CONCURRENCY) return drain;
  backgroundDrains.add(drain);
  void drain
    .catch((err) => sessionDelivery.failed({ sessionId: session.id, err }, session.id))
    .finally(() => backgroundDrains.delete(drain));
}

export async function deliverSessionMessages(
  session: Session,
  options: { readonly fromDoorbell?: boolean; readonly respectRetryAfter?: boolean } = {},
): Promise<void> {
  // Reject re-entry from a concurrent poll on the same session — see the
  // comment on inflightDeliveries above.
  if (inflightDeliveries.has(session.id)) {
    if (options.fromDoorbell) pendingRedrains.add(session.id);
    return;
  }
  let finished: () => void = () => undefined;
  inflightDeliveries.set(
    session.id,
    new Promise<void>((resolve) => {
      finished = resolve;
    }),
  );

  try {
    let current: Session = session;
    let fromDoorbell = options.fromDoorbell === true;
    let respectRetryAfter = fromDoorbell || options.respectRetryAfter === true;
    for (;;) {
      pendingRedrains.delete(current.id);
      const seen = await drainSession(current, respectRetryAfter);
      if (fromDoorbell && seen === 0 && !pendingRedrains.has(current.id)) {
        emptyDrainUntil.set(current.id, Date.now() + EMPTY_DRAIN_COOLDOWN_MS);
      } else if (seen > 0) {
        emptyDrainUntil.delete(current.id);
      }
      if (!pendingRedrains.has(current.id) || stoppingPolls) break;
      const fresh = await getSession(current.id);
      if (!fresh || fresh.status !== 'active') break;
      current = fresh;
      fromDoorbell = true;
      respectRetryAfter = true;
    }
    sessionDelivery.over(session.id);
  } finally {
    inflightDeliveries.delete(session.id);
    finished();
  }
}

function resolveActionConcurrency(msg: OutboundMessage, session: Session): 'serial' | 'parallel' | string {
  if (msg.kind !== 'system') return 'serial';
  let parsed: unknown;
  try {
    parsed = JSON.parse(msg.content);
  } catch (err) {
    if (err instanceof SyntaxError) return 'serial';
    throw err;
  }
  if (!isRecord(parsed) || typeof parsed.action !== 'string') return 'serial';
  const entry = deliveryActions.get(parsed.action);
  if (!entry?.concurrency || entry.concurrency === 'serial') return 'serial';
  if (entry.concurrency === 'parallel') return 'parallel';
  return entry.concurrency(parsed, session);
}

function activeSessionSlots(sessionId: string): number {
  const parked = overdueDeliveries.get(sessionId);
  const detached = inflightDetachedActions.get(sessionId);
  if (!parked || parked.size === 0) return detached?.size ?? 0;
  if (!detached || detached.size === 0) return parked.size;
  const union = new Set<string>(parked);
  for (const id of detached.keys()) union.add(id);
  return union.size;
}

function launchDetachedAction(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  firstDelivery: boolean,
  concurrencyKey: string | null,
): void {
  const sessionDetached = inflightDetachedActions.get(session.id) ?? new Map<string, Promise<void>>();
  inflightDetachedActions.set(session.id, sessionDetached);

  const keyTails =
    concurrencyKey !== null ? (detachedKeyTails.get(session.id) ?? new Map<string, Promise<void>>()) : undefined;
  if (keyTails && concurrencyKey !== null) detachedKeyTails.set(session.id, keyTails);
  const prior = concurrencyKey !== null ? (keyTails?.get(concurrencyKey) ?? Promise.resolve()) : Promise.resolve();

  const done = (async (): Promise<void> => {
    /* eslint-disable no-catch-all/no-catch-all -- detached actions must never leave unhandled rejections or poison key tails */
    try {
      await prior;
      if (stoppingPolls || (await getSession(session.id))?.status !== 'active') return;
      const send = deliverMessage(msg, session);
      if (!(await settlesWithin(send, DELIVERY_DEADLINE_MS))) {
        // Keep the in-flight entry and concurrency key tail held until the parked
        // send settles or is given up, so neither a same-key action nor a serial
        // barrier can overtake it while it is still running.
        await parkOverdueDelivery(msg, session, agentGroup, send, firstDelivery);
        detachedAction.over(deliveryIdFor(session.id, msg.id));
        return;
      }
      try {
        await completeDelivery(msg, session, agentGroup, await send, firstDelivery);
      } catch (err) {
        if ((await settleFailedSend(msg, session, agentGroup, err)) === 'given-up') {
          await reportGivenUp([msg], session, agentGroup);
        }
      } finally {
        finishChannelDelivery(session.id, deliveryIdFor(session.id, msg.id));
      }
      detachedAction.over(deliveryIdFor(session.id, msg.id));
    } catch (err) {
      detachedAction.failed({ messageId: msg.id, sessionId: session.id, err }, deliveryIdFor(session.id, msg.id));
    }
    /* eslint-enable no-catch-all/no-catch-all */
  })().finally(() => {
    const active = inflightDetachedActions.get(session.id);
    if (active) {
      active.delete(msg.id);
      if (active.size === 0) inflightDetachedActions.delete(session.id);
    }
    if (concurrencyKey !== null) {
      const tails = detachedKeyTails.get(session.id);
      if (tails?.get(concurrencyKey) === done) {
        tails.delete(concurrencyKey);
        if (tails.size === 0) detachedKeyTails.delete(session.id);
      }
    }
    if (capDeferredSessions.delete(session.id) && !stoppingPolls) {
      void notifySessionOutbound(session.id);
    }
  });

  sessionDetached.set(msg.id, done);
  if (keyTails && concurrencyKey !== null) keyTails.set(concurrencyKey, done);
}

async function waitForDetachedBarrier(sessionId: string): Promise<boolean> {
  const active = inflightDetachedActions.get(sessionId);
  if (!active || active.size === 0) return true;
  const barrier = [...active.values()];
  return settlesWithin(Promise.all(barrier), DELIVERY_DEADLINE_MS);
}

async function drainSession(session: Session, respectRetryAfter = false): Promise<number> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return 0;

  // Snapshot parked and active detached rows BEFORE reading the queue: a row
  // is recorded before leaving either set, so a row in flight reads as
  // tracked or delivered, never as neither.
  const parked = new Set(overdueDeliveries.get(session.id));
  if (parked.size >= MAX_PARKED_PER_SESSION) return 0;
  const activeDetached = new Set(inflightDetachedActions.get(session.id)?.keys() ?? []);

  // Read the queue in one short mailbox session, then deliver with NO
  // session held open: delivery handlers (agent-to-agent routing, approval
  // notifications, cli_request → dispatch) open their own sessions on this
  // same key, and implementations may serialize session() per key — holding
  // the session across delivery would deadlock them. Same re-entry class the
  // reconciler avoids around requestWake (see reconcile-session.ts).
  let firstDelivery: boolean;
  let pending: OutboundMessage[];
  try {
    const existing = await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) =>
      mailbox.getPendingDeliveries(),
    );
    mailboxWork.over(`${session.id}:delivery`);
    if (!existing) return 0;
    firstDelivery = existing.firstDelivery;
    pending = existing.pending.filter((candidate) => !parked.has(candidate.id) && !activeDetached.has(candidate.id));
  } catch (err) {
    mailboxWork.failed(
      { during: 'delivery', agentGroupId: agentGroup.id, sessionId: session.id, err },
      `${session.id}:delivery`,
    );
    return 0;
  }

  for (const hook of batchPreviewHooks) {
    try {
      await hook(
        pending.map(({ kind, content }) => ({ kind, content })),
        session,
      );
    } catch (err) {
      log.warn('Delivery batch-preview hook failed', { sessionId: session.id, err });
    }
  }

  // Delivery may set a row's thread for its send, so each row here is this drain's own copy.
  pending = pending.map((row) => ({ ...row }));
  // Rows given up on before a stop cut their report short: reported below, never sent again.
  const exhausted = pending.length > 0 ? await exhaustedAttempts(session.id) : new Set<string>();
  const deferred = respectRetryAfter && pending.length > 0 ? await deferredAttempts(session.id) : new Set<string>();
  const givenUp: OutboundMessage[] = [];
  let actionable = 0;
  let detachedPending = activeDetached.size > 0;
  for (const msg of pending) {
    if ((await getSession(session.id))?.status !== 'active') break;
    if (exhausted.has(msg.id)) {
      actionable += 1;
      givenUp.push(msg);
      continue;
    }
    if (deferred.has(msg.id)) continue;
    const mode = resolveActionConcurrency(msg, session);
    if (mode !== 'serial') {
      if (stoppingPolls) break;
      if (activeSessionSlots(session.id) >= MAX_PARKED_PER_SESSION) {
        capDeferredSessions.add(session.id);
        break;
      }
      actionable += 1;
      launchDetachedAction(msg, session, agentGroup, firstDelivery, mode === 'parallel' ? null : mode);
      detachedPending = true;
      continue;
    }
    actionable += 1;
    // Segment barrier: wait for any preceding detached actions in this session
    // before running a serial system action, chat reply, agent send, or task_log.
    if (!(await waitForDetachedBarrier(session.id))) break;
    if ((await getSession(session.id))?.status !== 'active') break;
    if (detachedPending && firstDelivery) {
      const refreshed = await withExistingMailboxSession(
        agentGroup.id,
        session.id,
        (mailbox) => mailbox.getPendingDeliveries().firstDelivery,
      );
      if (refreshed !== undefined) firstDelivery = refreshed;
      detachedPending = false;
    }
    const send = deliverMessage(msg, session);
    if (!(await settlesWithin(send, DELIVERY_DEADLINE_MS))) {
      void parkOverdueDelivery(msg, session, agentGroup, send, firstDelivery);
      // Later rows wait for the next tick, so a stuck channel costs this
      // session one deadline per tick at most. What this pass gave up on is
      // still reported below.
      break;
    }
    try {
      await completeDelivery(msg, session, agentGroup, await send, firstDelivery);
      firstDelivery = false;
    } catch (err) {
      if ((await settleFailedSend(msg, session, agentGroup, err)) === 'given-up') givenUp.push(msg);
    } finally {
      finishChannelDelivery(session.id, deliveryIdFor(session.id, msg.id));
    }
  }

  // Once per pass, after it: one report however many rows gave up together.
  await reportGivenUp(givenUp, session, agentGroup);
  return actionable;
}

/** True when `promise` settles, either way, within `ms`. Never rejects. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Throws only if marking fails. */
async function completeDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  platformMsgId: string | undefined,
  firstDelivery: boolean,
): Promise<void> {
  await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) =>
    mailbox.markDelivered(msg.id, platformMsgId ?? null),
  );
  await clearAttemptRow(msg.id);
  // Recorded: a cleanup waiting on this send need not wait for the hooks too.
  finishChannelDelivery(session.id, deliveryIdFor(session.id, msg.id));
  if (msg.kind !== 'system' && msg.channelType !== 'agent') {
    pauseTypingRefreshAfterDelivery(session.id);
    if (msg.kind !== 'task_log') {
      // Cross-session context: echo the delivered reply into the
      // conversation's recently active sibling sessions. Unawaited — the
      // next part of a multi-part reply must not wait on ambient writes.
      void fanOutboundMessage(
        {
          id: msg.id,
          kind: msg.kind,
          platform_id: msg.platformId,
          channel_type: msg.channelType,
          content: msg.content,
          platform_message_id: platformMsgId,
        },
        session,
        agentGroup,
      );
      for (const hook of postDeliveryHooks) {
        try {
          await hook(msg, session, { firstDelivery });
        } catch (err) {
          log.warn('Post-delivery hook failed', { messageId: msg.id, sessionId: session.id, err });
        }
      }
    }
  }
}

/**
 * A send that failed. An unconnected channel retries next tick without
 * counting an attempt, a refusal closes the row (closeRefused), anything else
 * counts one. 'given-up' means the attempts are spent: the caller reports the
 * row (reportGivenUp). Never throws.
 */
async function settleFailedSend(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  err: unknown,
): Promise<'retry' | 'refused' | 'given-up'> {
  if (err instanceof ChannelNotConnectedError) return 'retry';
  if (err instanceof OutboundRefusedError) {
    await closeRefused(msg, session, agentGroup.id, err);
    return 'refused';
  }
  const attempts = await recordAttemptRow(msg.id, session.id, err);
  if (attempts !== null && attempts >= MAX_DELIVERY_ATTEMPTS) {
    log.error('Message delivery failed permanently, giving up', {
      messageId: msg.id,
      sessionId: session.id,
      attempts,
      err,
    });
    return 'given-up';
  }
  log.warn('Message delivery failed, will retry', {
    messageId: msg.id,
    sessionId: session.id,
    // null: the bookkeeping write itself failed; count unknown this tick.
    attempt: attempts,
    maxAttempts: MAX_DELIVERY_ATTEMPTS,
    err,
  });
  return 'retry';
}

/**
 * Tell the delivery-failed hooks, then record the rows failed; returns the
 * ids recorded. The report comes before the record: a stop between them
 * leaves the rows pending with their attempts spent, and the next pass
 * reports them again instead of losing the report. Never throws.
 */
async function reportGivenUp(
  rows: readonly OutboundMessage[],
  session: Session,
  agentGroup: AgentGroup,
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  for (const hook of deliveryFailedHooks) {
    /* eslint-disable no-catch-all/no-catch-all -- a failing hook must never affect the recorded failure or other hooks */
    try {
      await hook(rows, session);
    } catch (err) {
      log.warn('Delivery-failed hook failed', { sessionId: session.id, err });
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  return recordGivenUp(rows, session, agentGroup);
}

/** Record given-up rows failed; returns the ids recorded. Never throws. */
async function recordGivenUp(
  rows: readonly OutboundMessage[],
  session: Session,
  agentGroup: AgentGroup,
): Promise<Set<string>> {
  const recorded = new Set<string>();
  for (const msg of rows) {
    try {
      await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => mailbox.markDeliveryFailed(msg.id));
      await clearAttemptRow(msg.id);
      recorded.add(msg.id);
    } catch (markErr) {
      log.warn('Failed to record permanent delivery failure', {
        messageId: msg.id,
        sessionId: session.id,
        err: markErr,
      });
    }
  }
  return recorded;
}

/**
 * Release a parked row given up on once its failure is recorded. Until then it
 * stays parked with its claim, because no attempt marks it spent: unparked, the
 * next drain would send it again while its first send may still land.
 */
function releaseGivenUp(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  recorded: Set<string>,
  onReleased?: () => void,
): void {
  if (recorded.has(msg.id)) {
    finishChannelDelivery(session.id, deliveryIdFor(session.id, msg.id));
    unparkDelivery(session.id, msg.id);
    onReleased?.();
    return;
  }
  setTimeout(() => {
    void recordGivenUp([msg], session, agentGroup).then((again) =>
      releaseGivenUp(msg, session, agentGroup, again, onReleased),
    );
  }, GIVEN_UP_RECORD_RETRY_MS).unref();
}

/**
 * Recorded as not delivered (the mailbox's terminal `failed` status), so it
 * is never retried, and the agent that wrote it is told why. Nothing else
 * follows: no cross-session copy and no post-delivery or delivery-failed
 * hook, because nothing was sent and nothing failed. A row that cannot be
 * recorded stays queued; the guard judges it again on the next poll, and the
 * agent is told then.
 */
async function closeRefused(
  msg: OutboundMessage,
  session: Session,
  agentGroupId: string,
  refusal: OutboundRefusedError,
): Promise<void> {
  log.warn('Outbound message refused', { messageId: msg.id, sessionId: session.id, guardId: refusal.guardId });
  /* eslint-disable no-catch-all/no-catch-all -- a refusal's bookkeeping must never break delivery of the rows after it */
  try {
    await withExistingMailboxSession(agentGroupId, session.id, (mailbox) => mailbox.markDeliveryFailed(msg.id));
  } catch (err) {
    log.warn('Failed to record a refused delivery — it is judged again next poll', {
      messageId: msg.id,
      sessionId: session.id,
      err,
    });
    return;
  }
  await clearAttemptRow(msg.id);
  try {
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: `refused-${msg.id}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        text: `Your message was not sent: ${refusal.reason}`,
        sender: 'system',
        senderId: 'system',
      }),
    });
    const fresh = await getSession(session.id);
    if (fresh?.status === 'active') await requestWake(fresh, 'inbound-message');
  } catch (err) {
    log.error('Could not tell the agent its message was refused', { messageId: msg.id, sessionId: session.id, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Park a send past its deadline; overdueDeliveries says what happens to the row next. */
function parkOverdueDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  send: Promise<string | undefined>,
  firstDelivery: boolean,
): Promise<void> {
  let resolveParked!: () => void;
  const parkedSettled = new Promise<void>((resolve) => {
    resolveParked = resolve;
  });
  overdueDeliveries.set(session.id, (overdueDeliveries.get(session.id) ?? new Set<string>()).add(msg.id));
  const context = {
    messageId: msg.id,
    sessionId: session.id,
    channelType: msg.channelType,
    deadlineMs: DELIVERY_DEADLINE_MS,
  };
  // A system row is a host action (an agent's image rebuild runs for
  // minutes), so a long one is expected, not a stuck channel.
  if (msg.kind === 'system')
    log.info('System action still running past the delivery deadline, parked until it settles', context);
  else log.warn('Message delivery passed its deadline, parked until the send settles', context);

  // The give-up is reported as a row whose attempts are spent, so whoever was
  // waiting for the message hears it did not go out. Once it is recorded its
  // channel claim goes too, so a conversation cleanup waiting on it resumes.
  let gaveUp = false;
  const giveUp = setTimeout(() => {
    gaveUp = true;
    log.error('Parked delivery never settled, giving it up', {
      messageId: msg.id,
      sessionId: session.id,
      giveUpMs: OVERDUE_GIVE_UP_MS,
    });
    void reportGivenUp([msg], session, agentGroup).then((recorded) =>
      releaseGivenUp(msg, session, agentGroup, recorded, resolveParked),
    );
  }, OVERDUE_GIVE_UP_MS);
  giveUp.unref();

  // After the give-up the row is recorded and released there, so a settle changes nothing.
  void send
    .finally(() => clearTimeout(giveUp))
    .then(async (platformMsgId) => {
      if (gaveUp) {
        log.warn('Parked send landed after the give-up, the row stays marked failed', {
          messageId: msg.id,
          sessionId: session.id,
          platformMsgId,
        });
        return;
      }
      await completeDelivery(msg, session, agentGroup, platformMsgId, firstDelivery);
      log.info('Overdue message delivery landed', { messageId: msg.id, sessionId: session.id });
    })
    .catch(async (err) => {
      if (gaveUp) return;
      if ((await settleFailedSend(msg, session, agentGroup, err)) === 'given-up')
        await reportGivenUp([msg], session, agentGroup);
    })
    .finally(() => {
      if (gaveUp) return;
      finishChannelDelivery(session.id, deliveryIdFor(session.id, msg.id));
      unparkDelivery(session.id, msg.id);
      resolveParked();
    });
  return parkedSettled;
}

async function deliverMessage(
  msg: {
    id: string;
    kind: string;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
    inReplyTo: string | null;
    timestamp: string;
  },
  session: Session,
): Promise<string | undefined> {
  if (!deliveryAdapter) {
    log.warn('No delivery adapter configured, dropping message', { id: msg.id });
    return;
  }

  const content = JSON.parse(msg.content);

  // System actions — handle internally (cli_request, etc.)
  if (msg.kind === 'system') {
    await handleSystemAction(content, session);
    return;
  }

  // Task-run log: the runner mirrors a run's final text here (one-door
  // delivery — final text never reaches a channel; the send_message tool is
  // the only delivery path from a task session). Append to the series log,
  // never deliver. The caller marks it delivered so it isn't retried.
  if (msg.kind === 'task_log') {
    if (session.messaging_group_id === null && isTaskThread(session.thread_id) && session.thread_id) {
      const series = session.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
      try {
        await appendRunLog(session.agent_group_id, series, typeof content.text === 'string' ? content.text : '');
      } catch (err) {
        log.warn('Failed to append task run log', { id: msg.id, sessionId: session.id, err });
      }
    } else {
      log.warn('task_log row outside a task session — ignoring', { id: msg.id, sessionId: session.id });
    }
    return;
  }

  // Agent-to-agent — route to target session via the agent-to-agent module.
  // Guarded by the channel_type check. If the module isn't installed the
  // `agent_destinations` table won't exist and `routeAgentMessage`'s permission
  // check will throw, which falls into the normal retry → mark-failed path.
  if (msg.channelType === 'agent') {
    if (!(await hasTable(getDb(), 'agent_destinations'))) {
      throw new Error(`agent-to-agent module not installed — cannot route message ${msg.id}`);
    }
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    await routeAgentMessage(
      {
        id: msg.id,
        platform_id: msg.platformId,
        content: msg.content,
        in_reply_to: msg.inReplyTo,
        thread_id: msg.threadId,
      },
      session,
    );
    return;
  }

  // Permission check: the source agent must be allowed to deliver to this
  // channel destination. Two ways it passes:
  //
  //   1. The target is the session's own origin chat (session.messaging_group_id
  //      matches). An agent can always reply to the chat it was spawned from;
  //      requiring a destinations row for the obvious case is a footgun.
  //
  //   2. Otherwise, the agent must have an explicit agent_destinations row
  //      targeting that messaging group. createMessagingGroupAgent() inserts
  //      these automatically when wiring, so an operator wiring additional
  //      chats to the agent doesn't need a separate ACL step.
  //
  // Failures throw — unlike a silent `return`, an Error falls into the retry
  // path in deliverSessionMessages and eventually marks the message as failed
  // (instead of marking it delivered when nothing was actually delivered,
  // which was the pre-refactor bug).
  let deliverInstance: string | undefined;
  let originThread = false;
  if (msg.channelType && msg.platformId) {
    // Resolve the messaging group ORIGIN-SESSION-FIRST: when the message
    // targets the session's own chat address, the origin row wins even if
    // sibling instances share the same (channel_type, platform_id) — so the
    // reply goes out through the instance the message came in on. Otherwise
    // prefer the sender's own destination-mapped instance (correct even when
    // sibling instances share the same channel address), falling back to the
    // by-platform lookup (default-instance-first) when the sender has no
    // matching destination.
    const originMg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
    const mg =
      originMg && originMg.channel_type === msg.channelType && originMg.platform_id === msg.platformId
        ? originMg
        : ((await getMessagingGroupForOwnDestination(session.agent_group_id, msg.channelType, msg.platformId)) ??
          (await getMessagingGroupByPlatform(msg.channelType, msg.platformId)));
    if (!mg) {
      throw new Error(`unknown messaging group for ${msg.channelType}/${msg.platformId} (message ${msg.id})`);
    }
    if (mg.detached_at) {
      // The bot was removed from this conversation (a channel membership
      // module stamps detached_at when the bot leaves). Fail into the retry
      // path rather than sending into a channel that will reject us; rejoin
      // clears the stamp.
      throw new Error(
        `messaging group ${mg.id} is detached (bot removed from ${mg.channel_type}/${mg.platform_id} at ${mg.detached_at})`,
      );
    }
    const isOriginChat = session.messaging_group_id === mg.id;
    // Guarded: without the agent-to-agent module, `agent_destinations`
    // doesn't exist and we permit all non-origin channel sends (the
    // origin-chat case is always allowed regardless). Inlined SQL instead
    // of importing `hasDestination` so core doesn't depend on the module.
    if (!isOriginChat && (await hasTable(getDb(), 'agent_destinations'))) {
      const row = await getDb().get(
        'SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = ? AND target_id = ? LIMIT 1',
        session.agent_group_id,
        'channel',
        mg.id,
      );
      if (!row) {
        throw new Error(
          `unauthorized channel destination: ${session.agent_group_id} cannot send to ${mg.channel_type}/${mg.platform_id}`,
        );
      }
    }
    deliverInstance = mg.instance;
    // A task run's send to the chat it was asked from goes back into the thread it was asked in.
    const threadId = msg.threadId === null ? await taskOriginThread(session, mg.id) : null;
    if (threadId) {
      msg.threadId = threadId;
      originThread = true;
    }
  }

  // Container-originated channel rows come from untrusted outbound.db state.
  // Reject host-only protocol fields and allowlist container edits so a
  // compromised container cannot hijack open approval messages or spoof
  // host-authored terminal cards.
  const record = isRecord(content) ? content : null;
  const isEdit = record?.operation === 'edit';
  let sanitizedEditContent: string | undefined;
  if (isEdit) {
    if (msg.kind !== 'chat') {
      throw new OutboundRefusedError('core:container-edit', 'Agents can only edit plain chat messages.');
    }
    if (
      hasOwnDefined(record, 'questionId') ||
      hasOwnDefined(record, 'terminalCard') ||
      hasOwnDefined(record, 'requirePresentation')
    ) {
      throw new OutboundRefusedError('core:container-edit', 'Agents cannot supply host-only fields in a message edit.');
    }
    if (typeof record.messageId !== 'string' || typeof record.text !== 'string') {
      throw new OutboundRefusedError('core:container-edit', 'A message edit must specify a message id and text.');
    }
    const platformMessageId = stripAgentGroupSuffix(record.messageId, session.agent_group_id);
    if (platformMessageId.length === 0) {
      throw new OutboundRefusedError('core:container-edit', 'A message edit must specify a message id and text.');
    }
    if (msg.channelType && msg.platformId && (await hasTable(getDb(), 'pending_approvals'))) {
      const approvalRow = await getDb().get(
        'SELECT 1 FROM pending_approvals WHERE platform_message_id = ? AND (channel_type IS NULL OR channel_type = ?) AND (platform_id IS NULL OR platform_id = ?) LIMIT 1',
        platformMessageId,
        msg.channelType,
        msg.platformId,
      );
      if (approvalRow) {
        throw new OutboundRefusedError('core:container-edit', 'Agents cannot edit a host approval message.');
      }
    }
    sanitizedEditContent = JSON.stringify({
      operation: 'edit',
      messageId: platformMessageId,
      text: record.text,
    });
  } else if (
    record !== null &&
    (hasOwnDefined(record, 'terminalCard') || hasOwnDefined(record, 'requirePresentation'))
  ) {
    throw new OutboundRefusedError(
      'core:container-outbound',
      'Agents cannot supply host-only fields in an outbound message.',
    );
  }

  // The agent names its own question, and an answer resolves by that id
  // alone: getAskQuestionRender reads a pending question before any approval,
  // so a question carrying any open request's id would let a plain "yes" to
  // it decide that request. Refused before anything is stored or posted. The
  // one taken id it may carry is its own — the pending question this same row
  // stored on an earlier attempt whose send then failed.
  if (!isEdit && content.type === 'ask_question' && content.questionId) {
    const questionId = content.questionId as string;
    if (await getAskQuestionRender(questionId)) {
      const stored = await getPendingQuestion(questionId);
      if (stored?.session_id !== session.id || stored.message_out_id !== msg.id) {
        throw new Error(`question id ${questionId} already names an open request (message ${msg.id})`);
      }
    }
  }

  // Track pending questions for ask_user_question flow.
  // Guarded: without the interactive module, `pending_questions` doesn't
  // exist and we skip persistence — the card still delivers to the user,
  // but the response path has nowhere to land and will log unclaimed.
  // The agent waits timeoutSeconds for the answer; past the deadline stored
  // here, counted from now, the question takes no answer.
  if (
    !isEdit &&
    content.type === 'ask_question' &&
    content.questionId &&
    (await hasTable(getDb(), 'pending_questions'))
  ) {
    const title = content.title as string | undefined;
    const rawOptions = content.options as unknown;
    const timeoutSeconds = content.timeoutSeconds as unknown;
    if (
      !title ||
      !Array.isArray(rawOptions) ||
      typeof timeoutSeconds !== 'number' ||
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds <= 0
    ) {
      log.error('ask_question missing required title/options/timeoutSeconds — not persisting', {
        questionId: content.questionId,
      });
    } else {
      const askedAt = Date.now();
      const inserted = await createPendingQuestion({
        question_id: content.questionId,
        session_id: session.id,
        message_out_id: msg.id,
        platform_id: msg.platformId,
        channel_type: msg.channelType,
        thread_id: msg.threadId,
        title,
        question: typeof content.question === 'string' ? content.question : '',
        options: normalizeOptions(rawOptions as never),
        deadline: new Date(askedAt + timeoutSeconds * 1000).toISOString(),
        created_at: new Date(askedAt).toISOString(),
      });
      if (inserted) {
        log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
      }
    }
  }

  // Channel delivery
  if (!msg.channelType || !msg.platformId) {
    log.warn('Message missing routing fields', { id: msg.id });
    return;
  }

  // Read file attachments from outbox if the content declares files.
  // File I/O lives in session-manager.ts (symmetric with inbound
  // extractAttachmentFiles) — delivery just hands buffers to the adapter.
  const files =
    !isEdit && Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  let platformMsgId: string | undefined;
  // One send; a post into a deleted origin thread goes once more, at the chat's top level with a note.
  for (const topLevel of [false, true]) {
    // Agent-asked questions keep their own markup; host-built cards never come
    // through here, so only they get a channel's card-text escape.
    const deliveredContent = withThreadGoneNote(
      topLevel,
      content,
      sanitizedEditContent !== undefined
        ? sanitizedEditContent
        : content.type === 'ask_question'
          ? JSON.stringify({ ...content, fromAgent: true })
          : withPlatformMessageId(content, msg.content, session.agent_group_id),
    );
    // A row id is unique only within its session's mailbox; the session id makes it unique host-wide.
    const deliveryId = deliveryIdFor(session.id, msg.id);
    try {
      platformMsgId = await deliveryAdapter.deliver(
        msg.channelType,
        msg.platformId,
        msg.threadId,
        msg.kind,
        deliveredContent,
        files,
        deliverInstance,
        deliveryId,
        msg.timestamp,
        session.id,
      );
      break;
    } catch (err) {
      // Only a thread the host chose, and only a new post: anything else keeps its normal retry.
      if (topLevel || !originThread || !isThreadNotFoundError(err) || content.operation !== undefined) throw err;
      log.warn('Origin thread deleted; falling back to top-level channel', { id: msg.id, threadId: msg.threadId });
      msg.threadId = null; // this delivery's own copy: the host set its thread above
    }
  }
  // A question posted at the top level is answered there: only once it has landed, and only its own row.
  if (
    originThread &&
    msg.threadId === null &&
    content.type === 'ask_question' &&
    content.questionId &&
    (await hasTable(getDb(), 'pending_questions'))
  ) {
    await getDb().run(
      'UPDATE pending_questions SET thread_id = NULL WHERE question_id = ? AND session_id = ? AND message_out_id = ?',
      content.questionId,
      session.id,
      msg.id,
    );
  }
  log.info('Message delivered', {
    id: msg.id,
    channelType: msg.channelType,
    platformId: msg.platformId,
    platformMsgId,
    fileCount: files?.length,
  });

  clearOutbox(session.agent_group_id, session.id, msg.id);

  return platformMsgId;
}

/**
 * The thread a task run's send to `messagingGroupId` goes into: the one the task
 * was asked from, read from the task row the host wrote, and only for that chat.
 */
async function taskOriginThread(session: Session, messagingGroupId: string): Promise<string | null> {
  if (!session.thread_id || !isTaskThread(session.thread_id)) return null;
  const series = session.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
  const raw = await withExistingMailboxSession(session.agent_group_id, session.id, (db) => db.getTask(series)?.content);
  if (!raw) return null;
  const task = parseTaskContent(raw);
  if (!task.originThreadId) return null;
  const originChat =
    task.originMessagingGroupId ??
    (task.originSessionId ? ((await getSession(task.originSessionId))?.messaging_group_id ?? null) : null);
  return originChat === messagingGroupId ? task.originThreadId : null;
}

const THREAD_GONE_NOTE = '_(Posted here because the original thread was deleted.)_';

/** The send as posted: at the chat's top level after a deleted thread, with a note saying why. */
function withThreadGoneNote(topLevel: boolean, content: Record<string, unknown>, deliveredContent: string): string {
  if (!topLevel) return deliveredContent;
  const noted = (text: unknown): string =>
    typeof text === 'string' && text ? `${THREAD_GONE_NOTE}\n\n${text}` : THREAD_GONE_NOTE;
  if (content.type === 'ask_question') {
    const card = JSON.parse(deliveredContent) as Record<string, unknown>;
    return JSON.stringify({ ...card, question: noted(card.question) });
  }
  // The field the channel posts as the message body (markdown wins). A files-only send goes as is: a note
  // would make Slack's one upload two calls, and a retry after the second fails would upload the file again.
  const key = content.markdown ? 'markdown' : 'text';
  if (!content[key]) return deliveredContent;
  return JSON.stringify({ ...content, [key]: noted(content[key]) });
}

/**
 * Post-delivery hooks.
 *
 * Registered modules observe each successfully delivered user-facing
 * message (non-system, non-agent, non-task_log) right after it is marked
 * delivered, with a first-delivery flag. This gives channel modules a
 * supported seam for one-time follow-through on a session's first outbound
 * message (e.g. onboarding affordances) without hardcoding platform
 * behavior in the delivery core.
 *
 * Hooks are decoration only: each invocation is wrapped in try/catch, so a
 * failing hook can never affect delivery, markDelivered, or retries.
 */
export interface PostDeliveryInfo {
  /**
   * True when this is the first message ever marked delivered in this
   * session. One row carries it, except while rows sent before any landed
   * are parked past their delivery deadline: each of those, and the next
   * row that goes out, can carry it too. Every delivered row counts toward
   * the flag (including system rows the hook itself never fires for); the
   * hook only ever observes user-facing rows.
   */
  firstDelivery: boolean;
}

export type PostDeliveryHook = (msg: OutboundMessage, session: Session, info: PostDeliveryInfo) => void | Promise<void>;

const postDeliveryHooks: PostDeliveryHook[] = [];

export function registerPostDeliveryHook(hook: PostDeliveryHook): void {
  postDeliveryHooks.push(hook);
}

/**
 * Delivery-failed hooks.
 *
 * Registered modules hear, once per delivery pass, about every row that pass
 * gave up on after MAX_DELIVERY_ATTEMPTS, of any kind, so the hook decides
 * which failures matter and who hears about them. A parked send that fails
 * its last attempt late, or never settles within OVERDUE_GIVE_UP_MS, is
 * reported on its own. A refused row never reaches them: a refusal is an
 * outcome the sending agent is told about, not a failure.
 *
 * They hear before the failure is recorded, so a stop in between never loses
 * the report: the next pass reports those rows again. A hook may therefore
 * hear a row more than once, and must be safe to repeat.
 *
 * Like post-delivery hooks, each invocation is isolated: a failing hook can
 * never affect delivery, the recorded failure, or the hooks after it.
 */
export type DeliveryFailedHook = (failed: readonly OutboundMessage[], session: Session) => void | Promise<void>;

const deliveryFailedHooks: DeliveryFailedHook[] = [];

export function registerDeliveryFailedHook(hook: DeliveryFailedHook): void {
  deliveryFailedHooks.push(hook);
}

/**
 * Delivery action registry.
 *
 * Modules register handlers for system-kind outbound message actions via
 * `registerDeliveryAction`. Unknown actions log "Unknown system action".
 *
 * Privileged delivery actions (create_agent, install_packages,
 * add_mcp_server) register with a guard spec: every path to the handler body
 * — dispatch, approved replay, test lookup — goes through the guard consult
 * (allow / hold / deny), so there is no unguarded route to it. On approve,
 * the continuation re-enters the same entry carrying the approval row as its
 * grant (`reenterGuardedDeliveryAction`), so the structural checks are
 * re-run live. Plain actions (the cli_request bridge — its inner
 * commands are guarded at dispatch) register with an
 * explicit `unguarded(<reason>)` declaration instead of a spec — omission is
 * not representable, so the decision to run unguarded is visible, and
 * justified, at the registration site.
 */
/**
 * Handlers run with NO mailbox session held — they (and anything they call,
 * e.g. writeSessionMessage or dispatch) open their own sessions. Never
 * accept or capture an open MailboxSession here: implementations may
 * serialize session() per key, and a held session would deadlock them.
 */
export type DeliveryActionHandler = (content: Record<string, unknown>, session: Session) => Promise<void>;

/**
 * Opt-in concurrency policy for a system delivery action.
 * Default (`'serial'`): full segment barrier before and after execution.
 * `'parallel'`: runs detached in parallel with sibling opt-in actions; `markDelivered` is deferred until completion.
 * Function returning a domain string key (e.g. `app:<serverKey>`): serializes per key, parallel across distinct keys.
 */
export type DeliveryActionConcurrency =
  'serial' | 'parallel' | ((content: Record<string, unknown>, session: Session) => 'serial' | 'parallel' | string);

export interface DeliveryActionOptions {
  readonly concurrency?: DeliveryActionConcurrency;
}

type DeliveryEntry =
  | { guard: Unguarded; handler: DeliveryActionHandler; concurrency?: DeliveryActionConcurrency }
  | { guard: DeliveryGuardSpec; handler: GuardedDeliveryHandler; concurrency?: DeliveryActionConcurrency };

const deliveryActions = new Map<string, DeliveryEntry>();

function isUnguardedEntry(entry: DeliveryEntry): entry is Extract<DeliveryEntry, { guard: Unguarded }> {
  return isUnguarded(entry.guard);
}

/** See the batch-preview invocation in the delivery poll for semantics. */
type DeliveryBatchPreviewHook = (
  batch: Array<{ kind: string; content: string }>,
  session: Session,
) => void | Promise<void>;
const batchPreviewHooks: DeliveryBatchPreviewHook[] = [];
export function registerDeliveryBatchPreview(hook: DeliveryBatchPreviewHook): void {
  batchPreviewHooks.push(hook);
}

export function registerDeliveryAction(
  action: string,
  handler: DeliveryActionHandler,
  unguardedDecl: Unguarded,
  options?: DeliveryActionOptions,
): void;
export function registerDeliveryAction(
  action: string,
  handler: GuardedDeliveryHandler,
  spec: DeliveryGuardSpec,
  options?: DeliveryActionOptions,
): void;
export function registerDeliveryAction(
  action: string,
  handler: DeliveryActionHandler | GuardedDeliveryHandler,
  guardDecl: DeliveryGuardSpec | Unguarded,
  options?: DeliveryActionOptions,
): void {
  const existing = deliveryActions.get(action);
  if (existing) {
    // Replacing a guard-wrapped action with an unguarded handler would
    // disarm the guard while its catalog entry still exists — refuse. A
    // skill that wants to extend a guarded action must compose at the
    // module's exported functions instead, or re-register with a guard spec
    // of its own.
    if (isUnguarded(guardDecl) && !isUnguardedEntry(existing)) {
      throw new Error(
        `delivery action "${action}" is guard-wrapped; re-registering it without a guard spec would disarm the guard`,
      );
    }
    log.warn('Delivery action handler overwritten', { action });
  }
  // The overloads pair each handler shape with its declaration; the merged
  // implementation signature erases that pairing, hence the one cast.
  deliveryActions.set(action, { guard: guardDecl, handler, concurrency: options?.concurrency } as DeliveryEntry);
}

/**
 * Approve continuation for a guard-wrapped delivery action: re-enter the
 * entry with the approval row as the grant. The guard treats the grant as
 * hold-satisfied but re-runs the structural checks, so approve-then-revoke
 * does not execute. Domains register this as their approval handler in the
 * same line that registers the action.
 */
export function reenterGuardedDeliveryAction(action: string) {
  return async (ctx: { session: Session; payload: Record<string, unknown>; approval: PendingApproval }) => {
    const entry = deliveryActions.get(action);
    if (!entry || isUnguardedEntry(entry)) {
      log.warn('Approved replay for an action that is not guard-wrapped — dropping', { action });
      return;
    }
    await runGuarded(action, entry.guard, entry.handler, ctx.payload, ctx.session, ctx.approval);
  };
}

/**
 * The invocable for a registered action — the raw handler for unguarded
 * entries, the guard-consulting path for guarded ones. Dispatch and tests
 * both come through here; there is no route around the guard.
 */
export function getDeliveryAction(action: string): DeliveryActionHandler | undefined {
  const entry = deliveryActions.get(action);
  if (!entry) return undefined;
  if (isUnguardedEntry(entry)) return entry.handler;
  return (content, session) => runGuarded(action, entry.guard, entry.handler, content, session, null);
}

/**
 * Handle system actions from the container agent.
 * These are written to messages_out because the container can't write to inbound.db.
 * The host applies them to inbound.db here.
 */
async function handleSystemAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action });

  const registered = getDeliveryAction(action);
  if (registered) {
    await registered(content, session);
    return;
  }

  log.warn('Unknown system action', { action });
}

/**
 * Stop both polls, then wait up to `maxWaitMs` for delivery passes already
 * under way: the host closes the DB next, and a pass cut short would lose
 * what it was about to record.
 */
export async function stopDeliveryPolls(maxWaitMs = STOP_WAIT_MS): Promise<void> {
  activePolling = false;
  sweepPolling = false;
  stoppingPolls = true;
  capDeferredSessions.clear();
  for (const sessionId of [...wakeWatchers.keys()]) stopSessionWakeWatcher(sessionId);
  try {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const running: Promise<void>[] = [...inflightDeliveries.values()];
      for (const detached of inflightDetachedActions.values()) {
        for (const promise of detached.values()) running.push(promise);
      }
      if (running.length === 0) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let bound: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        Promise.allSettled(running).then(() => false),
        new Promise<true>((resolve) => {
          bound = setTimeout(() => resolve(true), remaining);
        }),
      ]);
      clearTimeout(bound);
      if (timedOut) return;
    }
  } finally {
    stoppingPolls = false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwnDefined(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

function stripAgentGroupSuffix(messageId: string, agentGroupId: string): string {
  const suffix = `:${agentGroupId}`;
  return messageId.endsWith(suffix) ? messageId.slice(0, -suffix.length) : messageId;
}

/**
 * The router stores inbound rows as `<platform message id>:<agent group id>`
 * (see messageIdForAgent in router.ts), and the agent's add_reaction tool
 * hands that row id back as the target. The platform only knows the part
 * before the suffix — Telegram answers "message to react not found" — so
 * strip it before the adapter sees the operation.
 */
export function withPlatformMessageId(content: unknown, raw: string, agentGroupId: string): string {
  if (!content || typeof content !== 'object') return raw;
  const { operation, messageId } = content as { operation?: unknown; messageId?: unknown };
  if (!operation || typeof messageId !== 'string') return raw;
  const stripped = stripAgentGroupSuffix(messageId, agentGroupId);
  if (stripped === messageId) return raw;
  return JSON.stringify({ ...content, messageId: stripped });
}
