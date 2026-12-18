import { getDb } from '../../db/index.js';
import {
  createPendingApproval,
  deletePendingApproval,
  getPendingApproval,
  getSession,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import { getDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { PendingApproval } from '../../types.js';
import { getLinkedApprovalHandler, getRegisteredApprovalActions, notifyApprovalResolved } from './primitive.js';
import { editApprovalCard } from './terminal-card.js';

/**
 * Remove a pending request without any channel or mailbox work. A caller can include
 * this in its own transaction and finish the withdrawal after committing.
 */
export async function detachApproval(approvalId: string): Promise<PendingApproval | null> {
  return getDb().transaction(async () => {
    const approval = await getPendingApproval(approvalId);
    if (!approval || approval.status !== 'pending') return null;
    // Linked cards may outlive the decision they present. Revoke them now
    // but retain the channel receipt until the terminal edit is acknowledged.
    if (approval.platform_message_id && getLinkedApprovalHandler(approval.action)) {
      if (!(await transitionPendingApprovalStatus(approvalId, 'pending', 'retiring'))) return null;
      return { ...approval, status: 'retiring' as const };
    }
    await deletePendingApproval(approvalId);
    return approval;
  });
}

/** A linked card reached the channel, but binding its message id lost a
 * race or failed. Revoke it and retain its receipt even if a web answer
 * already removed the request. Never touch the underlying decision. */
export async function retireUnboundCard(approval: PendingApproval, messageId: string): Promise<void> {
  const receipt: PendingApproval = { ...approval, platform_message_id: messageId, status: 'retiring' };
  const db = getDb();
  const saved = await db.transaction(async () => {
    const updated = await db.run(
      `UPDATE pending_approvals SET status = 'retiring', platform_message_id = ?
       WHERE approval_id = ? AND action = ? AND status = 'pending'
         AND (platform_message_id IS NULL OR platform_message_id = ?)`,
      messageId,
      approval.approval_id,
      approval.action,
      messageId,
    );
    return updated.changes === 1 || createPendingApproval(receipt);
  });
  if (saved) queueApprovalCardRetirement(receipt, 'This request is closed.');
}

interface CardEdit {
  readonly id: string;
  phase: 'editing' | 'timed_out';
}
const editing = new WeakMap<ChannelDeliveryAdapter, Set<CardEdit>>();
const CARD_EDIT_TIMEOUT_MS = 30_000;
const MAX_OUTSTANDING_EDITS = 16;

/** The adapter cannot cancel requests. Allow one retry of a stalled edit,
 * and keep counting timed-out transports until they actually finish. A new
 * adapter can recover the durable receipts even if the old one never replies. */
export function queueApprovalCardRetirement(approval: PendingApproval, resolution: string): boolean {
  const adapter = getDeliveryAdapter();
  if (!adapter) return false;
  const id = approval.approval_id;
  const pending = editing.get(adapter) ?? new Set<CardEdit>();
  if (pending.size >= MAX_OUTSTANDING_EDITS) return false;
  const earlier = [...pending].filter((edit) => edit.id === id);
  if (earlier.length >= 2 || earlier.some((edit) => edit.phase === 'editing')) return false;
  const attempt: CardEdit = { id, phase: 'editing' };
  pending.add(attempt);
  editing.set(adapter, pending);
  void editRetiringCard(adapter, approval, resolution, attempt)
    .finally(() => pending.delete(attempt))
    .catch((err: unknown) => log.warn('Approval card cleanup deferred', { approvalId: id, err }));
  return true;
}

async function editRetiringCard(
  adapter: ChannelDeliveryAdapter,
  approval: PendingApproval,
  resolution: string,
  attempt: CardEdit,
): Promise<void> {
  const db = getDb();
  const id = attempt.id;
  const row = await getPendingApproval(id);
  if (row?.status !== 'retiring' || row.platform_message_id !== approval.platform_message_id) return;
  const timer = setTimeout(() => {
    attempt.phase = 'timed_out';
  }, CARD_EDIT_TIMEOUT_MS).unref();
  try {
    const edited = await editApprovalCard(adapter, row, resolution, { recordOutcome: false });
    if (edited && attempt.phase === 'editing') {
      await db.run(
        "DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'retiring' AND platform_message_id = ?",
        id,
        row.platform_message_id,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Return true for a confirmed inline edit. Linked cards are retired in the background. */
export async function finishApprovalWithdrawal(
  approval: PendingApproval,
  resolution: string,
  outcome: 'withdrawn' | 'expired' = 'withdrawn',
  // Principal-only instructions never enter the resolution or the requesting agent’s context.
  privateDetails?: string,
): Promise<boolean> {
  const session = approval.session_id ? await getSession(approval.session_id) : undefined;
  let edited = false;
  if (approval.status === 'retiring') {
    queueApprovalCardRetirement(approval, resolution);
  } else {
    edited = await editApprovalCard(getDeliveryAdapter(), approval, resolution, {
      recordOutcome: !session,
      privateDetails,
    });
  }
  if (session) await notifyApprovalResolved({ approval, session, outcome, userId: '', reason: resolution });
  return edited;
}

/** Withdraw an open request when no surrounding transaction is needed. */
export async function withdrawApproval(approvalId: string, resolution: string): Promise<boolean> {
  const approval = await detachApproval(approvalId);
  if (!approval) return false;
  await finishApprovalWithdrawal(approval, resolution);
  return true;
}

/** Claim expiry with a DB-only transition, before performing channel work. */
export async function expireApproval(approvalId: string, now = new Date().toISOString()): Promise<boolean> {
  const approval = await getDb().transaction(async () => {
    const row = await getPendingApproval(approvalId);
    if (!row || row.status !== 'pending' || !row.expires_at || row.expires_at > now) return null;
    return detachApproval(approvalId);
  });
  if (!approval) return false;
  await finishApprovalWithdrawal(approval, 'This request expired.', 'expired');
  return true;
}

/** Module handlers own these rows; other approval systems keep their own sweeps. */
export async function sweepExpiredApprovals(): Promise<void> {
  const now = new Date().toISOString();
  for (const action of getRegisteredApprovalActions()) {
    const expired = await getDb().all<PendingApproval>(
      "SELECT * FROM pending_approvals WHERE action = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
      action,
      now,
    );
    for (const row of expired) await expireApproval(row.approval_id, now);
  }
}
