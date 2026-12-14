import { configureBrowserSiteInfo } from './observe.js';
import '../gws-ea-whereabouts/index.js';
/** Optional, host-owned Chrome runtime. Importing only registers; Chrome launches on first use, not at host start. */

import { invalidArgs } from '../../cli/delivery-action.js';
import { register } from '../../cli/registry.js';
import { getDb } from '../../db/connection.js';
import { registerMigration } from '../../db/migrations/index.js';
import { onContainerStopped, onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { isContainerRunning } from '../../container-runner.js';
import { log } from '../../log.js';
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
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserPurchaseOutcomesMigration,
  browserReservationBoundsMigration,
  browserQueueMigration,
  browserRecipesMigration,
  browserWatchesMigration,
  browserWatchAddressMigration,
  browserWatchRegionMigration,
  browserWatchReleaseMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { freePressInProgress } from './free-press.js';
import { notifyPendingIncidents } from './incidents.js';
import { registerBrowserJudgeDelivery } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import { BrowserQueue, registerBrowserActionDelivery } from './queue.js';
import { browserAction } from './executor.js';
import { configureBrowserDelegateHooks, registerBrowserDelegateDelivery } from './delegate.js';

import { saveRecipeAction, runRecipeAction } from './recipes.js';

import './capability.js';
import { fillSecretAction, readVaultSiteInfo } from './fill.js';
import {
  credentialFormAction,
  fillCredentialsAction,
  registerCredentialAuthorityDelivery,
} from './credential-operations.js';
import { browserAdmissionReady, setBrowserAdmissionReady } from './group.js';
import './destination-policy.js';
import './guidance.js';
import {
  configureBrowserCancellation,
  finishRequestedCancellation,
  registerBrowserCancellationDelivery,
  sweepBrowserJobSessions,
} from './cancel.js';
import { reconcileBrowserGroup } from './reconcile.js';
import { browserSignInAssistantOnlyMigration, browserSignInMigration } from './sign-in-migration.js';
import {
  cleanupBrowserSignInMail,
  recoverBrowserSignInMail,
  registerSignInMailDelivery,
  signInCodeAction,
} from './sign-in-mail.js';
import {
  enqueuePurchaseCommit,
  registerBrowserPurchaseDelivery,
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
import { registerPurchaseOutcomeDelivery } from './purchase-outcome.js';
import { registerReservationGuaranteeDelivery } from './reservation-guarantee.js';
import { recoverConsentOutcomes, registerConsentGrantsDelivery, requestConsentAction } from './consent-approval.js';
import {
  configureErrandControlHooks,
  configureTakeoverQueue,
  configureTakeoverSessionHooks,
  disconnectLiveBrowserTakeovers,
  recoverPendingErrandDecisionWakes,
  recoverTakeoverOutcomes,
  requestTakeoverAction,
  shutdownBrowserTakeovers,
  sweepBrowserErrandHolds,
  sweepBrowserTakeovers,
} from './takeover-approval.js';
import { errandCockpit, takeoverSessions } from './takeover-session.js';
import { resetPageObservation } from './observe.js';
import { registerDisclosureDelivery } from './disclosures.js';
import { loginsWebMount } from './web/mount.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { registerWebMount } from '../gws-ea-web/mounts.js';
import { watchAction, listWatchesAction, cancelWatchAction, watchBookAction } from './watches.js';

import type { BrowserActions, BrowserExecutionContext } from './actions.js';
import { sweepBrowserStartup } from './start-sweep.js';
import { notifyOrphanCredentialAttempts } from './credential-operations.js';
import { createBrowserWatchScheduler, repairBrowserWatchChecks, type BrowserWatchScheduler } from './scheduler.js';

configureBrowserSiteInfo({ vault: readVaultSiteInfo });
configureTakeoverSessionHooks(takeoverSessions.hooks);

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

const runtime = new BrowserRuntime(undefined, browserAdmissionReady, undefined, async (jobId) => {
  const store = new BrowserStore();
  const db = store.db;
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await new ErrandControlCoordinator(db).getErrand(jobId);
    if (errand) {
      if (
        errand.controller === 'principal' ||
        errand.controller === 'principal_claiming' ||
        errand.controller === 'awaiting_decision'
      ) {
        return true;
      }
      if (
        (errand.controller === 'principal_frozen' || errand.controller === 'principal_paused') &&
        (!errand.hold_expires_at || Date.parse(errand.hold_expires_at) > Date.now())
      ) {
        return true;
      }
    }
  }
  const job = await store.getJob(jobId);
  if (!job || job.cancelled) return false;
  return (
    isContainerRunning(job.browser_session_id) ||
    (await store.hasPending(jobId)) ||
    (await store.hasCheckoutPageHold(jobId)) ||
    (await store.hasTakeoverPageHold(jobId)) ||
    // A free booking's verification dialog waits on a code the site texted, within the site's hold on the table.
    freePressInProgress(jobId)
  );
});

configureErrandControlHooks({
  onStateChange: (errand) => errandCockpit.broadcastErrandState(errand),
  onDecisionChange: (errandId, decision) => errandCockpit.broadcastErrandDecision(errandId, decision),
  onControlEvict: (errandId, newEpoch) => errandCockpit.evictPriorController(errandId, newEpoch),
  onClearWatchOverlay: (errandId) => errandCockpit.clearWatchOverlay(errandId),
  onDrainInput: (errandId) => errandCockpit.drainInput(errandId),
  onYieldAgent: (errandId) => {
    queue?.yieldJobForTakeover(errandId);
  },
  onCloseErrandTabs: async (errandId) => {
    await errandCockpit.detachErrand(errandId, 'Errand closed');
    try {
      await runtime.closeJob(errandId);
    } finally {
      const db = getDb();
      if (await db.hasTable('gws_ea_browser_site_leases')) {
        const waiting = await new SiteLeaseStore(db).release(errandId);
        if (waiting.length > 0) {
          await queue?.wakeWaiters(waiting, `errand-close:${errandId}`).catch((error: unknown) => {
            log.warn('Failed to wake site waiters after errand tab close', {
              errandId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    }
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
});
export function getBrowserRuntime(): BrowserRuntime {
  return runtime;
}

let watchScheduler: BrowserWatchScheduler | undefined;
let reconcileTimer: NodeJS.Timeout | undefined;
let reconciling = false;
let detachHostAbort: (() => void) | undefined;
let detachTakeoverDisconnect: (() => void) | undefined;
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
  detachTakeoverDisconnect?.();
  detachTakeoverDisconnect = runtime.onDisconnected(() => {
    void disconnectLiveBrowserTakeovers(activeQueue).catch(() =>
      log.warn('Browser takeovers could not be disconnected', { reason: 'disconnected' }),
    );
  });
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
        await recoverBrowserSignInMail();
        await recoverAndStartBrowserQueue(activeQueue);
        startPaymentPoller(activeQueue, enqueuePurchaseCommit);
        recovered = true;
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
      () => activeQueue.retryAnswers(),
      () => sweepBrowserJobSessions(),
      () => cleanupBrowserSignInMail(),
      () => recoverConsentOutcomes(),
      () => sweepBrowserTakeovers(activeQueue),
      () => sweepBrowserErrandHolds().then(() => undefined),
      () => recoverPendingErrandDecisionWakes().then(() => undefined),
      () => recoverTakeoverOutcomes(activeQueue),
      () => notifyOrphanCredentialAttempts(),
      () => sweepBrowserPurchaseState(activeQueue),
      () => sweepBrowserPaymentIntents(activeQueue),
      () => notifyPendingIncidents(),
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

/** to: browser */
const watchPageAction: BrowserActions['watch_page'] = {
  validate(content) {
    const operation = content.operation;
    if (operation === 'list') return { operation: 'list' };
    if (operation === 'cancel') return { operation: 'cancel', ...cancelWatchAction.validate(content) };
    if (operation === 'create') {
      const rest = { ...content };
      delete rest.operation;
      return { operation: 'create', ...watchAction.validate(rest) };
    }
    throw invalidArgs('watch_page requires operation: create, list, or cancel.');
  },
  execute(context, payload) {
    if (payload.operation === 'list') return listWatchesAction.execute(context, {});
    if (payload.operation === 'cancel') return cancelWatchAction.execute(context, payload);
    const rest = { ...payload };
    delete rest.operation;
    return watchAction.execute(context, rest);
  },
};

export const browserActions: BrowserActions = {
  browser: browserAction,
  fill_credentials: fillCredentialsAction,
  pay: purchaseAction,
  watch_page: watchPageAction,
  fill_secret: fillSecretAction,
  credential_form: credentialFormAction,
  sign_in_code: signInCodeAction,
  save_recipe: saveRecipeAction,
  run_recipe: runRecipeAction,
  request_consent: requestConsentAction,
  request_takeover: requestTakeoverAction,
  purchase: purchaseAction,
  browser_purchase_commit: purchaseCommitAction,
  watch: watchAction,
  list_watches: listWatchesAction,
  cancel_watch: cancelWatchAction,
  browser_watch_book: watchBookAction,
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
registerBrowserActionDelivery('fill_secret', getBrowserQueue);
registerBrowserActionDelivery('credential_form', getBrowserQueue);
registerBrowserActionDelivery('sign_in_code', getBrowserQueue);
registerBrowserActionDelivery('save_recipe', getBrowserQueue);
registerBrowserActionDelivery('run_recipe', getBrowserQueue);
registerBrowserActionDelivery('request_consent', getBrowserQueue);
registerBrowserActionDelivery('request_takeover', getBrowserQueue);
for (const name of ['watch', 'list_watches', 'cancel_watch'] as const)
  registerBrowserActionDelivery(name, getBrowserQueue);
registerBrowserDelegateDelivery();
configureBrowserDelegateHooks({
  closeErrandTabs: async (errandId) => {
    await errandCockpit.detachErrand(errandId, 'Errand cancelled');
    await runtime.closeJob(errandId);
  },
  cleanPaymentDom: async (errandId) => {
    await cleanErrandPaymentDom(errandId, runtime);
  },
});
registerBrowserCancellationDelivery(getBrowserQueue);
registerBrowserJudgeDelivery();
registerSignInMailDelivery();
registerBrowserPurchaseDelivery(getBrowserQueue);
registerPaymentOrchestratorHandlers(getBrowserQueue);
registerPurchaseOutcomeDelivery(getBrowserQueue);
registerReservationGuaranteeDelivery();
registerConsentGrantsDelivery();
registerDisclosureDelivery();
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
export type { BrowserCommitmentContinuation, BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
export {
  activateControl,
  classifyActivation,
  ensureBrowserNavigationGuard,
  withBrowserJobNavigation,
} from './commit-classifier.js';
export { observePage, pinBrowserRefs, disposeBrowserRefs, type BrowserRef, type PinnedBrowserRef } from './observe.js';
export { registerPageSecret, releasePageSecret, redactPageText, pageHasSecret } from './page-privacy.js';
onHostShutdown(async () => {
  runtime.closeAdmission();
  detachHostAbort?.();
  detachHostAbort = undefined;
  detachTakeoverDisconnect?.();
  detachTakeoverDisconnect = undefined;
  setBrowserAdmissionReady(false);
  const paymentPollerStopped = stopPaymentPoller();
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = undefined;
  const scheduler = watchScheduler;
  watchScheduler = undefined;
  let takeoverShutdownError: unknown;
  try {
    try {
      await shutdownBrowserTakeovers(queue);
      // eslint-disable-next-line no-catch-all/no-catch-all -- shutdown must still stop scheduler, queue, and Chrome runtime before rethrowing
    } catch (error) {
      takeoverShutdownError = error;
    }
    const stopped = await Promise.allSettled([
      paymentPollerStopped,
      scheduler?.stop(),
      queue?.stop(),
      runtime.shutdown(),
    ]);
    const failure = stopped.find((result) => result.status === 'rejected');
    if (takeoverShutdownError !== undefined) throw takeoverShutdownError;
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

export { classifyNavigationUrl, type NavigationUrlPurpose } from './control-policy.js';
