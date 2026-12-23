import fs from 'fs';
import type Database from 'better-sqlite3';

import { log } from '../../log.js';
import { sessionMailboxDir, sessionMailboxPath } from './paths.js';
export { inboundDbPath, outboundDbPath, sessionMailboxDir, sessionMailboxPath } from './paths.js';
import {
  applyProcessingAcks,
  countDueMessages,
  countUnreadContext,
  getDueInboundMessages,
  deleteOrphanProcessingClaims,
  ensureSchema,
  getContainerState,
  getDeliveredIds,
  getDueOutboundMessages,
  getInboundSourceSessionId,
  getMessageForRetry,
  getMostRecentPeerSourceSessionId,
  getProcessingClaims,
  getTerminalProcessingAcks,
  insertMessage,
  markDelivered,
  markDeliveryFailed,
  markMessageFailed,
  migrateDeliveredTable,
  migrateMessagesInTable,
  openInboundDb,
  openOutboundDb,
  openOutboundDbRw,
  releaseHeldMessages,
  replaceDestinations,
  retryWithBackoff,
  settleHeldMessages,
  sqliteTimestamp,
  syncProcessingAcks,
  type OutboundReader,
  type OutboundMessage as OutboundRow,
  upsertSessionRouting,
} from './session-db.js';
import {
  createDirectOutboundRecord,
  outboundDelivery,
  parseContainerRecord,
  parseInboundRecord,
  parseDestinationRecord,
  parseOutboundRecord,
  parseProcessingAckRecord,
  parseSessionRoutingRecord,
  parseTaskRecord,
} from '../model.js';
import {
  cancelAllTasks,
  cancelTask,
  clearRecurrence,
  compactSupersededOccurrences,
  deleteTask,
  getCompletedRecurring,
  insertTaskRow,
  pauseTask,
  resumeTask,
  trailingFailedRuns,
  updateTask,
} from './tasks.js';
import type {
  AgentMailbox,
  InboundMailbox,
  InboundOrigin,
  MailboxHistoryMessage,
  MailboxSession,
  MailboxSessionKey,
  MailboxTimelineMessage,
  OutboundMailbox,
  OutboundMessage,
  TaskRecord,
  TaskStats,
  WaitingMessage,
} from '../types.js';

type TaskSqlRow = {
  row_id: string;
  series_id: string | null;
  status: TaskRecord['status'];
  process_after: string | null;
  recurrence: string | null;
  content: string;
  timestamp: string;
  tries: number;
  seq: number;
};

function taskRecord(row: TaskSqlRow): TaskRecord {
  return parseTaskRecord({
    id: row.row_id,
    seriesId: row.series_id,
    status: row.status,
    processAfter: row.process_after === null ? null : sqliteTimestamp(row.process_after),
    recurrence: row.recurrence,
    content: row.content,
    timestamp: sqliteTimestamp(row.timestamp),
    tries: row.tries,
    sequence: row.seq,
  });
}

function listLiveTasks(db: Database.Database, status?: 'pending' | 'paused'): TaskRecord[] {
  const statusSql = status ? 'status = ?' : "status IN ('pending', 'paused')";
  const rows = db
    .prepare(
      `SELECT row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq
         FROM (
           SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq,
                  ROW_NUMBER() OVER (
                    PARTITION BY series_id
                    ORDER BY CASE
                               WHEN status = 'paused' OR datetime(process_after) > datetime('now') THEN 0
                               ELSE 1
                             END,
                             seq ASC
                  ) AS rank
             FROM messages_in
            WHERE kind = 'task' AND ${statusSql}
         )
        WHERE rank = 1
        ORDER BY datetime(process_after) ASC, seq ASC`,
    )
    .all(...(status ? [status] : [])) as TaskSqlRow[];
  return rows.map(taskRecord);
}

