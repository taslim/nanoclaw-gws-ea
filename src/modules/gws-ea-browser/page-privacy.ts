import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Page } from 'playwright-core';

/** The page could not be read in an isolated world, so nothing about its secret fields is known. */
export class ControlFactsUnavailableError extends Error {
  readonly cause = 'unreadable_control' as const;
  constructor() {
    super('The control could not be read in an isolated world');
  }
}

interface PiercedDomNode {
  backendNodeId: number;
  localName?: string;
  frameId?: string;
  children?: PiercedDomNode[];
  shadowRoots?: PiercedDomNode[];
  contentDocument?: PiercedDomNode;
}

const SECRET_SCAN_TIMEOUT_MS = 4_000;
const PAYMENT_FRAME_HOST =
  /(?:stripe\.com|stripe\.network|braintreegateway\.com|adyen\.com|checkout\.com|paystack\.com|flutterwave\.com|paypal\.com|squareup\.com|authorize\.net|cybersource\.com|worldpay\.com|klarna\.com|affirm\.com)/iu;

const READ_SECRET_FIELD_VALUES_FN = `function (isTakeover, paymentFrame, ...fields) {
  const SECRET_AC = /(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/i;
  const SECRET_HINT = /(?:passw|pwd|cvv|cvc|csc|card[-_\\s]?num|security[-_\\s]?code|verification[-_\\s]?code|one[-_\\s]?time|totp|\\botp\\b|\\b2fa\\b|secret)/i;
  const out = [];
  for (const field of fields) {
    if (!field || typeof field.value !== 'string' || !field.value) continue;
    const tag = String(field.tagName || '').toLowerCase();
    const type = String(field.type || '').toLowerCase();
    const ac = String(field.getAttribute ? field.getAttribute('autocomplete') || '' : '');
    const hint = [
      field.name || '',
      field.id || '',
      field.getAttribute ? field.getAttribute('aria-label') || '' : '',
      field.placeholder || '',
    ].join(' ');
    const sensitive =
      type === 'password' ||
      SECRET_AC.test(ac) ||
      SECRET_HINT.test(hint) ||
      (isTakeover && paymentFrame && (tag === 'input' || tag === 'textarea' || tag === 'select'));
    if (sensitive) out.push(field.value);
  }
  return out;
}`;

export async function readPageSecretValues(
  page: Page,
  options?: { readonly takeover?: boolean },
): Promise<readonly string[]> {
  const takeover = options?.takeover === true;
  const values = new Set<string>();
  const objectGroup = `gws-ea-secret-scan-${randomUUID()}`;
  const context = typeof page.context === 'function' ? page.context() : undefined;
  if (!context || typeof context.newCDPSession !== 'function') return [];
  let session: CDPSession | undefined;
  const bounded = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new ControlFactsUnavailableError()), SECRET_SCAN_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  try {
    session = await bounded(context.newCDPSession(page));
    const [{ frameTree }, { root }] = await Promise.all([
      bounded(session.send('Page.getFrameTree')),
      bounded(session.send('DOM.getDocument', { depth: -1, pierce: true })),
    ]);
    const frameUrls = new Map<string, string>();
    const collectFrames = (tree: {
      frame: { id: string; url: string };
      childFrames?: Array<{ frame: { id: string; url: string }; childFrames?: never }>;
    }): void => {
      frameUrls.set(tree.frame.id, tree.frame.url);
      for (const child of tree.childFrames ?? []) collectFrames(child);
    };
    collectFrames(frameTree as unknown as Parameters<typeof collectFrames>[0]);

    const fieldsByFrame = new Map<string, number[]>();
    const visit = (node: PiercedDomNode, frameId: string): void => {
      if (node.localName === 'input' || node.localName === 'textarea' || (takeover && node.localName === 'select')) {
        const list = fieldsByFrame.get(frameId) ?? [];
        list.push(node.backendNodeId);
        fieldsByFrame.set(frameId, list);
      }
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child, frameId);
      if (node.contentDocument && node.frameId) visit(node.contentDocument, node.frameId);
    };
    visit(root as unknown as PiercedDomNode, frameTree.frame.id);

    for (const [frameId, backendNodeIds] of fieldsByFrame) {
      if (backendNodeIds.length === 0) continue;
      const world = await bounded(
        session.send('Page.createIsolatedWorld', { frameId, worldName: 'gws-ea-secret-scan' }),
      );
      const handed: Array<{ objectId: string }> = [];
      for (const backendNodeId of backendNodeIds) {
        const { object } = await bounded(
          session.send('DOM.resolveNode', { backendNodeId, executionContextId: world.executionContextId, objectGroup }),
        );
        if (!object.objectId) throw new ControlFactsUnavailableError();
        handed.push({ objectId: object.objectId });
      }
      const inPaymentFrame = takeover && PAYMENT_FRAME_HOST.test(frameUrls.get(frameId) ?? '');
      const result = await bounded(
        session.send('Runtime.callFunctionOn', {
          executionContextId: world.executionContextId,
          functionDeclaration: READ_SECRET_FIELD_VALUES_FN,
          arguments: [{ value: takeover }, { value: inPaymentFrame }, ...handed],
          returnByValue: true,
        }),
      );
      const read: unknown = result.result.value;
      if (result.exceptionDetails || !Array.isArray(read) || read.some((v) => typeof v !== 'string')) {
        throw new ControlFactsUnavailableError();
      }
      for (const v of read as string[]) if (v) values.add(v);
    }
    return [...values];
  } catch {
    throw new ControlFactsUnavailableError();
  } finally {
    if (session) {
      await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
      await session.detach().catch(() => undefined);
    }
  }
}

