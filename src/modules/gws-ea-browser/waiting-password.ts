import type { Frame, Page } from 'playwright-core';

import { log } from '../../log.js';
import type { BrowserExecutionContext } from './actions.js';
import { nativeDocumentReplaced, returnNativePassword, type NativeCredentialBinding } from './authentication-submit.js';
import { discardSecretPage, settleFilledSecrets } from './fill.js';
import { ensureLeanNavigationGuard } from './navigation-guard.js';
import { withinTime } from './page-targets.js';
import { bindPageSecretDocuments, registerPageSecret, releasePageSecret } from './page-privacy.js';
import { holdOnSite } from './submission-hold.js';

/**
 * A site can answer a sign-in with a puzzle and read its form again once a person has solved it. The host has cleared
 * the password by then, so it keeps how to read and place it again, never the password, for the principal's turn.
 */
export interface WaitingPassword {
  readonly frame: Frame;
  /** The registrable domain the password stays on. */
  readonly site: string;
  readonly field: NativeCredentialBinding;
  /** Rejects when the saved login has changed or gone since the page was given its password. */
  readonly read: () => Promise<string>;
}
interface ReturnedPassword {
  readonly value: string;
  /** Only once the value is proven off the page. */
  readonly end: () => void;
}

const RETURN_WAIT_MS = 3_000;
const SETTLE_WAIT_MS = 5_000;

const waiting = new WeakMap<Page, WaitingPassword>();
/** Set before the page is touched, so a handback can wait for a return still under way. Never rejects. */
const returned = new WeakMap<Page, Promise<ReturnedPassword | undefined>>();

export function rememberWaitingPassword(page: Page, password: WaitingPassword): void {
  waiting.set(page, password);
}

async function returnPassword(page: Page, { frame, site, field, read }: WaitingPassword) {
  const value = await read();
  const release = await holdOnSite(await ensureLeanNavigationGuard(page), site, [value]);
  registerPageSecret(page, value);
  const end = (): void => {
    page.off('framenavigated', changed);
    page.off('framedetached', changed);
    page.off('close', end);
    release();
    releasePageSecret(page, value);
    returned.delete(page);
  };
  // Signed in, the principal goes on to other sites: nothing of the old document is left to hold.
  const changed = (): void => {
    void nativeDocumentReplaced(frame, field).then((replaced) => (replaced ? end() : undefined));
  };
  page.on('framenavigated', changed);
  page.on('framedetached', changed);
  page.on('close', end);
  await bindPageSecretDocuments(page, value).catch(() => undefined);
  if (await returnNativePassword(frame, field, value)) return { value, end };
  end();
  return undefined;
}

/** Puts the password back into its empty field, in the same document, now that the principal controls the page. */
export async function returnWaitingPassword(page: Page): Promise<void> {
  const password = waiting.get(page);
  if (!password || returned.has(page) || page.isClosed()) return;
  const work = returnPassword(page, password).catch(() => undefined);
  returned.set(page, work);
  void work.then((result) => {
    if (!result && returned.get(page) === work) returned.delete(page);
  });
  await withinTime(work, RETURN_WAIT_MS).catch(() => log.warn('A waiting sign-in page did not take its password back'));
}

/** Before the agent sees the page again. False means the password may still be on a live page, so its hold stays. */
export async function settleReturnedPassword(
  runtime: Pick<BrowserExecutionContext['runtime'], 'discardPage'>,
  jobId: string,
  page: Page,
): Promise<boolean> {
  const work = returned.get(page);
  if (!work) return true;
  const result = await withinTime(work, SETTLE_WAIT_MS).catch(() => null);
  if (result === undefined) return true;
  if (result === null) return discardSecretPage(runtime, jobId, page);
  if (!(await settleFilledSecrets({ runtime, job: { id: jobId } }, page, [result.value], true))) return false;
  result.end();
  return true;
}