function getTask(db: Database.Database, id: string): TaskRecord | undefined {
  const row = db
    .prepare(
      `SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq
         FROM messages_in
        WHERE kind = 'task' AND (id = ? OR series_id = ?)
        ORDER BY CASE
                   WHEN status = 'paused' OR (status = 'pending' AND datetime(process_after) > datetime('now')) THEN 0
                   WHEN status = 'pending' THEN 1
                   ELSE 2
                 END,
                 CASE WHEN status IN ('pending', 'paused') THEN seq END ASC,
                 seq DESC
        LIMIT 1`,
    )
    .get(id, id) as TaskSqlRow | undefined;
  return row && taskRecord(row);
}

function getTaskStats(db: Database.Database, seriesId: string): TaskStats {
  const row = db
    .prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'completed') AS runs,
         MAX(process_after) FILTER (WHERE status = 'completed') AS last_run,
         COUNT(*) FILTER (WHERE status = 'failed') AS failed_runs
       FROM messages_in
      WHERE kind = 'task' AND (id = ? OR series_id = ?)`,
    )
    .get(seriesId, seriesId) as { runs: number; last_run: string | null; failed_runs: number };
  return {
    runs: row.runs,
    lastRun: row.last_run === null ? null : sqliteTimestamp(row.last_run),
    failedRuns: row.failed_runs,
  };
}

export function wrapSqliteInbound(db: Database.Database, nextSequence = () => nextEvenAcross(db)): InboundMailbox {
  return {
    setRouting: (routing) => {
      const record = parseSessionRoutingRecord(routing);
      upsertSessionRouting(db, {
        channel_type: record.channelType,
        platform_id: record.platformId,
        thread_id: record.threadId,
      });
    },
    replaceDestinations: (entries) =>
      replaceDestinations(
        db,
        entries.map((entry) => {
          const record = parseDestinationRecord(entry);
          return {
            name: record.name,
            display_name: record.displayName,
            type: record.type,
            channel_type: record.channelType,
            platform_id: record.platformId,
            agent_group_id: record.agentGroupId,
            session_mode: record.sessionMode ?? 'agent-shared',
          };
        }),
      ),
    insertMessage: async (message) => insertMessage(db, message, nextSequence()),
    countDueMessages: () => countDueMessages(db),
    countUnreadContext: (exceptChannelType) => countUnreadContext(db, exceptChannelType),
    releaseHeldMessages: (processAfter, options) =>
      options?.preserveProcessAfter
        ? db
            .prepare(
              "UPDATE messages_in SET status = 'pending', trigger = CASE WHEN ? THEN trigger ELSE 1 END WHERE status = 'held'",
            )
            .run(options.preserveTriggers ? 1 : 0).changes
        : releaseHeldMessages(db, processAfter, options),
    settleHeldMessages: () => settleHeldMessages(db),
    settleUnreadMessages: (ids) =>
      db.transaction(() => {
        const settle = db.prepare(
          "UPDATE messages_in SET status='completed' WHERE status IN ('held','pending') AND id=?",
        );
        return ids.reduce((count, id) => count + settle.run(id).changes, 0);
      })(),
    getDueInboundMessages: () =>
      getDueInboundMessages(db).map((row) => {
        const sent = sqliteTimestamp(row.timestamp);
        const due = row.processAfter === null ? null : sqliteTimestamp(row.processAfter);
        return { messageId: row.id, dueSince: due !== null && Date.parse(due) > Date.parse(sent) ? due : sent };
      }),
    markMessageFailed: (messageId) => markMessageFailed(db, messageId),
    retryWithBackoff: (messageId, backoffSec) => retryWithBackoff(db, messageId, backoffSec),
    getMessageForRetry: (messageId, status) => {
      const row = getMessageForRetry(db, messageId, status);
      return (
        row && {
          ...row,
          processAfter: row.processAfter === null ? null : sqliteTimestamp(row.processAfter),
        }
      );
    },
    getWaitingMessages: () =>
      (
        db
          .prepare(
            `SELECT id, tries, process_after AS processAfter FROM messages_in
              WHERE status = 'pending' AND datetime(process_after) > datetime('now')
              ORDER BY datetime(process_after) ASC, seq ASC`,
          )
          .all() as WaitingMessage[]
      ).map((row) => ({ ...row, processAfter: sqliteTimestamp(row.processAfter) })),
    hasMessage: (messageId) => db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(messageId) !== undefined,
    getInboundMessages: (messageIds) =>
      messageIds.length === 0
        ? []
        : (db
            .prepare(
              `SELECT id, kind, series_id AS seriesId, channel_type AS channelType, platform_id AS platformId,
                      thread_id AS threadId, content
                 FROM messages_in WHERE id IN (${messageIds.map(() => '?').join(', ')}) ORDER BY seq`,
            )
            .all(...messageIds) as InboundOrigin[]),
    getInboundRoute: (messageId) => {
      const row = db
        .prepare(
          "SELECT channel_type, platform_id, thread_id FROM messages_in WHERE id = ? AND kind IN ('chat', 'chat-sdk')",
        )
        .get(messageId) as
        { channel_type: string | null; platform_id: string | null; thread_id: string | null } | undefined;
      return row && { channelType: row.channel_type, platformId: row.platform_id, threadId: row.thread_id };
    },
    applyProcessingAcks: (acks) => applyProcessingAcks(db, acks),
    getInboundRecords: (options = {}) => {
      const rows = db
        .prepare(
          `SELECT * FROM messages_in WHERE (? IS NULL OR julianday(timestamp) >= julianday(?)) AND (? IS NULL OR status=?) ORDER BY seq`,
        )
        .all(options.since ?? null, options.since ?? null, options.status ?? null, options.status ?? null) as Record<
        string,
        unknown
      >[];
      return rows.map((row) =>
        parseInboundRecord({
          id: row.id,
          sequence: row.seq,
          kind: row.kind,
          timestamp: sqliteTimestamp(String(row.timestamp)),
          status: row.status,
          processAfter: row.process_after === null ? null : sqliteTimestamp(String(row.process_after)),
          recurrence: row.recurrence,
          seriesId: row.series_id,
          tries: row.tries,
          trigger: row.trigger === 1,
          platformId: row.platform_id,
          channelType: row.channel_type,
          threadId: row.thread_id,
          content: row.content,
          sourceSessionId: row.source_session_id,
          onWake: row.on_wake === 1,
        }),
      );
    },
    getDeliveredIds: (status) =>
      status === undefined
        ? getDeliveredIds(db)
        : new Set(
            (
              db.prepare("SELECT message_out_id FROM delivered WHERE status='delivered'").all() as {
                message_out_id: string;
              }[]
            ).map((row) => row.message_out_id),
          ),
    markDelivered: (messageOutId, platformMessageId) => markDelivered(db, messageOutId, platformMessageId),
    markDeliveryFailed: (messageOutId) => markDeliveryFailed(db, messageOutId),
    getInboundSourceSessionId: (messageId) => getInboundSourceSessionId(db, messageId),
    getMostRecentPeerSourceSessionId: (peerAgentGroupId) => getMostRecentPeerSourceSessionId(db, peerAgentGroupId),
    hasMessagesFromOtherAgents: (selfAgentGroupId) =>
      db
        .prepare("SELECT 1 FROM messages_in WHERE channel_type = 'agent' AND platform_id != ? LIMIT 1")
        .get(selfAgentGroupId) !== undefined,
    wakeEvidence: () => {
      // Two LIMIT 1 probes, both answered from idx_messages_in_trigger_seq. Only
      // channel traffic counts, as for the conversation root: channel_type
      // 'agent' is host notes and agent-to-agent mail.
      const channelRow = "(channel_type IS NULL OR channel_type NOT IN ('session-echo', 'agent'))";
      if (db.prepare(`SELECT 1 FROM messages_in WHERE trigger = 1 AND ${channelRow} LIMIT 1`).get()) return 'woken';
      const chatter = db
        .prepare(
          `SELECT 1 FROM messages_in WHERE trigger = 0 AND kind IN ('chat', 'chat-sdk') AND ${channelRow} LIMIT 1`,
        )
        .get();
      return chatter ? 'chatter' : 'none';
    },
    insertTask: async (task) => insertTaskRow(db, task, nextSequence()),
    armNextTask: async (originalId, task) => {
      const sequence = nextSequence();
      db.transaction(() => {
        insertTaskRow(db, task, sequence);
        clearRecurrence(db, originalId);
        compactSupersededOccurrences(db, task.seriesId, sequence);
      })();
    },
    cancelTask: (taskId) => (taskId === undefined ? cancelAllTasks(db) : cancelTask(db, taskId)),
    pauseTask: (taskId) => pauseTask(db, taskId),
    resumeTask: (taskId) => resumeTask(db, taskId),
    deleteTask: (taskId) => deleteTask(db, taskId),
    updateTask: (taskId, update) => updateTask(db, taskId, update),
    listLiveTasks: (status) => listLiveTasks(db, status),
    getTask: (taskId) => getTask(db, taskId),
    getTaskStats: (seriesId) => getTaskStats(db, seriesId),
    getCompletedRecurring: () =>
      getCompletedRecurring(db).map((row) => ({
        id: row.id,
        content: row.content,
        recurrence: row.recurrence,
        seriesId: row.series_id,
      })),
    trailingFailedRuns: (seriesId) => trailingFailedRuns(db, seriesId),
    clearRecurrence: (messageId) => clearRecurrence(db, messageId),
    countLiveTasks: () =>
      (
        db
          .prepare("SELECT COUNT(*) AS count FROM messages_in WHERE kind = 'task' AND status IN ('pending', 'paused')")
          .get() as { count: number }
      ).count,
    prunePendingMessages: (channelType, before, keep) => {
      const expired = db
        .prepare(
          `DELETE FROM messages_in
            WHERE channel_type = ? AND status = 'pending'
              AND datetime(timestamp) < datetime(?)`,
        )
        .run(channelType, before).changes;
      const overflow = db
        .prepare(
          `DELETE FROM messages_in
            WHERE channel_type = ? AND status = 'pending'
              AND seq NOT IN (
                SELECT seq FROM messages_in
                 WHERE channel_type = ? AND status = 'pending'
                 ORDER BY seq DESC LIMIT ?
              )`,
        )
        .run(channelType, channelType, keep).changes;
      return expired + overflow;
    },
    getInboundHistory: (limit) =>
      (
        db
          .prepare('SELECT timestamp, kind, content FROM messages_in ORDER BY seq DESC LIMIT ?')
          .all(limit) as MailboxHistoryMessage[]
      ).map((row) => ({ ...row, timestamp: sqliteTimestamp(row.timestamp) })),
    getConversationRoot: () => {
      // A held message is no opener until it is released: backfill would copy it into other sessions.
      const row = db
        .prepare(
          "SELECT timestamp, content FROM messages_in WHERE kind IN ('chat','chat-sdk') " +
            "AND trigger = 1 AND status IS NOT 'held' " +
            "AND (channel_type IS NULL OR channel_type NOT IN ('session-echo', 'agent')) " +
            'ORDER BY seq ASC LIMIT 1',
        )
        .get() as MailboxTimelineMessage | undefined;
      return row && { ...row, timestamp: sqliteTimestamp(row.timestamp) };
    },
    findTaskBySeriesSlug: (slug) => {
      const pattern = `${slug}-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]`;
      const row = db
        .prepare(
          `SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq
             FROM messages_in
            WHERE kind = 'task' AND series_id GLOB ?
            ORDER BY CASE WHEN status IN ('pending', 'paused') THEN 0 ELSE 1 END, seq DESC
            LIMIT 1`,
        )
        .get(pattern) as TaskSqlRow | undefined;
      return row && taskRecord(row);
    },
  };
}

export function wrapSqliteOutbound(
  source: Database.Database | OutboundReader,
  writable: () => Database.Database = () => {
    if (typeof source === 'function') throw new Error('This outbound mailbox was opened for reading only');
    return source;
  },
  nextSequence = () => nextEvenAcross(undefined, writable()),
  /** The inbound DB: its delivered table holds the platform's id for each delivered post. */
  inbound?: Database.Database,
): OutboundMailbox {
  const read: OutboundReader = typeof source === 'function' ? source : (query) => query(source);
  let deliveredLookup: Database.Statement | undefined;
  const platformMessageId = (outboundId: string): string | undefined => {
    deliveredLookup ??= inbound?.prepare('SELECT platform_message_id FROM delivered WHERE message_out_id = ?');
    const row = deliveredLookup?.get(outboundId) as { platform_message_id: string | null } | undefined;
    return row?.platform_message_id ?? undefined;
  };
  return {
    getOutboundRecords: (since) =>
      (
        read((db) =>
          db.prepare('SELECT * FROM messages_out WHERE julianday(timestamp) >= julianday(?) ORDER BY seq').all(since),
        ) as Record<string, unknown>[]
      ).map((row) =>
        parseOutboundRecord({
          id: row.id,
          sequence: row.seq,
          inReplyTo: row.in_reply_to,
          timestamp: sqliteTimestamp(String(row.timestamp)),
          deliverAfter: row.deliver_after === null ? null : sqliteTimestamp(String(row.deliver_after)),
          recurrence: row.recurrence,
          kind: row.kind,
          platformId: row.platform_id,
          channelType: row.channel_type,
          threadId: row.thread_id,
          content: row.content,
        }),
      ),
    getOutboundMessage: (id) => {
      const row = read((db) => db.prepare('SELECT * FROM messages_out WHERE id = ?').get(id));
      return row === undefined ? undefined : outboundMessage(row);
    },
    getTerminalProcessingAcks: () => read((db) => getTerminalProcessingAcks(db)),
    getProcessingClaims: () =>
      read(getProcessingClaims).map((row) => {
        const record = parseProcessingAckRecord({
          messageId: row.message_id,
          status: 'processing',
          statusChanged: sqliteTimestamp(row.status_changed),
        });
        return { messageId: record.messageId, statusChanged: record.statusChanged };
      }),
    deleteOrphanProcessingClaims: () => deleteOrphanProcessingClaims(writable()),
    getContainerState: () => {
      const row = read(getContainerState);
      if (!row) return null;
      const record = parseContainerRecord({
        currentTool: row.current_tool,
        toolDeclaredTimeoutMs: row.tool_declared_timeout_ms,
        toolStartedAt: row.tool_started_at === null ? null : sqliteTimestamp(row.tool_started_at),
        updatedAt: sqliteTimestamp(row.updated_at),
      });
      return {
        currentTool: record.currentTool,
        toolDeclaredTimeoutMs: record.toolDeclaredTimeoutMs,
        toolStartedAt: record.toolStartedAt,
      };
    },
    getDueMessages: (excludeIds) =>
      read((db) => getDueOutboundMessages(db))
        .filter((row) => !excludeIds?.has(String(row.id)))
        .map(deliveryMessage),
    writeDirect: async (message) => {
      const writer = writable();
      const insert = writer.prepare(
        `INSERT OR IGNORE INTO messages_out
           (id, seq, in_reply_to, timestamp, deliver_after, recurrence, kind, platform_id, channel_type, thread_id, content)
         VALUES
           (@id, @sequence, @inReplyTo, @timestamp, @deliverAfter, @recurrence, @kind, @platformId, @channelType, @threadId, @content)`,
      );
      writer
        .transaction(() => {
          const sequence = nextSequence();
          const record = createDirectOutboundRecord(message, sequence, new Date().toISOString());
          insert.run(record);
        })
        .immediate();
    },
    getOutboundHistory: (limit) =>
      (
        read((db) =>
          db.prepare('SELECT id, timestamp, kind, content FROM messages_out ORDER BY seq DESC LIMIT ?').all(limit),
        ) as Array<MailboxHistoryMessage & { id: string }>
      ).map(({ id, ...row }) => ({
        ...row,
        timestamp: sqliteTimestamp(row.timestamp),
        platformMessageId: platformMessageId(id),
      })),
    getTopLevelOutbound: (limit) =>
      (
        read((db) =>
          db
            .prepare(
              "SELECT id, timestamp, content FROM messages_out WHERE kind NOT IN ('system','task_log') " +
                "AND (channel_type IS NULL OR channel_type != 'agent') " +
                "AND (thread_id IS NULL OR thread_id = '' OR thread_id LIKE '%:') " +
                'ORDER BY seq DESC LIMIT ?',
            )
            .all(limit),
        ) as Array<MailboxTimelineMessage & { id: string }>
      ).map(({ id, ...row }) => ({
        ...row,
        timestamp: sqliteTimestamp(row.timestamp),
        platformMessageId: platformMessageId(id),
      })),
    hasMessagesToOtherAgents: (selfAgentGroupId) =>
      read((db) =>
        db
          .prepare("SELECT 1 FROM messages_out WHERE channel_type = 'agent' AND platform_id != ? LIMIT 1")
          .get(selfAgentGroupId),
      ) !== undefined,
  };
}

// A VM file share such as Docker Desktop's does not carry the container's SQLite locks to the host, so a read can
// land mid container write: its live journal then looks like one needing rollback, or a page reads torn. Both clear
// once the container commits. Its own readInbound does the same for the host's writes.
const MID_WRITE_ERRORS: ReadonlySet<unknown> = new Set(['SQLITE_READONLY_ROLLBACK', 'SQLITE_CORRUPT']);
const MID_WRITE_RETRY_MS = 1000;
const MID_WRITE_BACKOFF_MS = 10;
const pause = new Int32Array(new SharedArrayBuffer(4));

function isMidWrite(error: unknown): boolean {
  return error instanceof Error && 'code' in error && MID_WRITE_ERRORS.has(error.code);
}

// Closed sessions can outlive their containers. Evicting a hint costs one full scan.
const MAX_DELIVERY_CURSORS = 1024;

export class SqliteAgentMailbox implements AgentMailbox {
  /** Inbound DB paths whose legacy-shape migrations already ran this process. */
  private readonly migrated = new Set<string>();
  private readonly settledThrough = new Map<string, { seq: number; id: string }>();
  /** Outbound files whose write did not settle in time. They are read without waiting, so a stuck one never holds up the host again. */
  private readonly unsettled = new Set<string>();

  async exists(key: MailboxSessionKey): Promise<boolean> {
    return fs.existsSync(sessionMailboxPath(key, 'inbound')) && fs.existsSync(sessionMailboxPath(key, 'outbound'));
  }

  prepare(key: MailboxSessionKey): void {
    fs.mkdirSync(sessionMailboxDir(key), { recursive: true });
    const inbound = sessionMailboxPath(key, 'inbound');
    const outbound = sessionMailboxPath(key, 'outbound');
    if (!fs.existsSync(inbound)) ensureSchema(inbound, 'inbound');
    if (!fs.existsSync(outbound)) ensureSchema(outbound, 'outbound');
  }

  async destroy(key: MailboxSessionKey): Promise<void> {
    const inbound = sessionMailboxPath(key, 'inbound');
    this.migrated.delete(inbound);
    this.settledThrough.delete(inbound);
    this.unsettled.delete(sessionMailboxPath(key, 'outbound'));
    for (const side of ['inbound', 'outbound'] as const) {
      const db = sessionMailboxPath(key, side);
      for (const suffix of ['', '-journal', '-shm', '-wal']) fs.rmSync(`${db}${suffix}`, { force: true });
    }
  }

  async runnerContext(_key: MailboxSessionKey): Promise<null> {
    return null;
  }

  async runnerEnvironment(_key: MailboxSessionKey): Promise<Record<string, string>> {
    return {};
  }

  private pendingDeliveries(inbound: Database.Database, outbound: Database.Database) {
    const recorded = inbound.prepare('SELECT 1 FROM delivered WHERE message_out_id = ?');
    let through = this.settledThrough.get(inbound.name);
    // Both writers append above MAX(seq). Validate the boundary on both files after a reset.
    if (
      through &&
      (!recorded.get(through.id) ||
        !outbound.prepare('SELECT 1 FROM messages_out WHERE seq = ? AND id = ?').get(through.seq, through.id))
    ) {
      this.settledThrough.delete(inbound.name);
      through = undefined;
    }
    const initialDeliveredIds = through ? undefined : getDeliveredIds(inbound);
    const settled = (id: string) => initialDeliveredIds?.has(id) ?? recorded.get(id) !== undefined;
    const rows = getDueOutboundMessages(outbound, through?.seq);
    const unrecorded = () => rows.filter(({ id }) => !settled(String(id)) && !(id === null && settled('')));
    // A retry may leave many newer rows in range. Use one read transaction for the batch.
    const pending = through && rows.length > 1 ? inbound.transaction(unrecorded)() : unrecorded();
    let firstPendingSeq = Infinity;
    for (const row of pending) {
      if (row.deliver_after === null && row.seq !== null) firstPendingSeq = Math.min(firstPendingSeq, row.seq);
    }
    // Timestamp order can disagree with sequence order. Advance only up
    // to the first gap, including rows parked or waiting for a retry.
    for (const { seq, id, deliver_after } of rows) {
      if (
        deliver_after === null &&
        typeof id === 'string' &&
        seq !== null &&
        Number.isSafeInteger(seq) &&
        seq < firstPendingSeq &&
        seq > (through?.seq ?? 0)
      ) {
        through = { seq, id };
      }
    }
    if (through) {
      this.settledThrough.delete(inbound.name);
      this.settledThrough.set(inbound.name, through);
      if (this.settledThrough.size > MAX_DELIVERY_CURSORS) {
        const oldest = this.settledThrough.keys().next().value;
        if (oldest !== undefined) this.settledThrough.delete(oldest);
      }
    }
    return {
      pending: pending.map(deliveryMessage),
      firstDelivery: initialDeliveredIds?.size === 0,
    };
  }

  async session<T>(key: MailboxSessionKey, action: (mailbox: MailboxSession) => T | Promise<T>): Promise<T> {
    const inboundPath = sessionMailboxPath(key, 'inbound');
    if (!(await this.exists(key))) throw new Error(`Mailbox is not prepared: ${key.agentGroupId}/${key.sessionId}`);
    const inbound = openInboundDb(inboundPath);
    let outbound: Database.Database | undefined;
    let outboundWriter: Database.Database | undefined;
    const outboundPath = sessionMailboxPath(key, 'outbound');
    const readOutbound: OutboundReader = (query) => {
      const deadline = Date.now() + (this.unsettled.has(outboundPath) ? 0 : MID_WRITE_RETRY_MS);
      for (;;) {
        try {
          const result = query((outbound ??= openOutboundDb(outboundPath)));
          this.unsettled.delete(outboundPath);
          return result;
        } catch (error) {
          if (!isMidWrite(error)) throw error;
          // Pages this connection already holds may be torn.
          outbound?.close();
          outbound = undefined;
          if (Date.now() >= deadline) {
            this.unsettled.add(outboundPath);
            throw error;
          }
        }
        Atomics.wait(pause, 0, 0, MID_WRITE_BACKOFF_MS);
      }
    };
    const writableOutbound = () => (outboundWriter ??= openOutboundDbRw(outboundPath));
    try {
      if (!this.migrated.has(inboundPath)) {
        migrateMessagesInTable(inbound);
        const deliveredColumns = inbound.prepare("PRAGMA table_info('delivered')").all();
        if (deliveredColumns.length > 0) migrateDeliveredTable(inbound);
        this.migrated.add(inboundPath);
      }
      // Sequences are allocated per file (inbound writes scan messages_in,
      // direct outbound writes scan messages_out) — the host must never read
      // the container-owned outbound.db just to insert an inbound row; the
      // two-DB split exists to avoid exactly that cross-mount coupling.
      return await action({
        ...wrapSqliteInbound(inbound),
        ...wrapSqliteOutbound(readOutbound, writableOutbound, undefined, inbound),
        syncProcessingAcks: () => syncProcessingAcks(inbound, readOutbound),
        getPendingDeliveries: () => readOutbound((db) => this.pendingDeliveries(inbound, db)),
        getLatestDeliveredAgentReport: (targetAgentGroupId) => {
          const delivered = inbound.prepare(
            "SELECT 1 FROM delivered WHERE message_out_id = ? AND status = 'delivered' AND platform_message_id IS NOT NULL",
          );
          return readOutbound((outbound) => {
            const rows = outbound
              .prepare(
                "SELECT id, timestamp, kind, content FROM messages_out WHERE channel_type = 'agent' AND platform_id = ? AND kind = 'chat' ORDER BY seq DESC",
              )
              .iterate(targetAgentGroupId);
            // A for-of return closes the SQLite iterator before this session closes its DBs.
            for (const value of rows) {
              const row = value as { id: string; timestamp: string; kind: string; content: string };
              if (delivered.get(row.id))
                return { timestamp: sqliteTimestamp(row.timestamp), kind: row.kind, content: row.content };
            }
            return undefined;
          });
        },
      });
    } finally {
      inbound.close();
      outbound?.close();
      outboundWriter?.close();
    }
  }
}

function deliveryMessage(row: OutboundRow): OutboundMessage {
  try {
    return outboundMessage(row);
  } catch (err) {
    // Preserve per-message retry and failure handling even for a malformed row.
    log.warn('Malformed outbound row — delivering best-effort', { id: String(row.id), err });
    const text = (value: unknown): string => (value == null ? '' : String(value));
    const nullableText = (value: unknown): string | null => (value == null ? null : String(value));
    return {
      id: text(row.id),
      timestamp: sqliteTimestamp(text(row.timestamp)),
      kind: text(row.kind),
      platformId: nullableText(row.platform_id),
      channelType: nullableText(row.channel_type),
      threadId: nullableText(row.thread_id),
      content: text(row.content),
      inReplyTo: nullableText(row.in_reply_to),
    };
  }
}

function outboundMessage(value: unknown): OutboundMessage {
  const row = value as Record<string, unknown>;
  return outboundDelivery(
    parseOutboundRecord({
      id: row.id,
      sequence: row.seq,
      inReplyTo: row.in_reply_to,
      timestamp: sqliteTimestamp(String(row.timestamp)),
      deliverAfter: row.deliver_after === null ? null : sqliteTimestamp(String(row.deliver_after)),
      recurrence: row.recurrence,
      kind: row.kind,
      platformId: row.platform_id,
      channelType: row.channel_type,
      threadId: row.thread_id,
      content: row.content,
    }),
  );
}

function nextEvenAcross(inbound?: Database.Database, outbound?: Database.Database): number {
  const maximum = (db: Database.Database, table: 'messages_in' | 'messages_out') =>
    (db.prepare(`SELECT COALESCE(MAX(seq), 0) AS value FROM ${table}`).get() as { value: number }).value;
  const max = Math.max(inbound ? maximum(inbound, 'messages_in') : 0, outbound ? maximum(outbound, 'messages_out') : 0);
  return max < 2 ? 2 : max + 2 - (max % 2);
}