interface SavedAccountName {
  /** Every spelling registered for the name; each matches in any case. */
  readonly spellings: Set<string>;
  /** What the agent reads in its place, from the latest site read or fill that named it. */
  label: string;
}
interface PagePrivacyState {
  secrets: Set<string>;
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

const REDACTED = '[redacted]';
const REDACTED_URL = '[redacted URL]';

/** Redaction only: unlike `registerPageSecret`, the value does not mark the page as possibly showing a secret. */
export function registerPageRedaction(page: Page, value: string): void {
  if (!value) return;
  const secrets = stateFor(page).secrets;
  secrets.add(value);
  secrets.add(encodeURIComponent(value));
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

/**
 * Registers high-entropy payment secrets (PAN + formatted variants, and/or Link Pay Token) and taints every current
 * document loader before any byte reaches Chrome. Bare 3-4 digit CVCs are deliberately excluded from global substring
 * redaction to avoid corrupting unrelated numbers; CVC exposure is prevented via document tainting, structured key-pair
 * leak checks, and isolated-world DOM clearing.
 */
export async function registerPagePaymentSecrets(
  page: Page,
  input: { readonly pan?: string; readonly lpt?: string },
): Promise<readonly string[]> {
  const values = [
    ...(input.pan ? formatPanVariants(input.pan) : []),
    ...(input.lpt && input.lpt.trim() ? [input.lpt.trim()] : []),
  ];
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
      return true;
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

/**
 * Post-takeover conservative secret scrub: scans all frames for secret fields, blanks any
 * non-empty password/OTP/card inputs, and permanently retains document taint for any loader
 * where a host-filled secret was present or a non-empty secret field was scrubbed (or unreadable).
 */
export async function scrubTakeoverSecretInputs(page: Page): Promise<{
  readonly scrubbedCount: number;
  readonly unreadableFrame: boolean;
  readonly permanentlyTainted: boolean;
}> {
  const state = stateFor(page);
  let scrubbedCount = 0;
  let unreadableFrame = false;
  try {
    const found = await collectSecretFields(page, { takeover: true });
    if (found) scrubbedCount += 1;
  } catch (error) {
    if (error instanceof ControlFactsUnavailableError) {
      unreadableFrame = true;
    } else {
      throw error;
    }
  }

  for (const frame of page.frames()) {
    try {
      const cleared = await frame.evaluate<number>(`(() => {
        const sensitiveName = /pass(?:word|code|phrase)|otp|one.?time|2fa|mfa|pin|cvv|cvc|csc|card.?num|cc-number|cc-csc|security.?code|ssn|routing|account.?num/iu;
        let count = 0;
        const visit = (root) => {
          for (const el of root.querySelectorAll('input,textarea')) {
            const type = (el.getAttribute('type') || '').toLowerCase();
            const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
            const descriptor = (el.name || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + autocomplete;
            const isSensitive =
              type === 'password' ||
              autocomplete.includes('current-password') ||
              autocomplete.includes('new-password') ||
              autocomplete.includes('one-time-code') ||
              autocomplete.includes('cc-') ||
              sensitiveName.test(descriptor);
            if (isSensitive && typeof el.value === 'string' && el.value.length > 0) {
              el.value = '';
              count += 1;
            }
          }
          for (const node of root.querySelectorAll('*')) {
            if (node.shadowRoot) visit(node.shadowRoot);
          }
        };
        visit(document);
        return count;
      })()`);
      scrubbedCount += cleared;
      // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable cross-origin frame fails closed
    } catch {
      unreadableFrame = true;
    }
  }

  let currentLoaders = new Set<string>();
  try {
    currentLoaders = await documentLoaders(page);
    // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable loader tree fails closed
  } catch {
    unreadableFrame = true;
  }

  if (scrubbedCount > 0 || unreadableFrame) {
    for (const loader of currentLoaders) {
      state.secretDocumentLoaders.add(loader);
      state.permanentSecretDocumentLoaders.add(loader);
    }
  }

  const permanentlyTainted =
    unreadableFrame ||
    scrubbedCount > 0 ||
    state.activeSecrets.size > 0 ||
    [...currentLoaders].some((loader) => state.permanentSecretDocumentLoaders.has(loader));

  return { scrubbedCount, unreadableFrame, permanentlyTainted };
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

export const pageSecretHooks = { readPageSecretValues };

/** Registers each secret field's value for redaction and taints the current documents; true when it found one. */
export async function collectSecretFields(page: Page, options?: { readonly takeover?: boolean }): Promise<boolean> {
  if (!page.frames().length) return false;
  const values = await pageSecretHooks.readPageSecretValues(page, options);
  if (values.length === 0) return false;
  const state = stateFor(page);
  for (const value of values) {
    registerPageRedaction(page, value);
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
