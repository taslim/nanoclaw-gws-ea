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
import { NativeClickActionabilityError } from './native-click.js';
import { mainDocumentLoader, pageFieldHoldsHostSecret } from './page-privacy.js';

/** The job a free checkout's press belongs to, and what the press spends. */
export interface FreePressScope {
  readonly jobId: string;
  /** Claims what the booking spends, or refuses a formless step that would need a watch claim. */
  pressStarting(checkout: FreeCheckout, at: string): Promise<FreePressStart | undefined>;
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

/** Only an eligible press returns an observer. The guard owns its deadline and revocation. */
export type BookingObserver = (active: () => boolean) => Promise<void>;
export interface FreePressAdmission extends PaymentAdmission<'free'> {
  beforePress?(): Promise<BookingObserver | undefined>;
}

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

/** A code dialog can finish the original form or a session booking. It cannot name a new cart. */
function verificationAdmission(checkout: FreeCheckout, admission: PaymentAdmission<'free'>): PaymentAdmission<'free'> {
  return {
    kind: 'free',
    scripts: 'guarded',
    matches(url, resource, request) {
      if (admission.matches(url, resource, request)) return isBookingConfirmation(url);
      // A script-only guest dialog has no checkout form endpoint. Its confirmation
      // can carry the party size already read from the booking, never another ID.
      if (
        checkout.facts.flowId !== genericCheckoutSignature.id ||
        url.origin !== checkout.origin ||
        resource !== 'script' ||
        request.method !== 'POST' ||
        !isBookingConfirmation(url, 'session')
      )
        return false;
      if (request.body === '') return true;
      const party = checkout.booking?.partySize;
      if (!request.body || party === undefined) return false;
      const fields = new URLSearchParams(request.body);
      const [[name, size] = []] = fields;
      return (
        fields.size === 1 &&
        size === String(party) &&
        name !== undefined &&
        /^(?:party(?:[_-]?size)?|guests?|people|persons?|covers|diners|adults|group[_-]?size)$/iu.test(name)
      );
    },
    classify: admission.classify,
  };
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
  await intent.assertActive?.();
  // The consent pass may have changed the form: the booking must still read as the same free one.
  const latest = await readFreeCheckout(page, element);
  if (
    !latest ||
    latest.site !== checkout.site ||
    latest.submission.destination !== checkout.submission.destination ||
    JSON.stringify(latest.facts) !== facts
  )
    throw new BrowserActivationError('purchase_control');
  const flow = reviewedMerchantFlow(new URL(page.url()));
  const admission = await approvedPress(
    page,
    element,
    'free',
    flow,
    latest.submission.destination === 'reviewed' ? undefined : { origin: latest.origin, submission: latest.submission },
  );
  if (!admission) throw new BrowserActivationError('purchase_control');
  const document =
    checkout.books && (await element.ownerFrame()) === page.mainFrame()
      ? await mainDocumentLoader(page).catch(() => undefined)
      : undefined;
  const opening = { kind: 'opening' } as const;
  const at = new Date().toISOString();
  const start = await scope.pressStarting(latest, at);
  if (!start) throw new BrowserActivationError('purchase_control');
  freePresses.set(scope.jobId, [
    ...earlier,
    { site: checkout.site, facts, at, pressedAt: start.pressedAt, page: new WeakRef(page) },
  ]);
  const previous = currentFreeDialog(page);
  const booking: FreePressAdmission = {
    ...admission,
    async beforePress() {
      // The watch claim may have yielded to a new dialog. Inspect immediately before dispatch.
      if (!document || (await bookingDialogNode(page, 'any').catch(() => 'unreadable')) !== undefined) return undefined;
      return async (active) => {
        const current = (): boolean => active() && freeDialogs.get(page) === opening;
        while (current()) {
          const node = await bookingDialogNode(page, 'opening').catch(() => undefined);
          if (!current()) return;
          if (node === undefined) {
            await new Promise<void>((resolve) => setTimeout(resolve, 50));
            continue;
          }
          const loader = await mainDocumentLoader(page).catch(() => undefined);
          if (loader !== document || !current()) return;
          openFreeDialog(page, {
            kind: 'verification',
            document,
            node,
            until: Date.parse(at) + FREE_DIALOG_MS,
            admission: verificationAdmission(latest, admission),
          });
          return;
        }
      };
    },
  };
  // A failed preflight or a proven miss releases the claim. Once dispatched, a press is never retried.
  let outcome: 'not_dispatched' | 'possibly_dispatched' = 'not_dispatched';
  const press = async (): Promise<void> => {
    freeDialogs.set(page, opening);
    outcome = 'possibly_dispatched';
    try {
      await operation();
    } catch (error) {
      if (neverDispatched(error)) outcome = 'not_dispatched';
      throw error;
    }
  };
  try {
    await guard.duringAction(intent.remaining?.() ?? DEFAULT_ACTION_BUDGET_MS, press, { booking });
  } finally {
    // A press that may have landed is never repeated, and an earlier dialog's admission never outlives it; one that
    // never ran leaves the job as it was.
    if (outcome !== 'not_dispatched') {
      if (freeDialogs.get(page) === opening) freeDialogs.delete(page);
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
  return {
    status: 'pressed',
    site: checkout.site,
    pressed_at: start.pressedAt,
    ...(start.unresolved.length ? { unresolved_attempts: [...start.unresolved] } : {}),
  };
}

/**
 * A native click waits for nothing after dispatch, but the label guard can report a failed or
 * unreadable result after the click. Only a pre-dispatch timeout can release the claim.
 */
function neverDispatched(error: unknown): boolean {
  if (error instanceof NativeClickActionabilityError) return error.dispatch === 'not_dispatched';
  return (
    error instanceof errors.TimeoutError ||
    (error instanceof Error && 'reason' in error && error.reason === 'not_actionable')
  );
}
