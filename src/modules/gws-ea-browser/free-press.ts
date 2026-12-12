import { errors, type ElementHandle, type Page } from 'playwright-core';
import {
  approvedPress,
  BrowserActivationError,
  consentBeforeSubmission,
  DEFAULT_ACTION_BUDGET_MS,
  type PaymentAdmission,
} from './activation.js';
import type { ActivationIntent, BrowserNavigationGuard } from './commit-classifier.js';
import { bookingDialogNode } from './control-facts.js';
import { isBookingConfirmation, reviewedMerchantFlow } from './control-policy.js';
import { genericCheckoutSignature } from './generic-signature.js';
import { readFreeCheckout, type FreeCheckout } from './merchant-read.js';
import { mainDocumentLoader, pageFieldHoldsHostSecret } from './page-privacy.js';

/** The job a free checkout's press belongs to, and what the press spends. */
export interface FreePressScope {
  readonly jobId: string;
  /** Runs once every check has passed, immediately before the press: claims what a booking spends in the job. */
  pressStarting(checkout: FreeCheckout, at: string): Promise<FreePressStart>;
}

/** A free press about to run, and how what it claimed settles. */
export interface FreePressStart {
  /** The merchant's paid attempts whose outcome nobody has recorded, which the press does not wait on. */
  readonly unresolved: readonly string[];
  /** When the press ran, as the agent reads it: on the principal's clock. */
  readonly pressedAt: string;
  /** The press may have reached the site: what it claimed is spent. */
  reached(): Promise<void>;
  /** The press proved it never reached the page: what it claimed goes back as it was. */
  neverReached(): Promise<void>;
}

/** A free checkout's press: the merchant, when, and the merchant's paid attempts nobody has recorded an outcome for. */
export interface FreePressFacts {
  readonly site: string;
  readonly pressed_at: string;
  readonly unresolved_attempts?: readonly string[];
}
/** What a free checkout's press answers: pressed now, or the earlier press a repeat would have repeated. */
export type FreePressAnswer = FreePressFacts & { readonly status: 'pressed' | 'already_pressed' };

/** A job's free press: a repeat with the same facts would book the same table twice. */
interface FreePress {
  readonly site: string;
  readonly facts: string;
  readonly at: string;
  /** `at` as the agent reads it. */
  readonly pressedAt: string;
  readonly page: WeakRef<Page>;
}
/** Each job's presses that may have landed, latest last. */
const freePresses = new Map<string, readonly FreePress[]>();
const latestFreePress = (jobId: string): FreePress | undefined => freePresses.get(jobId)?.at(-1);

// A dialog is a candidate for a later verification action, never an ambient grant.
export interface FreeDialog {
  readonly kind: 'verification';
  readonly admission: PaymentAdmission<'free'>;
  readonly document: string;
  readonly node: number;
  readonly until: number;
}
const freeDialogs = new WeakMap<Page, FreeDialog | { readonly kind: 'opening' }>();
const FREE_DIALOG_MS = 15 * 60_000;
const watchedDocuments = new WeakSet<Page>();

export function currentFreeDialog(page: Page): FreeDialog | undefined {
  const dialog = freeDialogs.get(page);
  if (dialog?.kind !== 'verification') return undefined;
  if (dialog.until > Date.now()) return dialog;
  freeDialogs.delete(page);
  return undefined;
}

export async function verifyFreeDialog(page: Page, control: ElementHandle): Promise<FreeDialog | undefined> {
  const dialog = currentFreeDialog(page);
  if (!dialog || (await bookingDialogNode(page, control).catch(() => undefined)) !== dialog.node) return undefined;
  const document = await mainDocumentLoader(page).catch(() => undefined);
  return document === dialog.document && currentFreeDialog(page) === dialog ? dialog : undefined;
}

export function closeFreeDialog(page: Page): void {
  freeDialogs.delete(page);
}

function openFreeDialog(page: Page, dialog: FreeDialog): void {
  freeDialogs.set(page, dialog);
  if (watchedDocuments.has(page)) return;
  watchedDocuments.add(page);
  // A same-document navigation keeps the dialog; a new main document ends it.
  page.on('framenavigated', (frame) => {
    const active = currentFreeDialog(page);
    if (frame !== page.mainFrame() || !active) return;
    void mainDocumentLoader(page)
      .catch(() => undefined)
      .then((loader) => {
        if (loader !== active.document && freeDialogs.get(page) === active) freeDialogs.delete(page);
      });
  });
}

/** When job `jobId` last pressed a free checkout, which counts as a step toward a booking. */
export function lastFreePress(jobId: string): { readonly site: string; readonly at: string } | undefined {
  const press = latestFreePress(jobId);
  return press && { site: press.site, at: press.at };
}

/** Whether job `jobId`'s page still shows the dialog its free press opened, where a texted code may still land. */
export function freePressInProgress(jobId: string): boolean {
  const page = latestFreePress(jobId)?.page.deref();
  return Boolean(page && !page.isClosed() && currentFreeDialog(page));
}

