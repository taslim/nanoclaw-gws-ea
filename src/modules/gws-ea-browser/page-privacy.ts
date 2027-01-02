import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CDPSession, ElementHandle, Page } from 'playwright-core';

import { sharesTargetSession } from './page-targets.js';
import { isPaymentFrameUrl } from './payment-destinations.js';

/** The page could not be read in an isolated world, so nothing about its secret fields is known. */
export class ControlFactsUnavailableError extends Error {
  readonly cause = 'unreadable_control' as const;
  constructor() {
    super('The control could not be read in an isolated world');
  }
}

/** Token-bounded sensitive field hints shared by takeover reads and post-takeover scrubbing (avoids substring matches like shipping -> pin). */
export const TAKEOVER_SECRET_HINT =
  /(?:pass(?:word|wd|code|phrase)|account.?num(?:ber)?|security.?code|verification.?code|(?:^|[^a-z])(?:pwd|otp|totp|one.?time|2fa|mfa|pin|ssn|routing|secret)(?:[^a-z]|$))/iu;

interface PiercedDomNode {
  backendNodeId: number;
  localName?: string;
  nodeName?: string;
  frameId?: string;
  children?: PiercedDomNode[];
  shadowRoots?: PiercedDomNode[];
  contentDocument?: PiercedDomNode;
}

interface PiercedFrameTree {
  frame: { id: string; parentId?: string; loaderId?: string; url: string };
  childFrames?: PiercedFrameTree[];
}

export interface SecretFieldValues {
  readonly values: readonly string[];
  /** The values found only in a card's expiry fields: redacting one everywhere would eat the page's dates. */
  readonly expiry: readonly string[];
}

export interface SecretScrubResult extends SecretFieldValues {
  readonly clearedCount: number;
  readonly allCleared: boolean;
  readonly retry?: 'document_changed';
}

const SECRET_SCAN_TIMEOUT_MS = 4_000;

const SHARED_FIELD_HELPERS_SOURCE = `
  const NO_TEXT_ENTRY = /^(?:hidden|submit|button|reset|image|checkbox|radio|file|range|color)$/u;
  const CREDENTIAL_AC = /(?:^|\\s)(?:current-password|new-password)(?:\\s|$)/iu;
  const ONE_TIME_CODE_AC = /(?:^|\\s)one-time-code(?:\\s|$)/iu;
  const CARD_ENTRY = /(?:^|[^a-z])(?:cc-[a-z-]+|card.?(?:number|num|no|holder|cvc|cvv|csc|code|security|expir\\w*|exp)|cardnumber|(?:credit|debit).?card|cvc|cvv2?|csc|exp-?date|mm\\s*\\/\\s*yy)(?:[^a-z]|$)/iu;
  const EXPIRY = /exp(?:ir|[-_ ]?(?:date|month|year|mm|yy|m|y))|(?:cc-|card.?)exp|mm\\s*\\/\\s*yy|(?:^|[^a-z])(?:month|year)(?:[^a-z]|$)/iu;
  const GIFT_CARD = /gift|voucher/iu;
  const TAKEOVER_SECRET_HINT = new RegExp(${JSON.stringify(TAKEOVER_SECRET_HINT.source)}, 'iu');
  const isField = (element) =>
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement;
  const textEntry = (element) =>
    (element instanceof HTMLInputElement && !NO_TEXT_ENTRY.test(element.type)) ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement;
  const describe = (element) =>
    [
      element.name,
      element.id,
      element.getAttribute ? element.getAttribute('autocomplete') : '',
      element.getAttribute ? element.getAttribute('aria-label') : '',
      element.placeholder,
    ]
      .filter(Boolean)
      .join(' ');
  const squash = (text) => (text || '').replace(/\\s+/gu, ' ').trim();
  const labelsOf = (element) =>
    element.labels ? squash(Array.from(element.labels, (label) => label.textContent || '').join(' ')) : '';
  const labelledByOf = (element) => {
    const root = typeof element.getRootNode === 'function' ? element.getRootNode() : null;
    if (!root || typeof root.getElementById !== 'function') return '';
    return squash(
      (element.getAttribute ? element.getAttribute('aria-labelledby') || '' : '')
        .split(/\\s+/u)
        .filter(Boolean)
        .map((id) => root.getElementById(id))
        .filter(Boolean)
        .map((node) => squash(node.textContent))
        .join(' '),
    );
  };
  const nativeValueDescriptor = (element) => {
    if (element instanceof HTMLInputElement) return Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (element instanceof HTMLTextAreaElement)
      return Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (element instanceof HTMLSelectElement)
      return Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    return undefined;
  };
  const readNativeFieldValue = (element) => {
    const desc = nativeValueDescriptor(element);
    if (!desc || typeof desc.get !== 'function') return '';
    const value = desc.get.call(element);
    return typeof value === 'string' ? value : '';
  };
  const readNativeFieldValues = (element) => {
    if (element instanceof HTMLSelectElement) {
      const optionsDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'options');
      const selectedDesc =
        typeof HTMLOptionElement !== 'undefined'
          ? Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')
          : undefined;
      const optionValueDesc =
        typeof HTMLOptionElement !== 'undefined'
          ? Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'value')
          : undefined;
      if (
        !optionsDesc ||
        typeof optionsDesc.get !== 'function' ||
        !selectedDesc ||
        typeof selectedDesc.get !== 'function' ||
        !optionValueDesc ||
        typeof optionValueDesc.get !== 'function'
      ) {
        return [];
      }
      const collected = [];
      for (const option of Array.from(optionsDesc.get.call(element))) {
        if (!selectedDesc.get.call(option)) continue;
        const value = optionValueDesc.get.call(option);
        if (typeof value === 'string' && value !== '') collected.push(value);
      }
      return collected;
    }
    const value = readNativeFieldValue(element);
    return value ? [value] : [];
  };
  const clearNativeFieldValue = (element) => {
    if (element instanceof HTMLSelectElement) {
      const optionsDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'options');
      const selectedDesc =
        typeof HTMLOptionElement !== 'undefined'
          ? Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')
          : undefined;
      const selectedIndexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
      if (
        !optionsDesc ||
        typeof optionsDesc.get !== 'function' ||
        !selectedDesc ||
        typeof selectedDesc.get !== 'function' ||
        typeof selectedDesc.set !== 'function' ||
        !selectedIndexDesc ||
        typeof selectedIndexDesc.get !== 'function' ||
        typeof selectedIndexDesc.set !== 'function'
      ) {
        return false;
      }
      const options = Array.from(optionsDesc.get.call(element));
      for (const option of options) {
        selectedDesc.set.call(option, false);
      }
      selectedIndexDesc.set.call(element, -1);
      const remainingSelected = Array.from(optionsDesc.get.call(element)).some((option) =>
        Boolean(selectedDesc.get.call(option)),
      );
      return !remainingSelected && selectedIndexDesc.get.call(element) === -1 && readNativeFieldValue(element) === '';
    }
    const desc = nativeValueDescriptor(element);
    if (!desc || typeof desc.set !== 'function') return false;
    desc.set.call(element, '');
    return readNativeFieldValue(element) === '';
  };
  const isCardEntry = (element, said) => textEntry(element) && CARD_ENTRY.test(said) && !GIFT_CARD.test(said);
  const isCredential = (element) =>
    element instanceof HTMLInputElement &&
    CREDENTIAL_AC.test(element.getAttribute ? element.getAttribute('autocomplete') || '' : '');
  const isMasked = (element) => element instanceof HTMLInputElement && element.type === 'password';
  const isOneTimeCode = (element) =>
    ONE_TIME_CODE_AC.test(element.getAttribute ? element.getAttribute('autocomplete') || '' : '');
  // A code's label can say when it expires, and one box can take a whole card: neither is a date.
  const isExpiryValue = (element, said, value) =>
    !isMasked(element) &&
    !isCredential(element) &&
    !isOneTimeCode(element) &&
    !TAKEOVER_SECRET_HINT.test(said) &&
    EXPIRY.test(said) &&
    value.replace(/\\D/gu, '').length <= 6;
  const isTakeoverSecretField = (element, said, paymentFrame) =>
    isMasked(element) ||
    isCredential(element) ||
    isCardEntry(element, said) ||
    (paymentFrame && textEntry(element)) ||
    (textEntry(element) && (isOneTimeCode(element) || TAKEOVER_SECRET_HINT.test(said)));
`;

