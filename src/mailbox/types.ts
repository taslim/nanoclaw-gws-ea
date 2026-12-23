import type {
  ContainerRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundWrite,
  InboundRecord,
  InboundStatus,
  OutboundRecord,
  OutboundDelivery,
  ProcessingAckRecord,
  SessionRoutingRecord,
  TaskRecord as CanonicalTaskRecord,
  TaskWrite,
} from './model.js';

export type {
  ContainerRecord,
  DeliveryRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundRecord,
  InboundStatus,
  InboundWrite,
  IsoTimestamp,
  OutboundDelivery,
  OutboundRecord,
  OutboundWrite,
  ProcessingAckRecord,
  ProcessingStatus,
  SessionRoutingRecord,
  StateRecord,
  TaskStatus,
  TaskWrite,
} from './model.js';

export interface MailboxSessionKey {
  agentGroupId: string;
  sessionId: string;
}

export interface HeldReleaseOptions {
  readonly preserveTriggers?: boolean;
  readonly preserveProcessAfter?: boolean;
}

export type ProcessingAck = ProcessingAckRecord;
export type Destination = DestinationRecord;
export type SessionRouting = SessionRoutingRecord;
export type InboundMessage = InboundWrite;
export type DirectOutboundMessage = DirectOutboundWrite;

export interface MessageRetry {
  id: string;
  tries: number;
  processAfter: string | null;
  /** Where the message came from, for the hooks told the host gave up on it (src/reconcile-session.ts). */
  kind: string;
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
}

/** An inbound message as it arrived; its content names its sender, and `seriesId` the series a task belongs to. */
export interface InboundOrigin {
  id: string;
  kind: string;
  seriesId: string | null;
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  content: string;
}

export interface WaitingMessage {
  id: string;
  /** Attempts so far: a retried message waits out its backoff. */
  tries: number;
  processAfter: string;
}

export interface InboundRoute {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
}

/** A due trigger message, with the later of its timestamp and process_after. */
export interface DueMessage {
  messageId: string;
  dueSince: string;
}

export interface ProcessingClaim {
  messageId: string;
  statusChanged: string;
}

export type ContainerState = Omit<ContainerRecord, 'updatedAt'>;
export type OutboundMessage = OutboundDelivery;
export type Task = TaskWrite;

export interface TaskUpdate {
  prompt?: string;
  script?: string | null;
  recurrence?: string | null;
  processAfter?: string;
}

export type TaskRecord = CanonicalTaskRecord;

export interface TaskStats {
  runs: number;
  lastRun: string | null;
  failedRuns: number;
}

export interface RecurringMessage {
  id: string;
  content: string;
  recurrence: string;
  seriesId: string;
}

export interface MailboxHistoryMessage {
  timestamp: string;
  kind: string;
  content: string;
  /** Outbound only: the platform's id for the delivered message, when known. */
  platformMessageId?: string;
}

export interface MailboxTimelineMessage {
  timestamp: string;
  content: string;
  /** The platform's id for the message, when known. Lets a read of the platform's history skip it. */
  platformMessageId?: string;
}

