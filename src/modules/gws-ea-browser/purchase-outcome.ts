import { answeredGuard, answeringAction, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import type { Session } from '../../types.js';
import { hasBrowserAccess, isMainAgentGroup } from './access.js';
import { ErrandControlCoordinator } from './errands.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { reconcilePaymentIntentOutcome } from './payment-orchestrator.js';
import type { BrowserQueue } from './queue.js';

const NO_SUCH_ATTEMPT = 'No matching payment intent exists for that errand.';

const purchaseOutcomeGuard = defineGuardedAction({
  action: 'gws_ea_browser.purchase_outcome',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only an agent records a payment outcome.');
    if ((await isMainAgentGroup(actor.agentGroupId)) || (await hasBrowserAccess(actor.agentGroupId)))
      return ALLOW('A delegating agent records what it learned of its own errand’s payment.');
    return DENY('Only an agent with browser access records a payment outcome.');
  },
});

async function mayRecord(caller: string, owner: string): Promise<boolean> {
  if (caller === owner) return true;
  return (await isMainAgentGroup(caller)) && !(await hasBrowserAccess(owner));
}

const OUTCOME_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'thread',
  'attempt_id',
  'outcome',
  'source',
]);

/**
 * Records the outcome of an unconfirmed payment intent against `PaymentIntentStore` and `ErrandControlCoordinator`.
 * to: main, delegator
 */
export async function recordPurchaseOutcome(
  content: Record<string, unknown>,
  session: Session,
  queue: () => BrowserQueue,
): Promise<Record<string, unknown>> {
  if (Object.keys(content).some((key) => !OUTCOME_FIELDS.has(key))) {
    throw invalidArgs('Unknown record_purchase_outcome field.');
  }
  const { thread, attempt_id: attemptId, outcome, source } = content;
  if (
    typeof thread !== 'string' ||
    typeof attemptId !== 'string' ||
    (outcome !== 'placed' && outcome !== 'not_placed') ||
    (source !== 'email' && source !== 'principal')
  ) {
    throw invalidArgs(
      'record_purchase_outcome requires thread, attempt_id, outcome (placed|not_placed), and source (email|principal).',
    );
  }
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const errand = (await coordinator.getErrandByThread(thread)) ?? (await coordinator.getErrand(thread));
  if (!errand || !(await mayRecord(session.agent_group_id, errand.source_agent_group_id))) {
    throw forbidden('No browser errand of yours exists for that thread.');
  }
  const intentStore = new PaymentIntentStore(db);
  const intent = await intentStore.get(attemptId);
  if (!intent || intent.job_id !== errand.id) throw forbidden(NO_SUCH_ATTEMPT);
  if (intent.state === 'committing' || intent.state === 'issuing') {
    return { status: 'in_progress', thread: errand.thread_id };
  }
  if (intent.state === 'committed' || intent.state === 'aborted') {
    const recorded = { outcome: intent.state === 'committed' ? 'placed' : ('not_placed' as const), source };
    if (outcome === 'placed' && recorded.outcome === 'not_placed') {
      await coordinator.cancelErrand({
        errandId: errand.id,
        callerAgentGroupId: session.agent_group_id,
        isPrincipal: true,
      });
      return {
        status: 'possible_duplicate',
        thread: errand.thread_id,
        recorded,
        message:
          'This payment was recorded not placed and is now reported placed after all. The host stopped this errand; notify the principal.',
      };
    }
    return { status: 'already_recorded', thread: errand.thread_id, ...recorded };
  }
  if (intent.state !== 'unconfirmed') {
    throw invalidArgs(
      `Payment intent ${intent.id} is in state ${intent.state} and cannot be reconciled as unconfirmed.`,
    );
  }

  await reconcilePaymentIntentOutcome(intent.id, outcome, db, queue());
  if (errand.effect_state === 'unknown') {
    if (outcome === 'placed' && source === 'email') {
      await coordinator.recordIndependentEffectProof(errand.id, { source: 'email', intentId: intent.id });
    } else {
      const disposed = await coordinator.disposeUnknownEffect(
        errand.id,
        errand.control_epoch,
        outcome === 'placed' ? 'already_submitted' : 'did_not_submit',
      );
      if (!disposed.ok) {
        return {
          status: 'recorded',
          thread: errand.thread_id,
          outcome,
          source,
          effect_state_unchanged: disposed.reason,
        };
      }
    }
  }
  return { status: 'recorded', thread: errand.thread_id, outcome, source };
}

export function registerPurchaseOutcomeDelivery(queue: () => BrowserQueue): void {
  registerDeliveryAction(
    'record_purchase_outcome',
    answeringAction('record_purchase_outcome', (content, session) => recordPurchaseOutcome(content, session, queue)),
    answeredGuard(purchaseOutcomeGuard),
  );
}
