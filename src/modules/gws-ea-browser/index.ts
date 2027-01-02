import { configureBrowserSiteInfo } from './observe.js';
import '../gws-ea-whereabouts/index.js';
/** Optional, host-owned Chrome runtime. Importing only registers; Chrome launches on first use, not at host start. */

import { register } from '../../cli/registry.js';
import { getDb } from '../../db/connection.js';
import { registerMigration } from '../../db/migrations/index.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { onContainerStopped, onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { isContainerRunning } from '../../container-runner.js';
import { log } from '../../log.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/lifecycle.js';
import { browserHealth } from './health.js';
import { BrowserRuntime } from './runtime.js';
import { readBrowserEvidence } from './evidence.js';
import {
  browserConsentMigration,
  browserConsentOutcomesMigration,
  browserRetiredCredentialsMigration,
  browserDisclosuresMigration,
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserFreeAttemptsRetiredMigration,
  browserGenericCheckoutMigration,
  browserIncidentsMigration,
  browserConfirmationMigration,
  browserOnFilePaymentMigration,
  browserHandbackMigration,
  browserLegacyCleanupMigration,
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserPurchaseOutcomesMigration,
  browserReservationBoundsMigration,
  browserQueueMigration,
  browserRecipesMigration,
  browserWatchesMigration,
  browserWatchAddressMigration,
  browserWatchOverhaulMigration,
  browserWatchRegionMigration,
  browserWatchReleaseMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { BrowserStore } from './db.js';
import { needsErrandPage } from './errand-activity.js';
import { ErrandControlCoordinator } from './errands.js';
import { errandCockpit } from './errand-cockpit-session.js';
import {
  hasPendingAbandonedJudgeScrub,
  registerBrowserJudgeDelivery,
  scrubAbandonedJudgeInboundImages,
  scrubStaleJudgeInboundImages,
} from './judge.js';
import { SiteLeaseStore } from './leases.js';
import { BrowserQueue, registerBrowserActionDelivery } from './queue.js';
import { browserAction, confirmedAction } from './executor.js';
import {
  configureBrowserDelegateHooks,
  registerBrowserDelegateDelivery,
  spawnPrincipalErrandWithSession,
  wakeErrandAgentSession,
} from './delegate.js';
import { scrubTakeoverSecretInputsAcrossPages } from './page-privacy.js';

import './capability.js';
import { readVaultSiteInfo } from './fill.js';
import { fillCredentialsAction, registerCredentialAuthorityDelivery } from './credential-operations.js';
import { browserAdmissionReady, setBrowserAdmissionReady } from './group.js';
import './destination-policy.js';
import './guidance.js';
import { configureBrowserCancellation, finishRequestedCancellation, sweepBrowserJobSessions } from './cancel.js';
import { reconcileBrowserGroup } from './reconcile.js';
import { browserSignInAssistantOnlyMigration, browserSignInMigration } from './sign-in-migration.js';
import { cleanupBrowserSignInMail, recoverBrowserSignInMail, registerSignInMailDelivery } from './sign-in-mail.js';
import {
  configureBrowserPurchaseQueue,
  enqueuePurchaseCommit,
  purchaseAction,
  purchaseCommitAction,
  recordUnknownBrowserPurchaseRequest,
  resumeBrowserPurchaseCommits,
  sweepBrowserPurchaseState,
} from './purchase.js';
import {
  cleanErrandPaymentDom,
  reconcileRemotePaymentCancellation,
  registerPaymentOrchestratorHandlers,
  startPaymentPoller,
  stopPaymentPoller,
  sweepBrowserPaymentIntents,
} from './payment-orchestrator.js';
import {
  configureErrandControlHooks,
  configureTakeoverQueue,
  recoverPendingErrandDecisionWakes,
  sweepBrowserErrandHolds,
} from './takeover-approval.js';
import { resetPageObservation } from './observe.js';
import { returnWaitingPassword, settleReturnedPassword } from './waiting-password.js';
import { loginsWebMount } from './web/mount.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { registerWebMount } from '../gws-ea-web/mounts.js';
import { watchPageAction } from './watches.js';
import { configureWatchAlertHook } from './watch-state.js';

import type { BrowserActions, BrowserExecutionContext } from './actions.js';
import { sweepBrowserStartup } from './start-sweep.js';
import { notifyOrphanCredentialAttempts } from './credential-operations.js';
import { createBrowserWatchScheduler, repairBrowserWatchChecks, type BrowserWatchScheduler } from './scheduler.js';

configureBrowserSiteInfo({ vault: readVaultSiteInfo });

registerMigration(browserSiteLeasesMigration);
registerMigration(browserQueueMigration);
registerMigration(browserPurchaseMigration);
registerMigration(browserReservationBoundsMigration);
registerMigration(browserSignInMigration);
registerMigration(browserRecipesMigration);
registerMigration(browserWatchesMigration);
registerMigration(browserWatchReleaseMigration);
registerMigration(browserRetiredCredentialsMigration);
registerMigration(browserConsentMigration);
registerMigration(browserIncidentsMigration);
registerMigration(browserDisclosuresMigration);
registerMigration(browserGenericCheckoutMigration);
registerMigration(browserWatchRegionMigration);
registerMigration(browserPurchaseOutcomesMigration);
registerMigration(browserConsentOutcomesMigration);
registerMigration(browserSignInAssistantOnlyMigration);
registerMigration(browserFreeAttemptsRetiredMigration);
registerMigration(browserWatchAddressMigration);
registerMigration(browserTakeoverMigration);
registerMigration(browserTakeoverStopKindMigration);
registerMigration(browserPaymentIntentsMigration);
registerMigration(browserErrandsMigration);
registerMigration(browserSiteLeasesProfileMigration);
registerMigration(browserErrandFkRepointMigration);
registerMigration(browserWatchOverhaulMigration);
registerMigration(browserLegacyCleanupMigration);
registerMigration(browserHandbackMigration);
registerMigration(browserConfirmationMigration);
registerMigration(browserOnFilePaymentMigration);

const runtime = new BrowserRuntime(undefined, browserAdmissionReady, undefined, async (jobId) => {
  const store = new BrowserStore();
  const db = store.db;
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await new ErrandControlCoordinator(db).getErrand(jobId);
    if (errand && needsErrandPage(errand)) return true;
  }
  const job = await store.getJob(jobId);
  if (!job || job.cancelled) return false;
  return (
    isContainerRunning(job.browser_session_id) ||
    (await store.hasPending(jobId)) ||
    (await store.hasCheckoutPageHold(jobId))
  );
});