/**
 * A free checkout's press, as the host presses an approved one: the consent pass, a fresh read immediately before
 * that finds it still free and unchanged, and the press under the checkout origin's admission. Its script requests
 * to payment objects stay refused. A repeat of any of the job's free presses with the same facts presses nothing.
 */
export async function pressFreeCheckout(
  page: Page,
  guard: BrowserNavigationGuard,
  element: ElementHandle,
  operation: () => Promise<void>,
  checkout: FreeCheckout,
  intent: ActivationIntent & { readonly freePress: FreePressScope },
): Promise<FreePressAnswer> {
  const scope = intent.freePress;
  const facts = JSON.stringify(checkout.facts);
  // Only on the page it was pressed in: a page the job lost with its dialog leaves a checkout to rebuild and press.
  const earlier = freePresses.get(scope.jobId) ?? [];
  const repeated = earlier.find(
    (press) => press.page.deref() === page && press.site === checkout.site && press.facts === facts,
  );
  if (repeated) return { status: 'already_pressed', site: repeated.site, pressed_at: repeated.pressedAt };
  await guard.actionsSettled();
  if (await pageFieldHoldsHostSecret(page)) throw new BrowserActivationError('secret_field');
  await consentBeforeSubmission(page, element, intent);
  const admission = await approvedPress(
    page,
    element,
    'free',
    reviewedMerchantFlow(new URL(page.url())),
    checkout.facts.flowId === genericCheckoutSignature.id ? { origin: checkout.origin } : undefined,
  );
  if (!admission) throw new BrowserActivationError('purchase_control');
  await intent.assertActive?.();
  // Bind only a newly opened dialog. An unreadable page gets no later verification grant.
  const canOpen =
    checkout.books &&
    (await element.ownerFrame()) === page.mainFrame() &&
    (await bookingDialogNode(page)
      .then((node) => node === undefined)
      .catch(() => false));
  // The consent pass may have changed the form: the booking must still read as the same free one.
  const latest = await readFreeCheckout(page, element);
  if (!latest || latest.site !== checkout.site || JSON.stringify(latest.facts) !== facts)
    throw new BrowserActivationError('purchase_control');
  const document = await mainDocumentLoader(page).catch(() => undefined);
  const opening = { kind: 'opening' } as const;
  const at = new Date().toISOString();
  const start = await scope.pressStarting(checkout, at);
  freePresses.set(scope.jobId, [
    ...earlier,
    { site: checkout.site, facts, at, pressedAt: start.pressedAt, page: new WeakRef(page) },
  ]);
  // Until the click runs, and again when it fails before dispatching, nothing reached the site.
  const previous = currentFreeDialog(page);
  let reached = false;
  const press = async (): Promise<void> => {
    freeDialogs.set(page, opening);
    reached = true;
    try {
      await operation();
    } catch (error) {
      if (neverDispatched(error)) reached = false;
      throw error;
    }
  };
  try {
    await guard.duringAction(intent.remaining?.() ?? DEFAULT_ACTION_BUDGET_MS, press, { booking: admission });
  } finally {
    // A press that may have landed is never repeated, and an earlier dialog's admission never outlives it; one that
    // never ran leaves the job as it was.
    if (reached) {
      await start.reached();
    } else {
      if (freeDialogs.get(page) === opening) {
        if (previous) freeDialogs.set(page, previous);
        else freeDialogs.delete(page);
      }
      if (earlier.length) freePresses.set(scope.jobId, earlier);
      else freePresses.delete(scope.jobId);
      await start.neverReached();
    }
  }
  // Teardown or another press can revoke the opening while any read is pending.
  if (freeDialogs.get(page) === opening) {
    const node =
      canOpen && document && !page.isClosed() ? await bookingDialogNode(page).catch(() => undefined) : undefined;
    const loader = node ? await mainDocumentLoader(page).catch(() => undefined) : undefined;
    if (freeDialogs.get(page) === opening) {
      if (node && document && document === loader) {
        openFreeDialog(page, {
          kind: 'verification',
          document,
          node,
          until: Date.parse(at) + FREE_DIALOG_MS,
          admission: {
            kind: 'free',
            matches: (url, resource) => admission.matches(url, resource) && isBookingConfirmation(url),
            classify: admission.classify,
          },
        });
      } else freeDialogs.delete(page);
    }
  }
  return {
    status: 'pressed',
    site: checkout.site,
    pressed_at: start.pressedAt,
    ...(start.unresolved.length ? { unresolved_attempts: [...start.unresolved] } : {}),
  };
}

/**
 * Whether a press's own failure proves its click never reached the page. Playwright's click waits for nothing after
 * it dispatches, so its timeout means the actionability checks never passed: the control stayed covered, hidden or
 * disabled. The executor answers that timeout as `not_actionable`.
 */
function neverDispatched(error: unknown): boolean {
  return (
    error instanceof errors.TimeoutError ||
    (error instanceof Error && 'reason' in error && error.reason === 'not_actionable')
  );
}
