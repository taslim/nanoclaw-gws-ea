import { recoverCredentialAttempts } from './credential-operations.js';
import type { PersistentIdentityContext } from './errands.js';
import { recoverBrowserPaymentIntents } from './payment-orchestrator.js';
import { recoverBrowserPurchases } from './purchase.js';
import type { BrowserQueue } from './queue.js';
import { recoverBrowserErrandsOnStartup } from './takeover-approval.js';
import { recoverBrowserWatchState } from './watch-state.js';

/** Runs before workers: a marker is never interpreted as permission to repeat a press. */
export async function sweepBrowserStartup(queue: BrowserQueue): Promise<void> {
  await recoverBrowserErrandsOnStartup();
  await recoverBrowserPaymentIntents(queue);
  await recoverBrowserPurchases(queue);
  await recoverBrowserWatchState(queue);
  await recoverCredentialAttempts();
  for (const request of await queue.store.pending()) {
    await queue.finish(request, await queue.interruptedAnswer(request, !request.started_at));
  }
  for (const request of await queue.store.undelivered()) await queue.deliver(request);
  const jobs = await queue.store.db.all<{ job_id: string }>(
    "SELECT DISTINCT job_id FROM gws_ea_browser_site_leases WHERE state <> 'purchase'",
  );
  for (const job of jobs) {
    const sites = await queue.store.db.all<{ identity_context: PersistentIdentityContext; site: string }>(
      "SELECT identity_context, site FROM gws_ea_browser_site_leases WHERE job_id = ? AND state <> 'purchase'",
      job.job_id,
    );
    for (const site of sites) {
      await queue.wakeWaiters(
        await queue.leases.release(job.job_id, site.site, undefined, site.identity_context),
        `startup:${job.job_id}:${site.identity_context}:${site.site}`,
      );
    }
  }
}