runtime.setErrandPageHooks({
  hasViewer: (id) => errandCockpit.hasViewer(id),
  onAttach: (errandId, page, tabManager) => errandCockpit.attachErrand(errandId, page, { tabManager }),
  onDetach: (errandId) => errandCockpit.detachErrand(errandId, 'Errand closed'),
});

async function releaseErrandSiteLeases(errandId: string): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_site_leases'))) return;
  const leases = new SiteLeaseStore(db);
  const waiting = new Set<string>();
  try {
    // Preserve purchase leases while an active payment intent exists for that site, matching releaseUnheldPurchases.
    for (const waiter of await leases.releaseUnheldPurchases(errandId)) {
      waiting.add(waiter);
    }
    for (const waiter of await leases.releaseNonPurchaseLeases(errandId)) {
      waiting.add(waiter);
    }
  } finally {
    if (waiting.size > 0) {
      await queue?.wakeWaiters([...waiting], `errand-close:${errandId}`).catch((error: unknown) => {
        log.warn('Failed to wake site waiters after errand tab close', {
          errandId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }
}

async function closeErrandTabsAndReleaseLeasesIfClosed(errandId: string): Promise<void> {
  let closedCleanly = false;
  /* eslint-disable no-catch-all/no-catch-all -- failed close must retain site leases rather than throwing past cleanup */
  try {
    await runtime.closeJob(errandId);
    closedCleanly = true;
  } catch (error) {
    log.warn('Failed to close errand browser tabs; retaining site leases', {
      errandId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  /* eslint-enable no-catch-all/no-catch-all */
  if (!closedCleanly) return;
  const stillOpen = runtime.existingPagesForErrand(errandId).some((page) => !page.isClosed());
  if (stillOpen) {
    log.warn('Errand browser tab remained open after closeJob; retaining site leases', { errandId });
    return;
  }
  await releaseErrandSiteLeases(errandId);
}

/** Withdraws any delivered legacy `browser_takeover` approval cards left over from pre-overhaul upgrades. */
export async function withdrawRetiredBrowserTakeoverApprovals(): Promise<number> {
  const db = getDb();
  if (!getDeliveryAdapter() || !(await db.hasTable('pending_approvals'))) return 0;
  const rows = await db.all<{ approval_id: string }>(
    "SELECT approval_id FROM pending_approvals WHERE status = 'pending' AND action = 'browser_takeover'",
  );
  let withdrawn = 0;
  for (const row of rows) {
    const approval = await detachApproval(row.approval_id);
    if (!approval) continue;
    await finishApprovalWithdrawal(
      approval,
      'This browser check was retired during an upgrade.',
      'withdrawn',
      'Open the Browser page to check or resume if still needed.',
    );
    withdrawn += 1;
  }
  return withdrawn;
}

configureErrandControlHooks({
  onViewerState: (errandId) => errandCockpit.viewerState(errandId),
  onStateChange: (errand) => errandCockpit.broadcastErrandState(errand),
  onDecisionChange: (errandId, decision) => errandCockpit.broadcastErrandDecision(errandId, decision),
  onControlEvict: (errandId, newEpoch) => errandCockpit.evictPriorController(errandId, newEpoch),
  onClearWatchOverlay: (errandId) => errandCockpit.clearWatchOverlay(errandId),
  onDrainInput: (errandId, scope) => errandCockpit.beginDrain(errandId, scope),
  onDrainFinished: (errandId) => errandCockpit.finishDrain(errandId),
  onYieldAgent: (errandId) => queue?.yieldJobForTakeover(errandId),
  onCloseErrandTabs: async (errandId) => {
    await errandCockpit.detachErrand(errandId, 'Errand closed');
    await closeErrandTabsAndReleaseLeasesIfClosed(errandId);
  },
  onControllerAttached: async (errandId) => {
    await Promise.all(runtime.existingPagesForErrand(errandId).map(returnWaitingPassword));
  },
  onScrubErrandTabs: async (errandId) => {
    const pages = runtime.existingPagesForErrand(errandId);
    const settled = await Promise.all(pages.map((page) => settleReturnedPassword(runtime, errandId, page)));
    const scrub = await scrubTakeoverSecretInputsAcrossPages(pages);
    // Not a page that is still changing: one that kept its password closes.
    return settled.every(Boolean) ? scrub : { ...scrub, unreadableFrame: true, retry: undefined };
  },
  onResetErrandRefs: async (errandId) => {
    for (const page of runtime.existingPagesForErrand(errandId)) {
      if (!page.isClosed()) resetPageObservation(page);
    }
  },
  onCancelRemotePayment: (intent, errandId) => reconcileRemotePaymentCancellation(getDb(), intent, errandId, { queue }),
  onCleanPaymentDom: async (errandId) => {
    await cleanErrandPaymentDom(errandId, runtime);
  },
  onWakeErrandAgent: (errand, reason, payload, messageId) =>
    wakeErrandAgentSession(errand, reason, payload, {
      messageId,
      retryWake: messageId !== undefined,
    }),
  onApprovedAction: (decision) =>
    getBrowserQueue().enqueueInternal(
      decision.errand_id,
      'browser_confirmed_action',
      { decision_id: decision.id },
      `confirmed-${decision.id}`,
    ),
  onWakeWaitingErrands: async (errandIds) => {
    await getBrowserQueue().wakeWaiters(errandIds, 'profile-lease-released');
  },
  onSpawnPrincipalErrand: (source, startUrl) => spawnPrincipalErrandWithSession(source, startUrl),
});
configureWatchAlertHook((alert) => errandCockpit.broadcastWatchAlert(alert));
export function getBrowserRuntime(): BrowserRuntime {
  return runtime;
}

let watchScheduler: BrowserWatchScheduler | undefined;
let reconcileTimer: NodeJS.Timeout | undefined;
let reconciling = false;
let detachHostAbort: (() => void) | undefined;
onContainerStopped(() => runtime.releaseUnusedPages());
onHostStart(async ({ signal }) => {
  const closeAdmission = (): void => runtime.closeAdmission();
  signal.addEventListener('abort', closeAdmission, { once: true });
  detachHostAbort = () => signal.removeEventListener('abort', closeAdmission);
  if (signal.aborted) closeAdmission();
  setBrowserAdmissionReady(false);
  const activeQueue = getBrowserQueue();
  configureBrowserCancellation(activeQueue);
  configureTakeoverQueue(activeQueue);
  let recovered = false;
  const optional = async (operation: () => Promise<void>): Promise<boolean> => {
    // Optional capability failures must not stop messaging or later cleanup.
    /* eslint-disable no-catch-all/no-catch-all -- each optional host task has an independent retry boundary */
    try {
      await operation();
      return true;
    } catch (_error) {
      log.warn('Browser runtime unavailable', { reason: 'browser_unavailable' });
      return false;
    }
    /* eslint-enable no-catch-all/no-catch-all */
  };
  const reconcile = async (): Promise<void> => {
    const ready = await optional(async () => {
      if (!recovered) {
        await withdrawRetiredBrowserTakeoverApprovals().catch(() => undefined);
        await scrubStaleJudgeInboundImages().catch(() => undefined);
        await recoverBrowserSignInMail();
        await recoverAndStartBrowserQueue(activeQueue);
        startPaymentPoller(activeQueue, enqueuePurchaseCommit);
        recovered = true;
      }
      if (hasPendingAbandonedJudgeScrub()) {
        await scrubAbandonedJudgeInboundImages().catch(() => undefined);
      }
      await reconcileBrowserGroup();
      await runtime.reconcile();
    });
    setBrowserAdmissionReady(ready && !signal.aborted);
    if (!ready || signal.aborted) {
      const scheduler = watchScheduler;
      watchScheduler = undefined;
      if (scheduler) await optional(() => scheduler.stop());
    } else if (!watchScheduler) {
      await optional(async () => {
        await repairBrowserWatchChecks(activeQueue);
        const scheduler = createBrowserWatchScheduler(activeQueue);
        try {
          scheduler.start(signal);
          watchScheduler = scheduler;
        } catch (error) {
          await scheduler.stop();
          throw error;
        }
      });
    }
  };
  const maintain = async (): Promise<void> => {
    // Failed mandatory recovery cannot be bypassed by expiry or session work.
    if (!recovered) return;
    for (const task of [
      () => withdrawRetiredBrowserTakeoverApprovals().then(() => undefined),
      () => activeQueue.retryAnswers(),
      () => sweepBrowserJobSessions(),
      () => cleanupBrowserSignInMail(),
      () => sweepBrowserErrandHolds().then(() => undefined),
      () => recoverPendingErrandDecisionWakes().then(() => undefined),
      () => notifyOrphanCredentialAttempts(),
      () => sweepBrowserPurchaseState(activeQueue),
      () => sweepBrowserPaymentIntents(activeQueue),
      () => runtime.releaseUnusedPages(),
    ])
      await optional(task);
  };
  await reconcile();
  await maintain();
  if (signal.aborted) {
    await runtime.stop();
    return;
  }
  reconcileTimer = setInterval(() => {
    if (reconciling) return;
    reconciling = true;
    void (async () => {
      await reconcile();
      await maintain();
    })()
      .catch(() => log.warn('Browser runtime unavailable', { reason: 'browser_unavailable' }))
      .finally(() => {
        reconciling = false;
      });
  }, 30_000);
  reconcileTimer.unref();
});

export const browserActions: BrowserActions = {
  browser: browserAction,
  fill_credentials: fillCredentialsAction,
  pay: purchaseAction,
  watch_page: watchPageAction,
  browser_purchase_commit: purchaseCommitAction,
  browser_confirmed_action: confirmedAction,
};

export const browserQueueFollowUps = {
  finishRequestedCancellation,
  recordUnknownBrowserPurchaseRequest,
};

export function createBrowserQueue(store: BrowserStore, runtime: BrowserExecutionContext['runtime']): BrowserQueue {
  return new BrowserQueue(store, runtime, browserActions, browserQueueFollowUps);
}

/** All mandatory durable recovery finishes before any queued worker can run. */
export async function recoverAndStartBrowserQueue(queue: BrowserQueue): Promise<void> {
  await sweepBrowserStartup(queue);
  await resumeBrowserPurchaseCommits(queue);
  await queue.start();
}

let queue: BrowserQueue | undefined;
export function getBrowserQueue(): BrowserQueue {
  queue ??= createBrowserQueue(new BrowserStore(), runtime);
  return queue;
}
registerBrowserActionDelivery('browser', getBrowserQueue);
registerBrowserActionDelivery('fill_credentials', getBrowserQueue);
registerBrowserActionDelivery('pay', getBrowserQueue);
registerBrowserActionDelivery('watch_page', getBrowserQueue);
registerBrowserDelegateDelivery();
configureBrowserDelegateHooks({
  closeErrandTabs: async (errandId) => {
    await errandCockpit.detachErrand(errandId, 'Errand cancelled');
    await runtime.closeJob(errandId);
  },
  cleanPaymentDom: async (errandId) => {
    await cleanErrandPaymentDom(errandId, runtime);
  },
  wakeWaitingErrands: async (errandIds) => {
    await getBrowserQueue().wakeWaiters(errandIds, 'errand-hold-settled');
  },
});
registerBrowserJudgeDelivery();
registerSignInMailDelivery();
configureBrowserPurchaseQueue(getBrowserQueue);
registerPaymentOrchestratorHandlers(getBrowserQueue);
registerWebMount(loginsWebMount);
registerWebMount(browserTakeoverWebMount);
registerCredentialAuthorityDelivery(getBrowserQueue);

export {
  BrowserStore,
  browserRequestId,
  markBrowserRequestCommitStarted,
  type BrowserJob,
  type BrowserRequest,
} from './db.js';
export { registerBrowserActionDelivery } from './queue.js';
export type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
export { ensureLeanNavigationGuard, withErrandNavigationGuard } from './navigation-guard.js';
export { observePage, pinBrowserRefs, disposeBrowserRefs, type BrowserRef, type PinnedBrowserRef } from './observe.js';
export { registerPageSecret, releasePageSecret, redactPageText, pageHasSecret } from './page-privacy.js';
onHostShutdown(async () => {
  runtime.closeAdmission();
  detachHostAbort?.();
  detachHostAbort = undefined;
  setBrowserAdmissionReady(false);
  const paymentPollerStopped = stopPaymentPoller();
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = undefined;
  const scheduler = watchScheduler;
  watchScheduler = undefined;
  try {
    const stopped = await Promise.allSettled([
      errandCockpit.closeAll('Host shutting down'),
      paymentPollerStopped,
      scheduler?.stop(),
      queue?.stop(),
      runtime.shutdown(),
    ]);
    const failure = stopped.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  } finally {
    try {
      await recoverBrowserSignInMail();
    } finally {
      queue = undefined;
    }
  }
});

register({
  name: 'gws-ea-browser-health',
  description: 'Report host browser policy, active listener ports and owned Chrome state.',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    if (Object.keys(raw).length) throw new Error(`Unknown browser health field: --${Object.keys(raw)[0]}`);
    return undefined;
  },
  handler: async () => browserHealth(runtime.state()),
});

register({
  name: 'gws-ea-browser-evidence',
  description: 'Inspect existing browser job timing and operational metadata.',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    if (Object.keys(raw).some((key) => key !== 'job') || typeof raw.job !== 'string' || !raw.job.trim())
      throw new Error('Browser evidence requires only --job <thread>.');
    return { job: raw.job };
  },
  async handler({ job }) {
    try {
      return await readBrowserEvidence(job);
    } catch (_error) {
      throw new Error('Browser metadata is unavailable for this job.', { cause: _error });
    }
  },
});
