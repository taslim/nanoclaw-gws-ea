import { setTimeout as sleep } from 'node:timers/promises';
import { errors, type ElementHandle, type Frame, type Page } from 'playwright-core';
import { getDomain } from 'tldts';
import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import { httpsOrigin } from './authentication-signatures.js';
import { ControlFactsUnavailableError } from './control-facts.js';
import {
  browserDocumentIdentity,
  browserPageReplayUrl,
  collectSecretFields,
  mainDocumentLoader,
  pageTextRedactor,
  redactPageText,
  redactPageData,
  registerPageAccount,
  type BrowserReplayUrl,
} from './page-privacy.js';
import type { CookieBannerReport } from './cookie-banners.js';
import type { BrowserStopCause } from './operational-codes.js';
import { withinTime } from './page-targets.js';

const PASSIVE_CAPTCHA_FOOTER =
  /\bprotected by (?:re)?captcha\b|\bprotected by hcaptcha\b|\brecaptcha\b[^.\n]{0,80}\b(?:privacy policy|terms of service)\b/giu;
const INTERACTIVE_CHALLENGE_TEXT =
  /(?:verify (?:that )?you(?: are|'re|’re) human|complete (?:the |this )?(?:security check|captcha|verification|challenge)|prove you(?: are|'re|’re) (?:not a robot|human)|i(?:'m|’m| am) not a robot|press (?:and|&) hold|checking your browser|slide (?:to|the) (?:verify|puzzle|complete)|drag the (?:slider|puzzle|tile)|solve (?:this |the )?(?:puzzle|captcha|challenge)|unusual traffic[^.\n]{0,160}(?:captcha|verify|human|robot|checkbox))/iu;

/** A challenge is a blocked public read, including when it changed a recipe checkpoint. */
export function hasBrowserChallenge(snapshot: string): boolean {
  const cleaned = snapshot.replace(PASSIVE_CAPTCHA_FOOTER, '');
  return /(?:captcha|verify (?:that )?you(?: are|'re|’re) human|access denied|unusual traffic|checking your browser)/iu.test(
    cleaned,
  );
}

function isChallengeFrameUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname.toLowerCase();
  if (host === 'challenges.cloudflare.com') return true;
  if (pathname.startsWith('/cdn-cgi/challenge-platform/')) return true;
  if (host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com')) {
    return pathname.includes('captcha') || pathname.includes('hcaptcha');
  }
  if (host === 'www.google.com' || host === 'google.com' || host === 'www.recaptcha.net' || host === 'recaptcha.net') {
    if (/^\/recaptcha\/(?:api2|enterprise)\/bframe\b/u.test(pathname)) return true;
    if (/^\/recaptcha\/(?:api2|enterprise)\/anchor\b/u.test(pathname)) {
      return url.searchParams.get('size')?.toLowerCase() !== 'invisible';
    }
  }
  if (
    host === 'arkoselabs.com' ||
    host.endsWith('.arkoselabs.com') ||
    host === 'funcaptcha.com' ||
    host.endsWith('.funcaptcha.com')
  ) {
    return true;
  }
  if (host === 'captcha-delivery.com' || host.endsWith('.captcha-delivery.com')) return true;
  if (
    host === 'perimeterx.net' ||
    host.endsWith('.perimeterx.net') ||
    host === 'px-cdn.net' ||
    host.endsWith('.px-cdn.net') ||
    host === 'px-cloud.net' ||
    host.endsWith('.px-cloud.net')
  ) {
    return pathname.includes('captcha') || pathname.includes('px-captcha');
  }
  if (host === 'geetest.com' || host.endsWith('.geetest.com')) return pathname.includes('captcha');
  return false;
}

const INTERACTIVE_CHALLENGE_WIDGET_EXPRESSION = `(() => {
  const visible = (element) => {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const widgetSelector =
    '.cf-turnstile, [data-turnstile-sitekey], .h-captcha, .g-recaptcha:not([data-size="invisible"]), #px-captcha, #arkose-enforcement, #FunCaptcha, [data-arkose-public-key], form#challenge-form, #cf-challenge-running, #challenge-stage';
  for (const el of document.querySelectorAll(widgetSelector)) {
    if (visible(el)) return true;
  }
  const iframePattern =
    /(?:hcaptcha|turnstile|recaptcha|arkose|funcaptcha|datadome|px-captcha|perimeterx|security challenge|human verification|captcha)/iu;
  for (const frame of document.querySelectorAll('iframe')) {
    if (!visible(frame)) continue;
    const src = frame.getAttribute('src') ?? '';
    if (/[?&]size=invisible\\b/iu.test(src)) continue;
    const label = [
      frame.getAttribute('title') ?? '',
      frame.getAttribute('name') ?? '',
      frame.getAttribute('id') ?? '',
      src,
    ].join(' ');
    if (iframePattern.test(label)) return true;
  }
  return false;
})()`;

async function isVisibleChallengeFrame(page: Page, frame: Frame): Promise<boolean> {
  if (typeof page.mainFrame === 'function' && frame === page.mainFrame()) return true;
  let current: Frame | null = frame;
  while (current && (typeof page.mainFrame !== 'function' || current !== page.mainFrame())) {
    if (typeof current.frameElement !== 'function') break;
    let handle: ElementHandle | undefined;
    /* eslint-disable no-catch-all/no-catch-all -- detached or transient frame handles must not abort observation */
    try {
      handle = await current.frameElement();
      if (!handle) return false;
      if (typeof handle.isVisible === 'function' && !(await handle.isVisible())) return false;
      if (typeof handle.boundingBox === 'function') {
        const box = await handle.boundingBox();
        if (!box || box.width <= 0 || box.height <= 0) return false;
      }
      if (typeof handle.evaluate === 'function') {
        const opaque = await handle.evaluate((element) => {
          const doc = (
            element as {
              ownerDocument?: {
                defaultView?: {
                  getComputedStyle?: (el: unknown) => { display: string; visibility: string; opacity: string };
                };
              };
            }
          ).ownerDocument;
          const style = doc?.defaultView?.getComputedStyle?.(element);
          if (!style) return true;
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        });
        if (!opaque) return false;
      }
    } catch {
      return false;
    } finally {
      if (handle && typeof handle.dispose === 'function') {
        await handle.dispose().catch(() => undefined);
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
    current = typeof current.parentFrame === 'function' ? current.parentFrame() : null;
  }
  return true;
}

/**
 * True only when the page presents a recognized interactive challenge widget/iframe (hCaptcha,
 * Cloudflare Turnstile, reCAPTCHA, Arkose, DataDome, PerimeterX) or an interactive verification
 * interstitial. Excludes static HTTP 403 "Access Denied" pages and passive "Protected by reCAPTCHA" footers.
 */
export async function isInteractiveChallenge(page: Page, pageText: string): Promise<boolean> {
  if (page.isClosed()) return false;
  if (typeof page.frames === 'function') {
    for (const frame of page.frames()) {
      if (isChallengeFrameUrl(frame.url()) && (await isVisibleChallengeFrame(page, frame))) return true;
    }
  }
  if (typeof page.evaluate === 'function') {
    /* eslint-disable no-catch-all/no-catch-all -- detached or transient DOM context must not abort observation */
    try {
      const hasVisibleWidget = await page.evaluate<boolean>(INTERACTIVE_CHALLENGE_WIDGET_EXPRESSION);
      if (hasVisibleWidget) return true;
    } catch {
      // ignore detached or transient evaluation errors
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  const cleaned = pageText.replace(PASSIVE_CAPTCHA_FOOTER, '');
  return INTERACTIVE_CHALLENGE_TEXT.test(cleaned);
}

interface BrowserObservationBase {
  generation: number;
  url: string;
  site?: { origin: string; untrusted: true; [key: string]: unknown };
  /** What the host did about a cookie banner just before this observation; absent when none showed. */
  cookie_banner?: CookieBannerReport;
}
export interface BrowserSnapshotObservation extends BrowserObservationBase {
  snapshot: string;
  delta?: never;
}
/** Lines added and removed since the agent's last whole-page snapshot; refs on unchanged lines stay current. */
interface BrowserDeltaObservation extends BrowserObservationBase {
  delta: { removed: string[]; added: string[] };
  snapshot?: never;
}
export type BrowserObservation = BrowserSnapshotObservation | BrowserDeltaObservation;
export interface BrowserRef {
  ref: string;
  generation: number;
}

export const BROWSER_REF_PATTERN = /^(?:f\d+)?e\d+$/u;

export function readBrowserRef(raw: unknown, message: string): BrowserRef {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => !['ref', 'generation'].includes(key)) ||
    typeof raw.ref !== 'string' ||
    !BROWSER_REF_PATTERN.test(raw.ref) ||
    !Number.isInteger(raw.generation) ||
    Number(raw.generation) < 1
  )
    throw invalidArgs(message);
  return { ref: raw.ref, generation: Number(raw.generation) };
}
export interface PinnedBrowserRef extends BrowserRef {
  element: ElementHandle;
  frame: Frame;
}
/** What keeps an observation's refs current: its main-frame document, and no navigation of the frame a ref is in. */
interface RefScope {
  readonly mainNavigations: number;
  /** Absent when it could not be read; then any main-frame navigation counts as a new document. */
  readonly mainDocument: string | undefined;
  readonly frames: ReadonlyMap<Frame, number>;
}
export type BrowserRefContinuity = 'strict' | 'document';
interface PageObservationState {
  generation: number;
  minValidGeneration: number;
  readonly frameMinValidGeneration: WeakMap<Frame, { navCount: number; minGen: number }>;
  /** The agent's last whole-page snapshot and its address, which a delta is measured from. */
  url: string;
  presented: string;
  /** The latest page read uncut, for host checks. */
  text: string;
  siteOriginsKey?: string;
  structure?: BrowserStructure;
  scope?: RefScope;
}
export interface BrowserStructure {
  readonly generation: number;
  readonly url: string;
  readonly tree: unknown;
  readonly replayUrl?: BrowserReplayUrl;
}

/** The most an agent's snapshot holds, in characters: well inside the agent's tool output limit on busy pages. */
export const BROWSER_SNAPSHOT_BUDGET = 12_000;
/** Kept within the budget for listing what was cut. */
const CUT_LIST_ROOM = 2_000;
const CUT_NAME_LENGTH = 60;
const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const NO_NODES: ReadonlySet<AriaNode> = new Set();
const OWN_REF = /\[ref=(?:f\d+)?e\d+\]/u;

type AriaNode = Record<string, unknown> & { role: string };
function isAriaNode(value: unknown): value is AriaNode {
  return isRecord(value) && typeof value.role === 'string';
}
function ariaNodes(value: unknown): AriaNode[] {
  if (Array.isArray(value)) return value.flatMap(ariaNodes);
  return isAriaNode(value) ? [value] : [];
}

function nodeLabel(node: AriaNode): string {
  let label = node.role;
  if (typeof node.name === 'string' && node.name) label += ` ${JSON.stringify(node.name)}`;
  for (const name of ['checked', 'disabled', 'expanded', 'active', 'invalid', 'level', 'pressed', 'selected']) {
    const value = node[name];
    if (value === true) label += ` [${name}]`;
    else if (typeof value === 'string' || typeof value === 'number') label += ` [${name}=${JSON.stringify(value)}]`;
  }
  if (typeof node.ref === 'string') label += ` [ref=${node.ref}]`;
  if (node.cursor === 'pointer') label += ' [cursor=pointer]';
  return label;
}
function nodeProperties(node: AriaNode, indent: string): string[] {
  return ['url', 'placeholder'].flatMap((key) =>
    typeof node[key] === 'string' ? [`${indent}  - /${key}: ${JSON.stringify(node[key])}`] : [],
  );
}

/** Playwright's own vocabulary, never page text: refs stay findable and roles readable whatever a saved value is. */
const ARIA_STRUCTURE_KEYS = new Set([
  'role',
  'ref',
  'cursor',
  'checked',
  'disabled',
  'expanded',
  'active',
  'invalid',
  'level',
  'pressed',
  'selected',
  'box',
]);
/** Redacted before serialization, so a value matches as the page holds it, before JSON quoting escapes it. */
function redactAriaTree(page: Page, tree: unknown): unknown {
  const redact = pageTextRedactor(page);
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return redact(item);
    if (Array.isArray(item)) return item.map(visit);
    if (!isRecord(item)) return item;
    return Object.fromEntries(
      Object.entries(item).map(([key, child]) => [key, ARIA_STRUCTURE_KEYS.has(key) ? child : visit(child)]),
    );
  };
  return visit(tree);
}

/** Page text stays JSON-quoted, so it can never read as a line of its own. */
function presentNode(node: AriaNode, depth: number, shownElsewhere: ReadonlySet<AriaNode>): string[] {
  const indent = '  '.repeat(depth);
  if (node.role === 'text') return [`${indent}- text: ${JSON.stringify(String(node.text ?? ''))}`];
  const label = nodeLabel(node);
  const properties = nodeProperties(node, indent);
  const children = ariaNodes(node.children)
    .filter((child) => !shownElsewhere.has(child))
    .flatMap((child) => presentNode(child, depth + 1, shownElsewhere));
  if (!properties.length && !children.length && typeof node.text === 'string')
    return [`${indent}- ${label}: ${JSON.stringify(node.text)}`];
  return [
    `${indent}- ${label}${properties.length || children.length ? ':' : ''}`,
    ...properties,
    ...(typeof node.text === 'string' ? [`${indent}  - text: ${JSON.stringify(node.text)}`] : children),
  ];
}
function presentNodes(nodes: readonly AriaNode[]): string {
  return nodes.flatMap((node) => presentNode(node, 0, NO_NODES)).join('\n');
}
function textSize(lines: readonly string[]): number {
  return lines.reduce((total, line) => total + line.length + 1, 0);
}

function cutLabel(node: AriaNode): string {
  const name =
    typeof node.name === 'string' && node.name
      ? ` ${JSON.stringify(node.name.length > CUT_NAME_LENGTH ? `${node.name.slice(0, CUT_NAME_LENGTH)}…` : node.name)}`
      : '';
  return `${node.role}${name} [ref=${String(node.ref)}]`;
}

/** Shallow parts first: whatever goes unlisted sits inside a part whose ref the snapshot shows. */
function cutList(cut: ReadonlyArray<{ node: AriaNode; depth: number }>): string[] {
  if (!cut.length) return [];
  const listed = cut.filter(({ node }) => typeof node.ref === 'string').sort((a, b) => a.depth - b.depth);
  const lines = ['# Cut to fit. To read a part, observe with within set to its ref:'];
  let used = textSize(lines);
  let shown = 0;
  for (const { node } of listed) {
    const line = `#   ${cutLabel(node)}`;
    if (used + line.length + 1 > CUT_LIST_ROOM - 80) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < listed.length) lines.push(`#   …and ${listed.length - shown} more inside the parts shown above`);
  return lines;
}

/**
 * Bounds what the agent reads: an open dialog first, then the focused form, then the rest in page order. A part too
 * large for the space left is opened into its children; once the space is spent, the remaining parts are listed by
 * ref so a scoped read can reach every control.
 */
function compactSnapshot(roots: readonly AriaNode[], text: string): string {
  if (text.length <= BROWSER_SNAPSHOT_BUDGET) return text;
  const parents = new Map<AriaNode, AriaNode>();
  const order: AriaNode[] = [];
  const index = (node: AriaNode): void => {
    order.push(node);
    for (const child of ariaNodes(node.children)) {
      parents.set(child, node);
      index(child);
    }
  };
  roots.forEach(index);
  const ancestors = (node: AriaNode): AriaNode[] => {
    const found: AriaNode[] = [];
    for (let parent = parents.get(node); parent; parent = parents.get(parent)) found.push(parent);
    return found;
  };
  const isDialog = (node: AriaNode): boolean => DIALOG_ROLES.has(node.role);
  const dialog = order.filter((node) => isDialog(node) && !ancestors(node).some(isDialog)).at(-1);
  // A focused body reads as an active generic; only a focused control has a form worth leading with.
  const focus = order.filter((node) => node.active === true && node.role !== 'generic').at(-1);
  let form: AriaNode | undefined;
  if (focus && !(dialog && ancestors(focus).includes(dialog))) {
    for (const node of [focus, ...ancestors(focus)]) {
      if (textSize(presentNode(node, 0, NO_NODES)) > BROWSER_SNAPSHOT_BUDGET / 3) break;
      form = node;
      if (node.role === 'form') break;
    }
  }
  const leading = [dialog, form].filter((node): node is AriaNode => node !== undefined);
  const shownElsewhere = new Set(leading);
  const room = BROWSER_SNAPSHOT_BUDGET - CUT_LIST_ROOM;
  const lines: string[] = [];
  const cut: Array<{ node: AriaNode; depth: number }> = [];
  let used = 0;
  let spent = false;
  const visit = (node: AriaNode, depth: number): void => {
    if (spent) {
      cut.push({ node, depth });
      return;
    }
    const rendered = presentNode(node, depth, shownElsewhere);
    if (used + textSize(rendered) <= room) {
      lines.push(...rendered);
      used += textSize(rendered);
      return;
    }
    const indent = '  '.repeat(depth);
    const header = [`${indent}- ${nodeLabel(node)}:`, ...nodeProperties(node, indent)];
    const children =
      typeof node.text === 'string' ? [] : ariaNodes(node.children).filter((child) => !shownElsewhere.has(child));
    if (children.length && used + textSize(header) <= room) {
      lines.push(...header);
      used += textSize(header);
      for (const child of children) visit(child, depth + 1);
      return;
    }
    spent = true;
    cut.push({ node, depth });
  };
  for (const node of leading) visit(node, 0);
  for (const node of roots) if (!shownElsewhere.has(node)) visit(node, 0);
  return [...lines, ...cutList(cut)].join('\n');
}

function findRef(nodes: readonly AriaNode[], ref: string): AriaNode | undefined {
  for (const node of nodes) {
    if (node.ref === ref) return node;
    const found = findRef(ariaNodes(node.children), ref);
    if (found) return found;
  }
  return undefined;
}

/** Immutable safe facts from the most recent core observation; never refreshes refs or reads a page. */
export function browserStructureFacts(page: Page): BrowserStructure | undefined {
  const { structure, scope } = stateFor(page);
  return structure?.replayUrl &&
    scope &&
    structure.replayUrl === browserPageReplayUrl(page) &&
    navigationsFor(page).main === scope.mainNavigations
    ? structuredClone(structure)
    : undefined;
}
const pages = new WeakMap<Page, PageObservationState>();

function stateFor(page: Page): PageObservationState {
  let state = pages.get(page);
  if (!state) {
    state = {
      generation: 0,
      minValidGeneration: 0,
      frameMinValidGeneration: new WeakMap(),
      url: '',
      presented: '',
      text: '',
    };
    pages.set(page, state);
  }
  return state;
}

interface FrameNavigations {
  main: number;
  readonly frames: WeakMap<Frame, number>;
}
const navigations = new WeakMap<Page, FrameNavigations>();
/** Counted from a page's first snapshot; a ref compares only counts taken after it. */
function navigationsFor(page: Page): FrameNavigations {
  let counts = navigations.get(page);
  if (!counts) {
    const created: FrameNavigations = { main: 0, frames: new WeakMap() };
    page.on('framenavigated', (frame) => {
      created.frames.set(frame, (created.frames.get(frame) ?? 0) + 1);
      if (frame === page.mainFrame()) created.main++;
    });
    navigations.set(page, created);
    counts = created;
  }
  return counts;
}

/** A same-document navigation, such as a route change, keeps the main frame's document and every ref with it. */
async function mainDocumentCurrent(page: Page, scope: RefScope): Promise<boolean> {
  if (navigationsFor(page).main === scope.mainNavigations) return true;
  if (!scope.mainDocument) return false;
  return (await mainDocumentLoader(page).catch(() => undefined)) === scope.mainDocument;
}

/**
 * The iframe refs enclosing the frame whose refs carry `prefix`, outermost first; empty for the main frame, which
 * carries a prefix of its own once its page has had other frames.
 */
function framePath(nodes: readonly AriaNode[], prefix: string, path: readonly string[] = []): string[] | undefined {
  for (const node of nodes) {
    const ref = typeof node.ref === 'string' ? node.ref : undefined;
    if (ref?.startsWith(`${prefix}e`)) return [...path];
    const nextPath = node.role === 'iframe' && ref ? [...path, ref] : path;
    const found = framePath(ariaNodes(node.children), prefix, nextPath);
    if (found) return found;
  }
  return undefined;
}

/** A frame's own navigation, or any enclosing frame's, ends its refs; another frame's, such as an ad's, does not. */
async function frameCurrent(
  page: Page,
  state: PageObservationState,
  tree: unknown,
  scope: RefScope,
  prefix: string,
  minRefGeneration?: number,
): Promise<boolean> {
  const path = framePath(ariaNodes(tree), prefix);
  if (!path) return false;
  const counts = navigationsFor(page);
  for (const ref of path) {
    const element = await page
      .getByRef(ref)
      .elementHandle({ timeout: 1_000 })
      .catch(() => null);
    if (!element) return false;
    try {
      const frame = await element.contentFrame();
      if (!frame || scope.frames.get(frame) !== (counts.frames.get(frame) ?? 0)) return false;
      if (minRefGeneration !== undefined) {
        const floor = state.frameMinValidGeneration.get(frame);
        if (!floor || minRefGeneration < floor.minGen) return false;
      }
    } finally {
      await element.dispose();
    }
  }
  return true;
}

async function mainScopeStalenessCause(
  page: Page,
  state: PageObservationState,
): Promise<'document_changed' | 'generation_mismatch' | undefined> {
  if (!state.structure || !state.scope) return state.generation > 0 ? 'document_changed' : 'generation_mismatch';
  if (!(await mainDocumentCurrent(page, state.scope))) return 'document_changed';
  return undefined;
}

async function refStalenessCause(
  page: Page,
  refs: readonly BrowserRef[],
  continuity: BrowserRefContinuity = 'strict',
): Promise<BrowserStopCause | undefined> {
  const state = stateFor(page);
  const scopeCause = await mainScopeStalenessCause(page, state);
  if (scopeCause) return scopeCause;
  const { structure, scope, generation, minValidGeneration } = state;
  if (!structure || !scope) return 'document_changed';
  for (const ref of refs) {
    if (!BROWSER_REF_PATTERN.test(ref.ref)) return 'ref_not_found';
    if (continuity === 'strict') {
      if (ref.generation !== generation) return 'generation_mismatch';
    } else {
      if (ref.generation > generation) return 'generation_mismatch';
      if (ref.generation < minValidGeneration) {
        return minValidGeneration > 1 ? 'document_changed' : 'generation_mismatch';
      }
    }
  }
  const prefixMinGen = new Map<string, number>();
  for (const ref of refs) {
    const prefix = /^(f\d+)e\d+$/u.exec(ref.ref)?.[1];
    if (!prefix) continue;
    const prev = prefixMinGen.get(prefix);
    prefixMinGen.set(prefix, prev === undefined ? ref.generation : Math.min(prev, ref.generation));
  }
  for (const [prefix, minGen] of prefixMinGen) {
    if (
      !(await frameCurrent(page, state, structure.tree, scope, prefix, continuity === 'document' ? minGen : undefined))
    )
      return 'frame_changed';
  }
  if (continuity === 'document') {
    const roots = ariaNodes(structure.tree);
    for (const ref of refs) {
      if (!findRef(roots, ref.ref)) return 'ref_not_found';
    }
  }
  if (state.generation !== generation || state.scope !== scope) return 'observation_raced';
  return undefined;
}

/** The latest page read uncut, for host checks such as challenge detection; agents receive the compact snapshot. */
export function observedPageText(page: Page): string {
  return stateFor(page).text;
}

export interface VaultSiteInfo {
  readonly info: Record<string, unknown>;
  readonly accounts: readonly { readonly name: string; readonly label: string }[];
}
interface BrowserSiteInfo {
  recipes?(origin: string): Promise<Record<string, unknown>>;
  vault?(origins: readonly string[], assertActive: () => Promise<void>): Promise<VaultSiteInfo>;
}
let siteInfo: BrowserSiteInfo = {};
/** Set by the composition; neither reader receives a Page or a native handle. */
export function configureBrowserSiteInfo(readers: BrowserSiteInfo): void {
  siteInfo = readers;
}

export interface ObservePageOptions {
  /** What the host did about a cookie banner just before this observation, for it to report. */
  readonly cookieBanner?: CookieBannerReport | undefined;
  readonly remaining?: () => number;
  readonly signal?: AbortSignal;
  /** A ref from the latest observation: present only that part of the page. */
  readonly within?: BrowserRef;
  /** Ref continuity policy for `within`; defaults to strict single-generation equality. */
  readonly continuity?: BrowserRefContinuity;
}

/** Allows optional site metadata up to ten seconds, reserving a second for the required answer. */
async function optionalSiteInfo<T>(
  work: (assertActive: () => Promise<void>) => Promise<T>,
  unavailable: T,
  assertActive: (() => Promise<void>) | undefined,
  options: ObservePageOptions,
): Promise<T> {
  const allowance = Math.min(10_000, Math.max(0, (options.remaining?.() ?? 11_000) - 1_000));
  if (!allowance || options.signal?.aborted) return unavailable;
  let active = true;
  let stop: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error('Site metadata interrupted'));
    options.signal?.addEventListener('abort', stop, { once: true });
  });
  const check = async (): Promise<void> => {
    if (!active || options.signal?.aborted) throw new Error('Site metadata allowance ended');
    await assertActive?.();
    if (!active || options.signal?.aborted) throw new Error('Site metadata allowance ended');
  };
  try {
    return await withinTime(Promise.race([Promise.resolve().then(() => work(check)), interrupted]), allowance);
  } catch {
    return unavailable;
  } finally {
    active = false;
    if (stop) options.signal?.removeEventListener('abort', stop);
  }
}