const READ_SECRET_FIELD_VALUES_FN = `function (isTakeover, paymentFrame, ...fields) {
  ${SHARED_FIELD_HELPERS_SOURCE}
  const values = [];
  const expiry = [];
  for (const field of fields) {
    if (!isField(field)) continue;
    const fieldValues = readNativeFieldValues(field);
    if (fieldValues.length === 0) continue;
    const said = [describe(field), labelsOf(field), labelledByOf(field)].filter(Boolean).join(' ');
    if (isTakeoverSecretField(field, said, isTakeover && paymentFrame)) {
      for (const value of fieldValues) (isExpiryValue(field, said, value) ? expiry : values).push(value);
    }
  }
  return { values, expiry };
}`;

const SCRUB_SECRET_FIELDS_FN = `function (paymentFrame, ...fields) {
  ${SHARED_FIELD_HELPERS_SOURCE}
  const values = [];
  const expiry = [];
  let clearedCount = 0;
  let allCleared = true;
  for (const field of fields) {
    if (!isField(field)) continue;
    const fieldValues = readNativeFieldValues(field);
    if (fieldValues.length === 0) continue;
    const said = [describe(field), labelsOf(field), labelledByOf(field)].filter(Boolean).join(' ');
    if (!isTakeoverSecretField(field, said, paymentFrame)) continue;
    for (const value of fieldValues) (isExpiryValue(field, said, value) ? expiry : values).push(value);
    if (clearNativeFieldValue(field)) {
      clearedCount += 1;
    } else {
      allCleared = false;
    }
  }
  return { values, expiry, clearedCount, allCleared };
}`;

function boundedSecretScan<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ControlFactsUnavailableError()), SECRET_SCAN_TIMEOUT_MS);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function openPiercedSessions(page: Page): Promise<CDPSession[]> {
  const context = typeof page.context === 'function' ? page.context() : undefined;
  if (!context || typeof context.newCDPSession !== 'function') {
    throw new ControlFactsUnavailableError();
  }
  const sessions: CDPSession[] = [];
  try {
    const pageSession = await boundedSecretScan(context.newCDPSession(page));
    sessions.push(pageSession);
    if (typeof page.mainFrame === 'function') {
      const mainFrame = page.mainFrame();
      for (const frame of page.frames()) {
        if (frame === mainFrame) continue;
        if (typeof frame.isDetached === 'function' && frame.isDetached()) continue;
        try {
          const frameSession = await boundedSecretScan(context.newCDPSession(frame));
          sessions.push(frameSession);
        } catch (error) {
          if (sharesTargetSession(error) || (typeof frame.isDetached === 'function' && frame.isDetached())) {
            continue;
          }
          throw error;
        }
      }
    }
    return sessions;
  } catch {
    await Promise.all(sessions.map((session) => session.detach().catch(() => undefined)));
    throw new ControlFactsUnavailableError();
  }
}

interface FrameInfo {
  readonly url: string;
  readonly parentId?: string;
  readonly loaderId?: string;
}

function collectFrameMap(tree: PiercedFrameTree, out = new Map<string, FrameInfo>()): Map<string, FrameInfo> {
  out.set(tree.frame.id, { url: tree.frame.url, parentId: tree.frame.parentId, loaderId: tree.frame.loaderId });
  for (const child of tree.childFrames ?? []) collectFrameMap(child, out);
  return out;
}

function collectFieldsByFrame(
  root: PiercedDomNode,
  rootFrameId: string,
  includeSelect: boolean,
): Map<string, number[]> {
  const fieldsByFrame = new Map<string, number[]>();
  const visit = (node: PiercedDomNode, frameId: string): void => {
    const tag = (node.localName ?? node.nodeName ?? '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || (includeSelect && tag === 'select')) {
      const list = fieldsByFrame.get(frameId) ?? [];
      list.push(node.backendNodeId);
      fieldsByFrame.set(frameId, list);
    }
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child, frameId);
    if (node.contentDocument && node.frameId) visit(node.contentDocument, node.frameId);
  };
  visit(root, rootFrameId);
  return fieldsByFrame;
}

