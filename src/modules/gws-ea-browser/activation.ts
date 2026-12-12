import { createHash } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright-core';
import { getDomain } from 'tldts';
import type { ActivationIntent } from './commit-classifier.js';
import { BrowserConsentStop, runConsentPass } from './consent.js';
import type { FreeSubmission } from './merchant-contract.js';
import type { ActionClass, ReviewedMerchantFlow } from './control-policy.js';
import type { HeldRequest } from './document-gate.js';
import { genericCheckoutSignature } from './generic-signature.js';
import type { BrowserStopCause } from './operational-codes.js';

/**
 * `secret_field`: a press while a field holds a password or code the host filled, which only the host's own sign-in
 * and credential paths submit.
 */
export type ActivationRefusal = Exclude<ActionClass, 'ordinary'> | 'secret_field' | 'not_actionable';

export class BrowserActivationError extends Error {
  constructor(
    readonly reason: ActivationRefusal,
    readonly cause?: BrowserStopCause,
    readonly diagnosticRecorded?: boolean,
  ) {
    super(reason);
  }
}

/**
 * The consent engine's one check before a submission outside a purchase: every choice in the control's form
 * made, or a stop. An extra the press would still buy makes it a purchase.
 */
export async function consentBeforeSubmission(
  page: Page,
  element: ElementHandle,
  intent: ActivationIntent,
): Promise<void> {
  const consent = await runConsentPass(page, element, { scope: intent.scope, assertActive: intent.assertActive });
  if (consent.status === 'consent_required') throw new BrowserConsentStop(consent.stops);
  if (consent.status === 'add_on') throw new BrowserActivationError('purchase_control');
  if (consent.status === 'unsettled') throw new BrowserActivationError('not_actionable', consent.cause);
}

/**
 * An approved purchase's own press, or a free checkout's: the documents and script requests it may send while it
 * runs, beyond the open rule.
 */
export interface PaymentAdmission<Kind extends 'free' | 'paid' = 'free' | 'paid'> {
  readonly kind: Kind;
  /** A bound merchant submission needs the script gate even under spending authority. */
  readonly scripts: 'guarded' | 'unrestricted';
  /** Matches the verified checkout and any bound processor sites. */
  matches(url: URL, resource: 'document' | 'script', request: HeldRequest): boolean;
  /** A reviewed flow admits only its known routes. A generic checkout uses the open rule's classification. */
  classify(url: URL, route: ActionClass): ActionClass | undefined;
}
// A free press belongs only to its action window. Only a paid press can span the page.
const approvedPresses = new WeakMap<Page, PaymentAdmission<'paid'>>();

/** The page's documents take `admission`'s reading only while `run` presses. */
export async function withApprovedPress<T>(
  page: Page,
  admission: PaymentAdmission<'paid'>,
  run: () => Promise<T>,
): Promise<T> {
  approvedPresses.set(page, admission);
  try {
    return await run();
  } finally {
    approvedPresses.delete(page);
  }
}

export function approvedPressOn(page: Page): PaymentAdmission<'paid'> | undefined {
  return approvedPresses.get(page);
}

/**
 * The press an approval, or a free checkout, admits: a reviewed flow's exact control on its page, or a generic
 * checkout's control in its checkout origin. A free press must also match the verified submission.
 * A reviewed flow that fails verification cannot fall through to the generic verifier.
 */
export async function approvedPress<Kind extends PaymentAdmission['kind']>(
  page: Page,
  element: ElementHandle,
  kind: Kind,
  flow: ReviewedMerchantFlow | undefined,
  checkout:
    | {
        readonly origin: string;
        readonly submission?: FreeSubmission;
        readonly allowedSites?: readonly string[];
      }
    | undefined,
): Promise<PaymentAdmission<Kind> | undefined> {
  if (flow) {
    const verified = await flow.verifyPurchaseControl?.(page, element);
    if (!verified) return undefined;
    const origin = new URL(page.url()).origin;
    return {
      kind,
      scripts: kind === 'free' || verified.kind === 'submission' ? 'guarded' : 'unrestricted',
      matches(url, resource, request) {
        if ((resource === 'document' && url.origin !== origin) || !flow.matches(url)) return false;
        return (
          verified.kind === 'control' ||
          flow.classifyNavigation(url) !== 'purchase_control' ||
          verified.matches(request)
        );
      },
      classify: (url) => flow.classifyNavigation(url),
    };
  }
  const frame = await element.ownerFrame();
  if (
    !checkout ||
    (kind === 'free' && !checkout.submission) ||
    !frame ||
    !URL.canParse(frame.url()) ||
    new URL(frame.url()).origin !== checkout.origin ||
    !(await genericCheckoutSignature.verifyPurchaseControl?.(page, element))
  )
    return undefined;
  const extraSites = new Set((checkout.allowedSites ?? []).map((site) => site.toLowerCase()));
  const matches: PaymentAdmission['matches'] = (url, resource, request) => {
    if (kind === 'free') {
      const { submission } = checkout;
      if (
        !submission ||
        submission.destination === 'ordinary' ||
        url.origin !== checkout.origin ||
        request.body === undefined
      )
        return false;
      if (resource === 'script' && submission.destination !== 'declared') return false;
      if (request.method === 'POST' && request.body) {
        const type = Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1];
        if (type?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return false;
      }
      const digest = createHash('sha256')
        .update(JSON.stringify([request.method, url.href, request.body]))
        .digest('hex');
      return digest === submission.digest;
    }
    if (url.origin === checkout.origin) return true;
    if (!extraSites.size) return false;
    const site = getDomain(url.hostname, { allowPrivateDomains: true })?.toLowerCase();
    return site !== undefined && extraSites.has(site);
  };
  return { kind, scripts: kind === 'free' ? 'guarded' : 'unrestricted', matches, classify: (_url, route) => route };
}

export const DEFAULT_ACTION_BUDGET_MS = 10_000;