/** Host-visible inbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export type WakeEvidence = 'woken' | 'chatter' | 'none';

export interface InboundMailbox {
  setRouting(routing: SessionRouting): void;
  replaceDestinations(entries: Destination[]): void;
  insertMessage(message: InboundMessage): Promise<void>;
  countDueMessages(): number;
  /** Due messages that wake nothing and wait as context for the next turn, not counting `system` rows. */
  countUnreadContext(exceptChannelType: string): number;
  /**
   * Every held message becomes a pending trigger due at `processAfter` (null:
   * now). `preserveTriggers` keeps each row's own trigger; `preserveProcessAfter`
   * keeps its stored `process_after`.
   */
  releaseHeldMessages(processAfter: string | null, options?: HeldReleaseOptions): number;
  /** Completes every held message unread, so no turn reads it and no later release brings it back. */
  settleHeldMessages(): number;
  /** Completes the listed messages unread if they are still pending or held; any other status is left. */
  settleUnreadMessages(messageIds: readonly string[]): number;
  /** The pending trigger messages a container would pick up now (system rows excluded). */
  getDueInboundMessages(): DueMessage[];
  markMessageFailed(messageId: string): void;
  retryWithBackoff(messageId: string, backoffSec: number): void;
  getMessageForRetry(messageId: string, status: 'pending' | 'processing'): MessageRetry | undefined;
  /** Pending messages whose `process_after` is still ahead, soonest first. */
  getWaitingMessages(): WaitingMessage[];
  /** Any status counts. */
  hasMessage(messageId: string): boolean;
  /** The messages with these ids, whatever their status, in the order they arrived; an id it lacks is left out. */
  getInboundMessages(messageIds: readonly string[]): InboundOrigin[];
  /** In arrival order; `since` is inclusive. */
  getInboundRecords(options?: { readonly since?: string; readonly status?: InboundStatus }): InboundRecord[];
  /**
   * Where an inbound chat row came from; undefined for any other kind of row.
   * Optional: a mailbox without it derives nothing from its rows.
   */
  getInboundRoute?(messageId: string): InboundRoute | undefined;
  applyProcessingAcks(acks: ProcessingAck[]): void;
  getDeliveredIds(status?: 'delivered'): Set<string>;
  markDelivered(messageOutId: string, platformMessageId: string | null): void;
  markDeliveryFailed(messageOutId: string): void;
  getInboundSourceSessionId(messageId: string): string | null;
  getMostRecentPeerSourceSessionId(peerAgentGroupId: string): string | null;
  /** True once another agent has messaged this session, answered or not. */
  hasMessagesFromOtherAgents(selfAgentGroupId: string): boolean;
  /** Whether anything woke this session, or it holds only silent chat (echoes ignored). */
  wakeEvidence(): WakeEvidence;
  insertTask(task: Task): Promise<void>;
  cancelTask(taskId?: string): number;
  pauseTask(taskId: string): number;
  resumeTask(taskId: string): number;
  deleteTask(taskId: string): number;
  updateTask(taskId: string, update: TaskUpdate): number;
  listLiveTasks(status?: 'pending' | 'paused'): TaskRecord[];
  getTask(taskId: string): TaskRecord | undefined;
  getTaskStats(seriesId: string): TaskStats;
  getCompletedRecurring(): RecurringMessage[];
  trailingFailedRuns(seriesId: string): number;
  clearRecurrence(messageId: string): void;
  /**
   * Atomically insert a series' next occurrence and clear the recurrence on
   * the completed original — one durable step. Split writes tear on a crash:
   * an inserted next occurrence with the original's recurrence intact
   * re-clones the series on the following tick (duplicate runs), while the
   * reverse order silently kills the series. The same step drops the content
   * of the series' older finished occurrences, so a series keeps one copy of
   * its payload instead of one per run. Durable when the promise resolves,
   * like insertTask.
   */
  armNextTask(originalId: string, task: Task): Promise<void>;
  countLiveTasks(): number;
  prunePendingMessages(channelType: string, before: string, keep: number): number;
  getInboundHistory(limit: number): MailboxHistoryMessage[];
  getConversationRoot(): MailboxTimelineMessage | undefined;
  findTaskBySeriesSlug(slug: string): TaskRecord | undefined;
}

/** Host-visible outbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export interface OutboundMailbox {
  /** In arrival order; `since` is inclusive. */
  getOutboundRecords(since: string): OutboundRecord[];
  getOutboundMessage(id: string): OutboundMessage | undefined;
  getTerminalProcessingAcks(): ProcessingAck[];
  getProcessingClaims(): ProcessingClaim[];
  deleteOrphanProcessingClaims(): number;
  getContainerState(): ContainerState | null;
  getDueMessages(excludeIds?: ReadonlySet<string>): OutboundMessage[];
  writeDirect(message: DirectOutboundMessage): Promise<void>;
  getOutboundHistory(limit: number): MailboxHistoryMessage[];
  getTopLevelOutbound(limit: number): MailboxTimelineMessage[];
  /** True once this session has messaged another agent, which routes its replies back here. */
  hasMessagesToOtherAgents(selfAgentGroupId: string): boolean;
}

export interface MailboxSession extends InboundMailbox, OutboundMailbox {
  /** Apply terminal acknowledgments to outstanding inbound messages. */
  syncProcessingAcks(): void;
  /** Due rows with no recorded outcome, in delivery order, and whether the session has recorded any outcome yet. */
  getPendingDeliveries(): { pending: OutboundMessage[]; firstDelivery: boolean };
  /** The latest chat to this agent marked delivered; failed and pending rows do not count. */
  getLatestDeliveredAgentReport(targetAgentGroupId: string): MailboxHistoryMessage | undefined;
}

export interface AgentMailbox {
  /** True only when this implementation already owns storage for the key. Must not provision it. */
  exists(key: MailboxSessionKey): Promise<boolean>;
  /** Authorize/provision this implementation's storage for a later session(). */
  prepare(key: MailboxSessionKey): void;
  destroy(key: MailboxSessionKey): Promise<void>;
  runnerContext(key: MailboxSessionKey): Promise<unknown>;
  /** Non-secret runner configuration only; never credentials, authorization material, or identity. */
  runnerEnvironment(key: MailboxSessionKey): Promise<Record<string, string>>;
  /**
   * Run one logical operation against a session's mailbox.
   *
   * Contract, both directions:
   * - session() never provisions storage by itself. Callers that intend to
   *   create/write call prepare() first; read-only callers check exists().
   * - Implementations may serialize session() per key while loading and
   *   committing their session state. Callers must therefore NEVER open a
   *   nested session() for the same key from inside an action —
   *   withMailboxSession enforces this. Sessions for other keys, or
   *   sequential sessions, are fine.
   * - The sync MailboxSession methods operate on implementation-managed
   *   session state; their effects need only be durable once session()
   *   resolves. The async writes (insertMessage, insertTask, writeDirect)
   *   must be durable when their own promise resolves — callers wake
   *   containers on the strength of them.
   */
  session<T>(key: MailboxSessionKey, action: (mailbox: MailboxSession) => T | Promise<T>): Promise<T>;
}

export type AgentMailboxFactory = () => AgentMailbox;