function mayContainFieldNode(
  node:
    | {
        readonly nodeType?: number;
        readonly localName?: string;
        readonly nodeName?: string;
        readonly childNodeCount?: number;
        readonly children?: readonly unknown[];
        readonly shadowRoots?: readonly unknown[];
      }
    | undefined,
): boolean {
  if (!node) return true;
  if (node.nodeType !== undefined && node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) {
    return false;
  }
  const tag = (node.localName ?? node.nodeName ?? '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'iframe' || tag === 'frame') return true;
  return (node.childNodeCount ?? 0) > 0 || (node.children?.length ?? 0) > 0 || (node.shadowRoots?.length ?? 0) > 0;
}

async function visitPiercedFields(
  page: Page,
  includeSelect: boolean,
  objectGroupPrefix: string,
  onFrame: (input: {
    readonly session: CDPSession;
    readonly executionContextId: number;
    readonly inPaymentFrame: boolean;
    readonly handed: readonly { readonly objectId: string }[];
  }) => Promise<void>,
  options?: { readonly verifyUnchanged?: boolean },
): Promise<{ readonly unchanged: boolean }> {
  const verifyUnchanged = options?.verifyUnchanged === true;
  const objectGroup = `${objectGroupPrefix}-${randomUUID()}`;
  const docIdentityBefore =
    verifyUnchanged && typeof page.on === 'function' ? browserDocumentIdentity(page) : undefined;
  const initialFrames = page.frames();
  const initialFrameSet = verifyUnchanged && typeof page.mainFrame === 'function' ? new Set(initialFrames) : undefined;
  const initialFrameCount = initialFrames.length;
  const sessions = await openPiercedSessions(page);
  let mutated = false;
  const unsubscribers: Array<() => void> = [];
  try {
    if (verifyUnchanged) {
      await Promise.all(
        sessions.map(async (session) => {
          if (typeof session.on !== 'function') return;
          const onDocumentUpdated = (): void => {
            mutated = true;
          };
          const onShadowRootPushed = (): void => {
            mutated = true;
          };
          const onFrameAttached = (): void => {
            mutated = true;
          };
          const onFrameNavigated = (): void => {
            mutated = true;
          };
          const onChildNodeInserted = (event: {
            readonly node?: {
              readonly nodeType?: number;
              readonly localName?: string;
              readonly nodeName?: string;
              readonly childNodeCount?: number;
              readonly children?: readonly unknown[];
              readonly shadowRoots?: readonly unknown[];
            };
          }): void => {
            if (mayContainFieldNode(event.node)) mutated = true;
          };
          session.on('DOM.documentUpdated', onDocumentUpdated);
          session.on('DOM.shadowRootPushed', onShadowRootPushed);
          session.on('DOM.childNodeInserted', onChildNodeInserted);
          session.on('Page.frameAttached', onFrameAttached);
          session.on('Page.frameNavigated', onFrameNavigated);
          unsubscribers.push(() => {
            if (typeof session.off !== 'function') return;
            session.off('DOM.documentUpdated', onDocumentUpdated);
            session.off('DOM.shadowRootPushed', onShadowRootPushed);
            session.off('DOM.childNodeInserted', onChildNodeInserted);
            session.off('Page.frameAttached', onFrameAttached);
            session.off('Page.frameNavigated', onFrameNavigated);
          });
          await Promise.all([
            boundedSecretScan(session.send('DOM.enable')),
            boundedSecretScan(session.send('Page.enable')),
          ]);
        }),
      );
    }

    const snapshots = await Promise.all(
      sessions.map(async (session) => {
        const [{ frameTree }, { root }] = await Promise.all([
          boundedSecretScan(session.send('Page.getFrameTree')),
          boundedSecretScan(session.send('DOM.getDocument', { depth: -1, pierce: true })),
        ]);
        const typedTree = frameTree as unknown as PiercedFrameTree;
        const typedRoot = root as unknown as PiercedDomNode;
        const frames = collectFrameMap(typedTree);
        const fieldsByFrame = collectFieldsByFrame(typedRoot, typedTree.frame.id, includeSelect);
        return {
          session,
          frameTree: typedTree,
          root: typedRoot,
          frames,
          fieldsByFrame,
          fieldSets: new Map([...fieldsByFrame].map(([frameId, ids]) => [frameId, new Set(ids)])),
        };
      }),
    );

    const frameInfos = new Map<string, FrameInfo>();
    for (const snapshot of snapshots) {
      for (const [frameId, info] of snapshot.frames) frameInfos.set(frameId, info);
    }

    const isPaymentFrameChain = (frameId: string): boolean => {
      const seen = new Set<string>();
      let currentId: string | undefined = frameId;
      while (currentId && !seen.has(currentId)) {
        seen.add(currentId);
        const info = frameInfos.get(currentId);
        if (!info) break;
        if (isPaymentFrameUrl(info.url)) return true;
        currentId = info.parentId;
      }
      return false;
    };

    for (const { session, fieldsByFrame } of snapshots) {
      for (const [frameId, backendNodeIds] of fieldsByFrame) {
        if (backendNodeIds.length === 0) continue;
        const world = await boundedSecretScan(
          session.send('Page.createIsolatedWorld', { frameId, worldName: objectGroupPrefix }),
        );
        const handed: Array<{ objectId: string }> = [];
        const batchSize = 64;
        for (let start = 0; start < backendNodeIds.length; start += batchSize) {
          const batch = backendNodeIds.slice(start, start + batchSize);
          const resolved = await boundedSecretScan(
            Promise.all(
              batch.map((backendNodeId) =>
                session.send('DOM.resolveNode', {
                  backendNodeId,
                  executionContextId: world.executionContextId,
                  objectGroup,
                }),
              ),
            ),
          );
          for (const { object } of resolved) {
            if (!object.objectId) throw new ControlFactsUnavailableError();
            handed.push({ objectId: object.objectId });
          }
        }
        await onFrame({
          session,
          executionContextId: world.executionContextId,
          inPaymentFrame: isPaymentFrameChain(frameId),
          handed,
        });
      }
    }

    if (!verifyUnchanged) return { unchanged: true };

    let unchanged = !mutated;
    if (unchanged && docIdentityBefore !== undefined && browserDocumentIdentity(page) !== docIdentityBefore) {
      unchanged = false;
    }
    if (unchanged) {
      const currentFrames = page.frames();
      if (initialFrameSet !== undefined) {
        if (currentFrames.some((frame) => !initialFrameSet.has(frame))) unchanged = false;
      } else if (currentFrames.length > initialFrameCount) {
        unchanged = false;
      }
    }
    if (unchanged) {
      const postSnapshots = await Promise.all(
        sessions.map(async (session) => {
          const [{ frameTree }, { root }] = await Promise.all([
            boundedSecretScan(session.send('Page.getFrameTree')),
            boundedSecretScan(session.send('DOM.getDocument', { depth: -1, pierce: true })),
          ]);
          const typedTree = frameTree as unknown as PiercedFrameTree;
          const typedRoot = root as unknown as PiercedDomNode;
          return {
            frames: collectFrameMap(typedTree),
            fieldsByFrame: collectFieldsByFrame(typedRoot, typedTree.frame.id, includeSelect),
          };
        }),
      );
      if (mutated) unchanged = false;
      for (let i = 0; unchanged && i < snapshots.length; i += 1) {
        const before = snapshots[i]!;
        const after = postSnapshots[i]!;
        for (const [frameId, info] of after.frames) {
          const beforeInfo = before.frames.get(frameId);
          if (!beforeInfo || (beforeInfo.loaderId !== undefined && info.loaderId !== beforeInfo.loaderId)) {
            unchanged = false;
            break;
          }
        }
        if (!unchanged) break;
        for (const [frameId, backendNodeIds] of after.fieldsByFrame) {
          const beforeSet = before.fieldSets.get(frameId);
          if (!beforeSet || backendNodeIds.some((id) => !beforeSet.has(id))) {
            unchanged = false;
            break;
          }
        }
      }
    }
    return { unchanged };
  } catch {
    throw new ControlFactsUnavailableError();
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
    await Promise.all(
      sessions.map(async (session) => {
        await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
        await session.detach().catch(() => undefined);
      }),
    );
  }
}

/** What the isolated-world readers found, one frame at a time. */
class FoundSecrets {
  private readonly values = new Set<string>();
  private readonly expiry = new Set<string>();

  add(read: Readonly<Record<string, unknown>>): void {
    for (const [found, into] of [
      [read.values, this.values],
      [read.expiry, this.expiry],
    ] as const) {
      if (!Array.isArray(found) || found.some((value) => typeof value !== 'string')) {
        throw new ControlFactsUnavailableError();
      }
      for (const value of found as string[]) if (value) into.add(value);
    }
  }

  all(): SecretFieldValues {
    return {
      values: [...new Set([...this.values, ...this.expiry])],
      expiry: [...this.expiry].filter((value) => !this.values.has(value)),
    };
  }
}

export async function readPageSecretValues(
  page: Page,
  options?: { readonly takeover?: boolean },
): Promise<SecretFieldValues> {
  const takeover = options?.takeover === true;
  const context = typeof page.context === 'function' ? page.context() : undefined;
  if (!context || typeof context.newCDPSession !== 'function') return { values: [], expiry: [] };
  const secrets = new FoundSecrets();
  await visitPiercedFields(
    page,
    takeover,
    'gws-ea-secret-scan',
    async ({ session, executionContextId, inPaymentFrame, handed }) => {
      const result = await boundedSecretScan(
        session.send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: READ_SECRET_FIELD_VALUES_FN,
          arguments: [{ value: takeover }, { value: takeover && inPaymentFrame }, ...handed],
          returnByValue: true,
        }),
      );
      const read: unknown = result.result.value;
      if (result.exceptionDetails || typeof read !== 'object' || read === null) {
        throw new ControlFactsUnavailableError();
      }
      secrets.add(read as Record<string, unknown>);
    },
  );
  return secrets.all();
}