interface PageRead {
  readonly observation: BrowserObservationBase;
  readonly snapshot: string;
  /** Against the agent's last whole-page snapshot of the same address, when the caller asked for changes. */
  readonly delta?: { removed: string[]; added: string[] };
}

async function assertWithinCurrent(
  page: Page,
  state: PageObservationState,
  tree: unknown,
  within: BrowserRef,
): Promise<void> {
  if (within.generation < state.minValidGeneration) throw new BrowserRefError('stale_ref', 'document_changed');
  const withinPrefix = /^(f\d+)e\d+$/u.exec(within.ref)?.[1];
  if (
    withinPrefix &&
    (!state.scope || !(await frameCurrent(page, state, tree, state.scope, withinPrefix, within.generation)))
  )
    throw new BrowserRefError('stale_ref', 'frame_changed');
  if (!findRef(ariaNodes(tree), within.ref)) throw new BrowserRefError('stale_ref', 'ref_not_found');
}

async function readPage(
  page: Page,
  assertActive: (() => Promise<void>) | undefined,
  options: ObservePageOptions,
  changes: boolean,
): Promise<PageRead> {
  const state = stateFor(page);
  if (options.within) {
    const staleCause = await refStalenessCause(page, [options.within], options.continuity ?? 'strict');
    if (staleCause) throw new BrowserRefError('stale_ref', staleCause);
  }
  const structure = await snapshotBrowserStructure(page, {
    remaining: options.remaining,
    signal: options.signal,
  });
  // Before site metadata, which an observation reports once per set of origins.
  if (options.within) await assertWithinCurrent(page, state, structure.tree, options.within);
  let { url, tree } = structure;
  let site: BrowserObservationBase['site'];
  try {
    const current = new URL(page.url());
    const domain = getDomain(current.hostname, { allowPrivateDomains: true });
    // A login iframe attached after the page's first observation brings its own origin's vault items.
    const origins = new Set([current.origin]);
    for (const frame of page.frames()) {
      const origin = httpsOrigin(frame.url());
      if (origin) origins.add(origin.origin);
    }
    const originsKey = JSON.stringify([current.origin, [...origins].sort()]);
    if (
      current.protocol === 'https:' &&
      domain &&
      state.siteOriginsKey !== originsKey &&
      (siteInfo.recipes || siteInfo.vault)
    ) {
      site = { origin: current.origin, untrusted: true };
      const { recipes: readRecipes, vault: readVault } = siteInfo;
      const [recipes, vault] = await Promise.all([
        readRecipes
          ? optionalSiteInfo(
              () => readRecipes(current.origin),
              { recipes_status: 'unavailable' },
              assertActive,
              options,
            )
          : Promise.resolve<Record<string, unknown>>({}),
        readVault
          ? optionalSiteInfo<VaultSiteInfo>(
              (check) => readVault([...origins], check),
              { info: { vault_status: 'vault_unavailable' }, accounts: [] },
              assertActive,
              options,
            )
          : Promise.resolve<VaultSiteInfo>({ info: {}, accounts: [] }),
      ]);
      for (const { name, label } of vault.accounts) registerPageAccount(page, name, label);
      if (vault.accounts.length) {
        // The snapshot came before this site's saved usernames were known; later ones label them as they read.
        url = redactPageText(page, url);
        tree = redactAriaTree(page, tree);
        // Host readers of the stored snapshot, such as step recording, see what the agent sees.
        const stored = state.structure;
        if (stored?.generation === structure.generation) {
          const replayUrl =
            stored.replayUrl && redactPageText(page, stored.replayUrl) === stored.replayUrl
              ? stored.replayUrl
              : undefined;
          state.structure = { generation: stored.generation, url, tree, ...(replayUrl ? { replayUrl } : {}) };
        }
      }
      Object.assign(site, recipes, vault.info);
      site = redactPageData(page, site) as BrowserObservationBase['site'];
      if (!recipes.recipes_status && !vault.info.vault_status) state.siteOriginsKey = originsKey;
    }
  } catch (_error) {
    /* Optional site metadata cannot prevent a redacted observation. */
  }
  const roots = ariaNodes(tree);
  state.text = presentNodes(roots);
  let snapshot: string;
  let delta: PageRead['delta'];
  if (options.within) {
    const part = findRef(roots, options.within.ref);
    if (!part) throw new BrowserRefError('stale_ref', 'ref_not_found');
    snapshot = compactSnapshot([part], presentNodes([part]));
  } else {
    snapshot = compactSnapshot(roots, state.text);
    if (changes && state.url === url && state.presented) {
      // Counted, not deduplicated: one of two identical lines going away is a change too.
      const counts = new Map<string, number>();
      for (const line of state.presented.split('\n')) counts.set(line, (counts.get(line) ?? 0) - 1);
      for (const line of snapshot.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
      const changed = [...counts].filter(([, count]) => count !== 0);
      const removed = changed.filter(([, count]) => count < 0).map(([line]) => line);
      const added = changed.filter(([, count]) => count > 0).map(([line]) => line);
      // A changed line without its own ref cannot be placed, as text repeats across a page: show the snapshot.
      if (changed.every(([line]) => OWN_REF.test(line))) delta = { removed, added };
    }
    state.url = url;
    state.presented = snapshot;
  }
  return {
    observation: {
      generation: structure.generation,
      url,
      ...(site ? { site } : {}),
      ...(options.cookieBanner ? { cookie_banner: options.cookieBanner } : {}),
    },
    snapshot,
    ...(delta ? { delta } : {}),
  };
}

/** An explicit look: always the compact snapshot, of the whole page or of the part `within` names. */
export async function observePage(
  page: Page,
  assertActive?: () => Promise<void>,
  options: ObservePageOptions = {},
): Promise<BrowserSnapshotObservation> {
  const { observation, snapshot } = await readPage(page, assertActive, options, false);
  const { generation, url, ...rest } = observation;
  return { generation, url, snapshot, ...rest };
}

/** The look after other actions: only what changed, when that is much shorter than the snapshot. */
export async function observePageChanges(
  page: Page,
  assertActive?: () => Promise<void>,
  options: Omit<ObservePageOptions, 'within'> = {},
): Promise<BrowserObservation> {
  const { observation, snapshot, delta } = await readPage(page, assertActive, options, true);
  const { generation, url, ...rest } = observation;
  return delta && JSON.stringify(delta).length * 2 < snapshot.length
    ? { generation, url, delta, ...rest }
    : { generation, url, snapshot, ...rest };
}

/** Map only structured native candidates to a real current public ref; display text never supplies identities. */
export async function browserRefForElement(
  page: Page,
  element: ElementHandle,
  target?: { role?: string; name?: string },
): Promise<BrowserRef> {
  const state = stateFor(page);
  const scopeCause = await mainScopeStalenessCause(page, state);
  if (scopeCause) throw new BrowserRefError('stale_ref', scopeCause);
  const { structure, scope, generation } = state;
  if (!structure || !scope) throw new BrowserRefError('stale_ref', 'document_changed');
  const refs = (tree: unknown): string[] => {
    if (Array.isArray(tree)) return tree.flatMap(refs);
    if (!isRecord(tree)) return [];
    const current =
      (target?.role === undefined || tree.role === target.role) &&
      (target?.name === undefined || tree.name === target.name) &&
      typeof tree.ref === 'string' &&
      BROWSER_REF_PATTERN.test(tree.ref)
        ? [tree.ref]
        : [];
    return [...current, ...refs(tree.children)];
  };
  for (const ref of refs(structure.tree)) {
    const candidate = page.getByRef(ref);
    const sameElement = await candidate
      .count()
      .then((count) =>
        count > 0 ? candidate.evaluate((node, other) => node === other, element, { timeout: 500 }) : false,
      )
      .catch(() => false);
    if (sameElement) {
      if (!(await mainDocumentCurrent(page, scope))) throw new BrowserRefError('stale_ref', 'document_changed');
      if (state.generation !== generation || state.scope !== scope)
        throw new BrowserRefError('stale_ref', 'observation_raced');
      return { ref, generation };
    }
  }
  throw new BrowserRefError('not_actionable', 'target_detached');
}

/** An ancillary native snapshot replaces Playwright's ref map even if its caller later fails. */
export function invalidateBrowserRefs(page: Page): void {
  const state = stateFor(page);
  state.generation++;
  state.minValidGeneration = state.generation;
  state.scope = undefined;
  state.structure = undefined;
}

/** Clears refs, delta baseline, and cached site metadata so the next observation emits a full snapshot. */
export function resetPageObservation(page: Page): void {
  invalidateBrowserRefs(page);
  const state = stateFor(page);
  state.url = '';
  state.presented = '';
  state.text = '';
  state.siteOriginsKey = undefined;
}

const SNAPSHOT_MAX_ATTEMPTS = 3;
const SNAPSHOT_RETRY_DELAYS_MS = [75, 150] as const;

function nextSnapshotRetryDelay(
  attempt: number,
  options?: { readonly remaining?: () => number; readonly signal?: AbortSignal },
): number | undefined {
  if (attempt + 1 >= SNAPSHOT_MAX_ATTEMPTS || options?.signal?.aborted) return undefined;
  const delay = SNAPSHOT_RETRY_DELAYS_MS[attempt];
  return (options?.remaining?.() ?? 1_000) > delay ? delay : undefined;
}

async function waitSnapshotRetry(
  attempt: number,
  options?: { readonly remaining?: () => number; readonly signal?: AbortSignal },
): Promise<boolean> {
  const delay = nextSnapshotRetryDelay(attempt, options);
  if (delay === undefined) return false;
  await sleep(delay, undefined, { signal: options?.signal }).catch(() => undefined);
  return !options?.signal?.aborted && (options?.remaining?.() ?? 1) > 0;
}

/** Structured host checkpoints replace native refs just like agent observations do. */
export async function snapshotBrowserStructure(
  page: Page,
  options?: { readonly remaining?: () => number; readonly signal?: AbortSignal },
): Promise<BrowserStructure> {
  const state = stateFor(page);
  const counts = navigationsFor(page);
  for (let attempt = 0; attempt < SNAPSHOT_MAX_ATTEMPTS; attempt++) {
    const document = browserDocumentIdentity(page);
    try {
      await collectSecretFields(page);
    } catch (error) {
      if (error instanceof ControlFactsUnavailableError && (await waitSnapshotRetry(attempt, options))) {
        continue;
      }
      throw error;
    }
    const scope: RefScope = {
      mainNavigations: counts.main,
      mainDocument: await mainDocumentLoader(page).catch(() => undefined),
      frames: new Map(page.frames().map((frame) => [frame, counts.frames.get(frame) ?? 0])),
    };
    const tree: unknown = await page.locator('body').ariaSnapshotJSON({ mode: 'ai' });
    // Any frame's navigation during the read may have brought a document the secret-field scan never saw.
    if (document !== browserDocumentIdentity(page)) {
      if (await waitSnapshotRetry(attempt, options)) {
        continue;
      }
      throw new BrowserRefError('stale_ref', 'observation_raced');
    }
    const previousScope = state.scope;
    const generation = ++state.generation;
    const mainChanged =
      !previousScope ||
      (previousScope.mainDocument !== undefined && scope.mainDocument !== undefined
        ? previousScope.mainDocument !== scope.mainDocument
        : scope.mainNavigations !== previousScope.mainNavigations);
    if (mainChanged) state.minValidGeneration = generation;
    for (const [frame, navCount] of scope.frames) {
      const existing = state.frameMinValidGeneration.get(frame);
      if (!existing || existing.navCount !== navCount) {
        state.frameMinValidGeneration.set(frame, { navCount, minGen: generation });
      }
    }
    const structure = {
      generation,
      url: redactPageText(page, page.url()),
      tree: redactAriaTree(page, tree),
      replayUrl: browserPageReplayUrl(page),
    };
    state.scope = scope;
    state.structure = structure;
    return structuredClone(structure);
  }
  throw new BrowserRefError('stale_ref', 'observation_raced');
}

export class BrowserRefError extends Error {
  constructor(
    readonly reason: 'stale_ref' | 'not_actionable',
    readonly cause?: BrowserStopCause,
  ) {
    super(reason);
  }
}

/** Resolve the entire batch before another snapshot can replace e1 with a different element. */
export async function pinBrowserRefs(
  page: Page,
  refs: readonly BrowserRef[],
  options?: { readonly continuity?: BrowserRefContinuity },
): Promise<Map<string, PinnedBrowserRef>> {
  if (refs.length) {
    const staleCause = await refStalenessCause(page, refs, options?.continuity ?? 'strict');
    if (staleCause) throw new BrowserRefError('stale_ref', staleCause);
  }
  const pinned = new Map<string, PinnedBrowserRef>();
  try {
    for (const ref of refs) {
      if (pinned.has(ref.ref)) continue;
      let element: ElementHandle | null;
      try {
        element = await page.getByRef(ref.ref).elementHandle({ timeout: 1_000 });
      } catch (error) {
        if (error instanceof errors.TimeoutError && !page.isClosed()) element = null;
        else throw error;
      }
      const frame = await element?.ownerFrame();
      if (!element || !frame) throw new BrowserRefError('not_actionable', 'target_detached');
      pinned.set(ref.ref, { ...ref, element, frame });
    }
    return pinned;
  } catch (error) {
    for (const value of pinned.values()) await value.element.dispose();
    throw error;
  }
}

export async function disposeBrowserRefs(refs: ReadonlyMap<string, PinnedBrowserRef>): Promise<void> {
  for (const ref of refs.values()) await ref.element.dispose().catch(() => undefined);
}