/**
 * Post-takeover isolated-world secret scrub: walks the pierced DOM (including closed shadow roots and selects)
 * in every frame, reads non-empty sensitive fields via native getters, clears them via native setters, and
 * verifies read-back emptiness. `allCleared` is true only when every targeted field is empty and no new fields,
 * shadow roots, frames, or navigations occurred after the snapshot before scrubbing completed. Throws
 * ControlFactsUnavailableError when any target or frame cannot be read.
 */
export async function scrubPageSecretFields(page: Page): Promise<SecretScrubResult> {
  if (!page.frames().length) return { values: [], expiry: [], clearedCount: 0, allCleared: true };
  const secrets = new FoundSecrets();
  let clearedCount = 0;
  let allCleared = true;
  const { unchanged } = await visitPiercedFields(
    page,
    true,
    'gws-ea-secret-scrub',
    async ({ session, executionContextId, inPaymentFrame, handed }) => {
      const result = await boundedSecretScan(
        session.send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: SCRUB_SECRET_FIELDS_FN,
          arguments: [{ value: inPaymentFrame }, ...handed],
          returnByValue: true,
        }),
      );
      const raw: unknown = result.exceptionDetails ? undefined : result.result.value;
      const parsed =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
      if (
        !parsed ||
        typeof parsed.clearedCount !== 'number' ||
        !Number.isInteger(parsed.clearedCount) ||
        parsed.clearedCount < 0 ||
        typeof parsed.allCleared !== 'boolean'
      ) {
        throw new ControlFactsUnavailableError();
      }
      secrets.add(parsed);
      clearedCount += parsed.clearedCount;
      if (!parsed.allCleared) allCleared = false;
    },
    { verifyUnchanged: true },
  );
  if (!unchanged && allCleared) return { ...secrets.all(), clearedCount, allCleared: false, retry: 'document_changed' };
  return { ...secrets.all(), clearedCount, allCleared };
}

interface SavedAccountName {
  /** Every spelling registered for the name; each matches in any case. */
  readonly spellings: Set<string>;
  /** What the agent reads in its place, from the latest site read or fill that named it. */
  label: string;
}
interface PagePrivacyState {
  secrets: Set<string>;
  /** What the secret fields hold now that is too common to redact anywhere but in those fields. */
  commonFieldValues: ReadonlySet<string>;
  /** Saved logins' account names by their lowercase form. */
  accounts: Map<string, SavedAccountName>;
  /** The card numbers and tokens a payment put on the page, for the page's lifetime as their redaction is. */
  paymentSecrets: Set<string>;
  activeSecrets: Set<string>;
  unboundSecretDocuments: Set<string>;
  secretDocumentLoaders: Set<string>;
  /** Loaders tainted by a host-filled secret or a scrubbed non-empty secret field; never cleared on handback. */
  permanentSecretDocumentLoaders: Set<string>;
}
const pages = new WeakMap<Page, PagePrivacyState>();
const documentIdentity = Symbol('browser document');
export interface BrowserDocumentIdentity {
  readonly [documentIdentity]: true;
}
const documents = new WeakMap<Page, BrowserDocumentIdentity>();

/**
 * Changes with any frame's navigation, same-document ones included: a page read across one may include a document the
 * secret-field scan never read. Element refs follow narrower rules in observe.ts.
 */
export function browserDocumentIdentity(page: Page): BrowserDocumentIdentity {
  let identity = documents.get(page);
  if (!identity) {
    identity = { [documentIdentity]: true };
    documents.set(page, identity);
    page.on('framenavigated', () => documents.set(page, { [documentIdentity]: true }));
  }
  return identity;
}
function stateFor(page: Page): PagePrivacyState {
  let state = pages.get(page);
  if (!state) {
    state = {
      secrets: new Set(),
      commonFieldValues: new Set(),
      accounts: new Map(),
      paymentSecrets: new Set(),
      activeSecrets: new Set(),
      unboundSecretDocuments: new Set(),
      secretDocumentLoaders: new Set(),
      permanentSecretDocumentLoaders: new Set(),
    };
    pages.set(page, state);
  }
  return state;
}

export const REDACTED = '[redacted]';
const REDACTED_URL = '[redacted URL]';

/** Redaction only: unlike `registerPageSecret`, the value does not mark the page as possibly showing a secret. */
export function registerPageRedaction(page: Page, value: string): void {
  if (!value) return;
  const secrets = stateFor(page).secrets;
  secrets.add(value);
  secrets.add(encodeURIComponent(value));
}

const SHORTEST_PAGE_WIDE_SECRET = 4;

/** One box of a code, a card's security code, or its expiry: redacting these everywhere would eat prices and dates. */
function onlyOwnFieldHides({ expiry }: SecretFieldValues, value: string): boolean {
  return value.length < SHORTEST_PAGE_WIDE_SECRET || expiry.includes(value);
}

/** Whether a field's shown text is a secret that only its own field hides. */
export function isCommonFieldSecret(page: Page, shown: string): boolean {
  return stateFor(page).commonFieldValues.has(shown.trim());
}

export function registerPageAccount(page: Page, name: string, label: string): void {
  if (!name) return;
  const accounts = stateFor(page).accounts;
  for (const spelling of [name, encodeURIComponent(name)]) {
    const key = spelling.toLowerCase();
    const account = accounts.get(key);
    if (account) {
      account.spellings.add(spelling);
      account.label = label;
    } else accounts.set(key, { spellings: new Set([spelling]), label });
  }
}

/** Secret values stay host-only, including after a field was cleared or navigation completed. */
export function registerPageSecret(page: Page, value: string): void {
  if (!value) return;
  const state = stateFor(page);
  registerPageRedaction(page, value);
  state.activeSecrets.add(value);
  state.unboundSecretDocuments.add(value);
}
export function releasePageSecret(page: Page, value: string): void {
  stateFor(page).activeSecrets.delete(value);
}

export function formatPanVariants(pan: string): string[] {
  const trimmed = pan.trim();
  if (!trimmed) return [];
  const digits = trimmed.replace(/\D+/gu, '');
  if (digits.length < 13) return [trimmed];
  const variants = new Set<string>([trimmed, digits]);
  const fourGroups = digits.match(/.{1,4}/gu);
  if (fourGroups && fourGroups.length > 1) {
    variants.add(fourGroups.join(' '));
    variants.add(fourGroups.join('-'));
  }
  if (digits.length === 15) {
    const amex = [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)];
    variants.add(amex.join(' '));
    variants.add(amex.join('-'));
  }
  return [...variants];
}

export function extractPanDigits(values: Iterable<string>): string[] {
  const digits = new Set<string>();
  for (const value of values) {
    const clean = value.replace(/\D+/gu, '');
    if (clean.length >= 13) digits.add(clean);
  }
  return [...digits];
}

interface PaymentSecretInput {
  readonly pan?: string;
  readonly lpt?: string;
}

export function paymentSecretValues(input: PaymentSecretInput): readonly string[] {
  return [
    ...(input.pan ? formatPanVariants(input.pan) : []),
    ...(input.lpt && input.lpt.trim() ? [input.lpt.trim()] : []),
  ];
}

/**
 * Registers high-entropy payment secrets (PAN + formatted variants, and/or Link Pay Token) and taints every current
 * document loader before any byte reaches Chrome. Bare 3-4 digit CVCs are deliberately excluded from global substring
 * redaction to avoid corrupting unrelated numbers; CVC exposure is prevented via document tainting, structured key-pair
 * leak checks, and isolated-world DOM clearing.
 */
export async function registerPagePaymentSecrets(page: Page, input: PaymentSecretInput): Promise<readonly string[]> {
  const values = paymentSecretValues(input);
  const state = stateFor(page);
  const newlyActive: string[] = [];
  const newlyUnbound: string[] = [];
  for (const value of values) {
    registerPageRedaction(page, value);
    state.paymentSecrets.add(value);
    if (!state.activeSecrets.has(value)) {
      state.activeSecrets.add(value);
      newlyActive.push(value);
    }
    if (!state.unboundSecretDocuments.has(value)) {
      state.unboundSecretDocuments.add(value);
      newlyUnbound.push(value);
    }
  }
  try {
    const loaders = await documentLoaders(page);
    for (const loader of loaders) {
      state.secretDocumentLoaders.add(loader);
      state.permanentSecretDocumentLoaders.add(loader);
    }
    if (loaders.size > 0) {
      for (const value of values) state.unboundSecretDocuments.delete(value);
    }
  } catch (error) {
    for (const value of newlyActive) state.activeSecrets.delete(value);
    for (const value of newlyUnbound) state.unboundSecretDocuments.delete(value);
    throw error;
  }
  return values;
}

export function releasePagePaymentSecrets(page: Page, values: readonly string[]): void {
  for (const value of values) releasePageSecret(page, value);
}

/**
 * Whether a field in any frame still holds a value the host filled and has not released: a fill whose clearing
 * failed, until its job closes. A read that cannot complete counts as finding one.
 */
export async function pageFieldHoldsHostSecret(page: Page): Promise<boolean> {
  const active = stateFor(page).activeSecrets;
  if (!active.size) return false;
  const activePanDigits = new Set(extractPanDigits(active));
  const matchesPanDigits = (text: string): boolean => {
    if (!activePanDigits.size) return false;
    const digits = text.replace(/\D+/gu, '');
    if (digits.length < 13) return false;
    for (const pan of activePanDigits) {
      if (digits.includes(pan)) return true;
    }
    return false;
  };
  for (const frame of page.frames()) {
    let elements: ElementHandle[] = [];
    let editableElements: ElementHandle[] = [];
    try {
      elements = await frame.locator('input,textarea').elementHandles();
      for (const element of elements) {
        const value = await element.inputValue();
        if (active.has(value) || matchesPanDigits(value)) return true;
      }
      editableElements = await frame.locator('[contenteditable]:not([contenteditable="false"])').elementHandles();
      for (const element of editableElements) {
        if (typeof element.textContent !== 'function') continue;
        const text = (await element.textContent()) ?? '';
        if (!text) continue;
        if (active.has(text) || matchesPanDigits(text)) return true;
        for (const secret of active) {
          if (secret && text.includes(secret)) return true;
        }
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable field may hold the value; fail closed
    } catch {
      if (!frame.isDetached()) return true;
    } finally {
      await Promise.all([...elements, ...editableElements].map((element) => element.dispose().catch(() => undefined)));
    }
  }
  return false;
}

const documentSessions = new WeakMap<Page, Promise<CDPSession>>();
const documentSessionCloseHooks = new WeakSet<Page>();
interface DocumentTree {
  frame: { loaderId: string };
  childFrames?: DocumentTree[];
}
async function documentTree(page: Page): Promise<DocumentTree> {
  let attached = documentSessions.get(page);
  if (!attached) {
    const created = page
      .context()
      .newCDPSession(page)
      .then(
        (session) => {
          if (typeof session.once === 'function') {
            session.once('close', () => {
              if (documentSessions.get(page) === created) documentSessions.delete(page);
            });
          }
          return session;
        },
        (error: unknown) => {
          if (documentSessions.get(page) === created) documentSessions.delete(page);
          throw error;
        },
      );
    attached = created;
    documentSessions.set(page, created);
    if (!documentSessionCloseHooks.has(page)) {
      documentSessionCloseHooks.add(page);
      page.once('close', () => {
        const active = documentSessions.get(page);
        documentSessions.delete(page);
        void active?.then((session) => session.detach?.()).catch(() => undefined);
      });
    }
  }
  try {
    const session = await attached;
    return (await session.send('Page.getFrameTree')).frameTree;
  } catch (error) {
    if (documentSessions.get(page) === attached) {
      documentSessions.delete(page);
      void attached.then((session) => session.detach?.()).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * The page target's tree omits out-of-process frames. Their documents need no entry: none outlives the main-frame
 * document it was created under, and that document is always in this tree.
 */
async function documentLoaders(page: Page): Promise<Set<string>> {
  const loaders = new Set<string>();
  const visit = (node: DocumentTree): void => {
    if (node.frame.loaderId) loaders.add(node.frame.loaderId);
    node.childFrames?.forEach(visit);
  };
  visit(await documentTree(page));
  return loaders;
}

/** The main frame's current document: a same-document navigation keeps it, and any other navigation replaces it. */
export async function mainDocumentLoader(page: Page): Promise<string | undefined> {
  return (await documentTree(page)).frame.loaderId || undefined;
}

/**
 * Call before inserting a value or consuming a bearer URL. Every current frame is tainted, since same-origin scripts
 * and postMessage can copy a value into another frame's canvas. Loader IDs stay tainted for the page's lifetime,
 * a back/forward-cache restoration included.
 */
export async function bindPageSecretDocuments(page: Page, value: string): Promise<void> {
  const state = stateFor(page);
  const loaders = await documentLoaders(page);
  for (const loader of loaders) {
    state.secretDocumentLoaders.add(loader);
    state.permanentSecretDocumentLoaders.add(loader);
  }
  if (loaders.size) state.unboundSecretDocuments.delete(value);
}

function isProgrammingError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

/**
 * Post-takeover conservative secret scrub: scans all frames (including closed shadow roots
 * and selects) in isolated worlds for secret fields, clears them via native setters with
 * read-back verification, registers redactions, and permanently retains document taint for
 * any loader where a host-filled secret was present or a non-empty secret field was scrubbed
 * (or unreadable).
 */
export interface TakeoverScrubResult {
  readonly scrubbedCount: number;
  readonly unreadableFrame: boolean;
  readonly permanentlyTainted: boolean;
  readonly retry?: 'document_changed';
}

export async function scrubTakeoverSecretInputs(page: Page): Promise<TakeoverScrubResult> {
  const deadline = Date.now() + 700;
  let scrubbedCount = 0;
  let permanentlyTainted = false;
  for (let attempt = 0; ; attempt += 1) {
    const result = await scrubTakeoverSecretInputsOnce(page);
    scrubbedCount += result.scrubbedCount;
    permanentlyTainted ||= result.permanentlyTainted;
    if (!result.retry || attempt === 3 || Date.now() >= deadline || page.isClosed?.()) {
      return { ...result, scrubbedCount, permanentlyTainted };
    }
    await delay(20 * (attempt + 1));
  }
}

async function scrubTakeoverSecretInputsOnce(page: Page): Promise<TakeoverScrubResult> {
  const state = stateFor(page);
  let retry: TakeoverScrubResult['retry'];
  let scrubbedCount = 0;
  let unreadableFrame = false;
  let foundValues: readonly string[] = [];

  try {
    const scrub = await pageSecretHooks.scrubPageSecretFields(page);
    foundValues = scrub.values;
    scrubbedCount = scrub.clearedCount;
    retry = scrub.retry;
    if (!scrub.allCleared) unreadableFrame = true;
    for (const value of foundValues) {
      if (!onlyOwnFieldHides(scrub, value)) registerPageRedaction(page, value);
      state.unboundSecretDocuments.add(value);
    }
  } catch (error) {
    if (error instanceof ControlFactsUnavailableError) {
      unreadableFrame = true;
    } else {
      throw error;
    }
  }

  let currentLoaders = new Set<string>();
  try {
    currentLoaders = await documentLoaders(page);
  } catch (error) {
    if (isProgrammingError(error)) throw error;
    unreadableFrame = true;
    retry = undefined;
  }

  if (foundValues.length > 0 && currentLoaders.size > 0) {
    for (const loader of currentLoaders) {
      state.secretDocumentLoaders.add(loader);
      state.permanentSecretDocumentLoaders.add(loader);
    }
    for (const value of foundValues) state.unboundSecretDocuments.delete(value);
  } else if (scrubbedCount > 0 || unreadableFrame) {
    for (const loader of currentLoaders) {
      state.secretDocumentLoaders.add(loader);
      state.permanentSecretDocumentLoaders.add(loader);
    }
  }

  const permanentlyTainted =
    unreadableFrame ||
    foundValues.length > 0 ||
    scrubbedCount > 0 ||
    state.activeSecrets.size > 0 ||
    state.unboundSecretDocuments.size > 0 ||
    [...currentLoaders].some((loader) => state.permanentSecretDocumentLoaders.has(loader));

  return { scrubbedCount, unreadableFrame, permanentlyTainted, ...(retry ? { retry } : {}) };
}

/**
 * Post-takeover conservative secret scrub across every live tab of an errand so secondary viewer
 * tabs cannot retain unscrubbed secrets across handback.
 */
export async function scrubTakeoverSecretInputsAcrossPages(pages: readonly Page[]): Promise<TakeoverScrubResult> {
  let scrubbedCount = 0;
  let failure: 'document_changed' | 'unreadable' | undefined;
  let permanentlyTainted = false;
  const seen = new Set<Page>();
  for (const page of pages) {
    if (seen.has(page)) continue;
    seen.add(page);
    if (typeof page.isClosed === 'function' && page.isClosed()) continue;
    const result = await scrubTakeoverSecretInputs(page);
    scrubbedCount += result.scrubbedCount;
    if (result.unreadableFrame && failure !== 'unreadable') failure = result.retry ?? 'unreadable';
    if (result.permanentlyTainted) permanentlyTainted = true;
  }
  return {
    scrubbedCount,
    unreadableFrame: failure !== undefined,
    permanentlyTainted,
    ...(failure === 'document_changed' ? { retry: failure } : {}),
  };
}
const SECRET_URL_PARAM_SOURCE =
  '(?:[\\w-]*(?:token|code|key|ticket|auth|secret|credential|signature|reservation)|cf_chl_[\\w-]*|session|sid|jwt|nonce|otp|[\\w-]*captcha[\\w-]*response)';
const SECRET_URL_PARAM_NAME = new RegExp(`^${SECRET_URL_PARAM_SOURCE}$`, 'iu');
const SECRET_URL_PATTERN = new RegExp(`https?:\\/\\/[^\\s"<>]*(?:[?&#]${SECRET_URL_PARAM_SOURCE}=)[^\\s"<>]*`, 'giu');

function compilePanRedactionPatterns(secrets: readonly string[]): readonly RegExp[] {
  const digitsList = extractPanDigits(secrets);
  return digitsList.map(
    (digits) => new RegExp(`(?<!\\d)${digits.split('').join('[\\s.\\-_/\\u2010-\\u2015\\u00a0]*')}(?!\\d)`, 'gu'),
  );
}

interface AccountNames {
  readonly pattern: RegExp;
  readonly labels: ReadonlyMap<string, string>;
}
interface PageRedactions {
  readonly secrets: readonly string[];
  readonly panPatterns: readonly RegExp[];
  readonly accounts: AccountNames | undefined;
}

/**
 * Whole names only, in any case: sites show a name as they stored it, and a short one can sit inside ordinary words.
 * A hyphen between name characters joins one name, as in a handle; a percent escape ends one, as in an encoded address.
 */
const NAME_CHARACTER = '[\\p{L}\\p{N}_]';
const NAME_START = `(?:(?<=%[0-9A-Fa-f]{2})|(?<!${NAME_CHARACTER}|${NAME_CHARACTER}-))`;
const NAME_END = `(?!${NAME_CHARACTER}|-${NAME_CHARACTER})`;
const REGEXP_SYNTAX = /[.*+?^${}()|[\]\\]/gu;

/** Longest first, so a value inside a longer one cannot leave the rest of it readable. */
function alternation(values: Iterable<string>): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(REGEXP_SYNTAX, '\\$&'))
    .join('|');
}

function accountNames(state: PagePrivacyState): AccountNames | undefined {
  if (!state.accounts.size) return undefined;
  const secrets = new Set([...state.secrets].map((value) => value.toLowerCase()));
  const accounts = [...state.accounts];
  const names = alternation(accounts.flatMap(([, { spellings }]) => [...spellings]));
  // Text a redaction wrote, in this pass or an earlier one, matches first and stays as written.
  const written = alternation(new Set([REDACTED, REDACTED_URL, ...accounts.map(([, { label }]) => label)]));
  return {
    pattern: new RegExp(`(${written})|${NAME_START}(?:${names})${NAME_END}`, 'giu'),
    // A label never reveals that the same text is also a secret.
    labels: new Map(accounts.map(([key, { label }]) => [key, secrets.has(key) ? REDACTED : label])),
  };
}

function labelAccounts(text: string, { pattern, labels }: AccountNames): string {
  return text.replace(
    pattern,
    (name: string, written: string | undefined) => written ?? labels.get(name.toLowerCase()) ?? REDACTED,
  );
}

function redactions(page: Page): PageRedactions {
  const state = stateFor(page);
  // Longest first, so a value inside a longer one cannot leave the rest of it readable.
  const secrets = [...state.secrets].sort((a, b) => b.length - a.length);
  return { secrets, panPatterns: compilePanRedactionPatterns(secrets), accounts: accountNames(state) };
}

function redactText(text: string, { secrets, panPatterns, accounts }: PageRedactions): string {
  let result = text;
  for (const value of secrets) result = result.split(value).join(REDACTED);
  for (const pattern of panPatterns) result = result.replace(pattern, REDACTED);
  result = result.replace(SECRET_URL_PATTERN, REDACTED_URL);
  // Last, so an account name inside a secret or a secret-bearing address cannot leave the rest of it readable.
  return accounts ? labelAccounts(result, accounts) : result;
}

/**
 * Whether `text` holds a card number, in any spacing, or a token a payment put on the page. Other redacted values,
 * such as a filled account name, can match ordinary words and do not count.
 */
export function pageTextHoldsPaymentSecret(page: Page, text: string): boolean {
  const secrets = [...stateFor(page).paymentSecrets];
  return (
    secrets.some((value) => text.includes(value)) ||
    compilePanRedactionPatterns(secrets).some((pattern) => pattern.test(text))
  );
}

export function redactPageText(page: Page, text: string): string {
  return redactText(text, redactions(page));
}

/** Redacts many strings against one reading of the page's registered values. */
export function pageTextRedactor(page: Page): (text: string) => string {
  const pageRedactions = redactions(page);
  return (text) => redactText(text, pageRedactions);
}

/**
 * Strips credentials, fragments, and secret-bearing query parameters from an HTTP(S) URL so fallback
 * and challenge metadata keep a usable address without leaking tokens or host-registered secrets.
 */
export function sanitizeBrowserUrl(page: Page, rawUrl: string): string | undefined {
  if (!URL.canParse(rawUrl)) return undefined;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  const redact = pageTextRedactor(page);
  for (const [key, value] of [...parsed.searchParams.entries()]) {
    if (SECRET_URL_PARAM_NAME.test(key) || redact(value) !== value || redact(key) !== key) {
      parsed.searchParams.delete(key);
    }
  }
  const scrubbed = parsed.href;
  if (redact(scrubbed) === scrubbed) return scrubbed;
  const withoutQuery = `${parsed.origin}${parsed.pathname}`;
  if (redact(withoutQuery) === withoutQuery) return withoutQuery;
  return redact(parsed.origin) === parsed.origin ? parsed.origin : undefined;
}

/** Case-insensitive: URL parsing lowercases the hostname a diagnostic records. */
export function pageHostnameIsPrivate(page: Page, hostname: string): boolean {
  const canonical = hostname.toLowerCase();
  const state = stateFor(page);
  if ([...state.secrets].some((secret) => canonical.includes(secret.toLowerCase()))) return true;
  const accounts = accountNames(state);
  return accounts !== undefined && labelAccounts(canonical, accounts) !== canonical;
}

/** Redacts host-read structured values before serialization, keeping object keys and JSON syntax intact. */
export function redactPageData(page: Page, value: unknown): unknown {
  const redact = pageTextRedactor(page);
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return redact(item);
    if (Array.isArray(item)) return item.map((child: unknown) => visit(child));
    if (typeof item === 'object' && item !== null) {
      const fields = item as Record<string, unknown>;
      return Object.fromEntries(Object.entries(fields).map(([key, child]) => [key, visit(child)]));
    }
    return item;
  };
  return visit(value);
}

declare const replayUrl: unique symbol;
export type BrowserReplayUrl = string & { readonly [replayUrl]: true };

/** Read from the native page, never from presentation text; undefined when redaction would change it. */
export function browserPageReplayUrl(page: Page): BrowserReplayUrl | undefined {
  const raw = page.url();
  if (!URL.canParse(raw) || redactPageText(page, raw) !== raw) return undefined;
  return new URL(raw).href as BrowserReplayUrl;
}

export const pageSecretHooks = { readPageSecretValues, scrubPageSecretFields };

/** Registers each secret field's value for redaction and taints the current documents; true when it found one. */
export async function collectSecretFields(page: Page, options?: { readonly takeover?: boolean }): Promise<boolean> {
  if (!page.frames().length) return false;
  const found = await pageSecretHooks.readPageSecretValues(page, options);
  const { values } = found;
  const state = stateFor(page);
  const common = values.filter((value) => onlyOwnFieldHides(found, value)).map((value) => value.trim());
  state.commonFieldValues = new Set(common.filter(Boolean));
  if (values.length === 0) return false;
  for (const value of values) {
    if (!onlyOwnFieldHides(found, value)) registerPageRedaction(page, value);
    state.unboundSecretDocuments.add(value);
  }
  const loaders = await documentLoaders(page);
  for (const loader of loaders) {
    state.secretDocumentLoaders.add(loader);
    state.permanentSecretDocumentLoaders.add(loader);
  }
  if (loaders.size > 0) {
    for (const value of values) state.unboundSecretDocuments.delete(value);
  }
  return true;
}

async function hostSecretOnPage(page: Page): Promise<boolean> {
  const state = stateFor(page);
  if (state.activeSecrets.size || state.unboundSecretDocuments.size) return true;
  if (!state.secretDocumentLoaders.size && !state.permanentSecretDocumentLoaders.size) return false;
  try {
    const loaders = await documentLoaders(page);
    return (
      !loaders.size ||
      [...loaders].some(
        (loader) => state.secretDocumentLoaders.has(loader) || state.permanentSecretDocumentLoaders.has(loader),
      )
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable loader tree fails closed
  } catch {
    return true;
  }
}

export async function pageHasSecret(page: Page): Promise<boolean> {
  return (await collectSecretFields(page)) || (await hostSecretOnPage(page));
}

/**
 * Whether a picture could show a secret: active exposure, observed or filled document taint, or an isolated-world
 * scan of every frame, shadow roots included, finds a field holding one. A scan that cannot complete counts as
 * finding one.
 */
export async function pageMayShowSecret(page: Page): Promise<boolean> {
  if (await hostSecretOnPage(page)) return true;
  try {
    return await collectSecretFields(page);
  } catch (error) {
    if (error instanceof ControlFactsUnavailableError) return true;
    throw error;
  }
}
