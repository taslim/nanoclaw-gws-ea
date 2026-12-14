import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { errors, type ElementHandle, type Frame, type Page } from 'playwright-core';
import { getDomain } from 'tldts';
import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import { httpsOrigin } from './authentication-signatures.js';
import { ControlFactsUnavailableError } from './control-facts.js';
import type { BrowserIdentityContext } from './errands.js';
import {
  boxKey,
  parseBox,
  readScreen,
  type CoverMark,
  type ScreenBox,
  type ScreenFrame,
  type ScreenRead,
} from './hit-test.js';
import { compositeAnnotatedImageOnPage, type AnnotatedMarkBox } from './judge.js';
import {
  browserDocumentIdentity,
  browserPageReplayUrl,
  collectSecretFields,
  mainDocumentLoader,
  pageMayShowSecret,
  pageTextRedactor,
  redactPageText,
  redactPageData,
  registerPageAccount,
  type BrowserDocumentIdentity,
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
  /** What was on top of the screen in that snapshot. */
  topKey: string;
  /** The latest page read uncut, for host checks. */
  text: string;
  /** Where the latest read placed its refs, for naming a cover. */
  located: Located;
  siteOriginsKey?: string;
  structure?: BrowserStructure;
  boxed?: unknown;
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
const CUT_ENTRY_NAME_LENGTH = 60;
const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const OWN_REF = /\[ref=(?:f\d+)?e\d+\]/u;

type AriaNode = Record<string, unknown> & { role: string };
function isAriaNode(value: unknown): value is AriaNode {
  return isRecord(value) && typeof value.role === 'string';
}
function ariaNodes(value: unknown): AriaNode[] {
  if (Array.isArray(value)) return value.flatMap(ariaNodes);
  return isAriaNode(value) ? [value] : [];
}

interface NodeFacts {
  /** The origin of the child frame the node is in, or that an iframe opens. */
  readonly frameOrigin?: string;
  /** A visible iframe whose document gave no snapshot. */
  readonly unreadable?: boolean;
  /** Leads a part that is on top of the screen. */
  readonly onTop?: boolean;
}
const NO_FACTS: NodeFacts = {};

/** A ref a look placed, and the run of page order its node and everything in it take. */
interface LocatedRef {
  readonly ref: string;
  readonly from: number;
  readonly to: number;
}
/** Each frame's refs by box key, outermost first where boxes coincide, and every ref's place in page order. */
interface Located {
  readonly boxes: ReadonlyMap<string, ReadonlyMap<string, readonly LocatedRef[]>>;
  readonly order: ReadonlyMap<string, number>;
}
const NOTHING_LOCATED: Located = { boxes: new Map(), order: new Map() };

/** The page's nodes in the order the agent reads them. */
interface RankedTree {
  readonly roots: readonly AriaNode[];
  children(node: AriaNode): readonly AriaNode[];
  facts(node: AriaNode): NodeFacts;
  /** The refs that lead the parts on top; a change in them is a change in what is on top. */
  readonly topKey: string;
  readonly located: Located;
}

function pageOrder(roots: readonly AriaNode[]): RankedTree {
  return {
    roots,
    children: (node) => ariaNodes(node.children),
    facts: () => NO_FACTS,
    topKey: '',
    located: NOTHING_LOCATED,
  };
}

const hasArea = (box: ScreenBox): boolean => box.width > 0 && box.height > 0;
function overlap(left: ScreenBox, right: ScreenBox): ScreenBox | undefined {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const width = Math.min(left.x + left.width, right.x + right.width) - x;
  const height = Math.min(left.y + left.height, right.y + right.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

interface Placement {
  readonly frameId?: string;
  readonly box?: ScreenBox;
  /** The box's key, when the box has an area. */
  readonly areaKey?: string;
  /** Where the node shows on the screen, when any of it does. */
  readonly visibleAt?: readonly [number, number];
}

/**
 * Orders what the agent reads: the parts on top of the screen first, then what is visible, top to bottom and left
 * to right, then the rest in page order. Dialog roles only break ties between visible nodes in the same place.
 * A node without a box, such as text, keeps its place after the node before it. Child-frame boxes are placed on
 * the screen by their iframe's content box; without a screen read, by the iframe's own box.
 */
function rankTree(
  roots: readonly AriaNode[],
  screen: ScreenRead | undefined,
  viewport: { width: number; height: number } | null,
): RankedTree {
  const placements = new Map<AriaNode, Placement>();
  const facts = new Map<AriaNode, NodeFacts>();
  type Placed = { -readonly [Key in keyof LocatedRef]: LocatedRef[Key] };
  const located = new Map<string, Map<string, Placed[]>>();
  const refOrder = new Map<string, number>();
  let position = 0;
  const screenSize = screen?.viewport ?? viewport;
  const place = (
    nodes: readonly AriaNode[],
    frameId: string | undefined,
    offset: readonly [number, number],
    clip: ScreenBox | undefined,
    frameOrigin: string | undefined,
  ): void => {
    for (const node of nodes) {
      const box = parseBox(node.box);
      const areaKey = box && hasArea(box) ? boxKey(box) : undefined;
      const ref = typeof node.ref === 'string' ? node.ref : undefined;
      const from = position++;
      if (ref) refOrder.set(ref, from);
      let entry: Placed | undefined;
      if (frameId && areaKey && ref) {
        entry = { ref, from, to: from + 1 };
        const refs = located.get(frameId) ?? new Map<string, Placed[]>();
        located.set(frameId, refs);
        refs.set(areaKey, [...(refs.get(areaKey) ?? []), entry]);
      }
      const onScreen = box && { x: box.x + offset[0], y: box.y + offset[1], width: box.width, height: box.height };
      const shown = onScreen && clip && overlap(onScreen, clip);
      placements.set(node, {
        ...(frameId ? { frameId } : {}),
        ...(box ? { box } : {}),
        ...(areaKey ? { areaKey } : {}),
        ...(shown ? { visibleAt: [shown.y, shown.x] as const } : {}),
      });
      const children = ariaNodes(node.children);
      if (node.role !== 'iframe') {
        if (frameOrigin) facts.set(node, { frameOrigin });
        place(children, frameId, offset, clip, frameOrigin);
        if (entry) entry.to = position;
        continue;
      }
      const owned =
        box && screen && frameId
          ? [...screen.frames.values()].filter(
              (frame) => frame.parentId === frameId && frame.ownerBox && boxKey(frame.ownerBox) === boxKey(box),
            )
          : [];
      const frame = owned.length === 1 ? owned[0] : undefined;
      const content = frame?.contentOrigin ?? (box ? { x: box.x, y: box.y } : { x: 0, y: 0 });
      facts.set(node, {
        ...(frame?.origin ? { frameOrigin: frame.origin } : {}),
        ...(!children.length && box && hasArea(box) ? { unreadable: true } : {}),
      });
      // A frame the screen read found but could not place is turned, flipped or scaled: no offset carries its
      // content onto the screen, so what is in it keeps its page order.
      const placeable = !frame || frame.contentOrigin !== undefined;
      place(
        children,
        frame?.id,
        [offset[0] + content.x, offset[1] + content.y],
        placeable && onScreen && clip ? overlap(onScreen, clip) : undefined,
        frame?.origin,
      );
      if (entry) entry.to = position;
    }
  };
  place(
    roots,
    screen?.mainFrameId,
    [0, 0],
    screenSize ? { x: 0, y: 0, width: screenSize.width, height: screenSize.height } : undefined,
    undefined,
  );

  // A node is in a part on top when its box and every box in it, in its own frame, are the part's.
  const partOf = new Map<AriaNode, number>();
  (screen?.layers ?? []).forEach((layer, index) => {
    const inside = new Map<AriaNode, boolean>();
    const within = (node: AriaNode): boolean => {
      const key = placements.get(node)?.areaKey;
      let all = key === undefined || layer.boxes.has(key);
      // An iframe's frame follows the iframe.
      if (node.role !== 'iframe') for (const child of ariaNodes(node.children)) all = within(child) && all;
      inside.set(node, all);
      return all;
    };
    const mark = (node: AriaNode): void => {
      const key = placements.get(node)?.areaKey;
      if (inside.get(node) && key !== undefined && layer.boxes.has(key)) {
        if (!partOf.has(node)) partOf.set(node, index);
        return;
      }
      if (node.role !== 'iframe') for (const child of ariaNodes(node.children)) mark(child);
    };
    const visit = (nodes: readonly AriaNode[]): void => {
      for (const node of nodes) {
        if (placements.get(node)?.frameId === layer.frameId) {
          within(node);
          mark(node);
        } else visit(ariaNodes(node.children));
      }
    };
    visit(roots);
  });

  const topOf = new Map<AriaNode, number>();
  const top = (node: AriaNode): number => {
    let rank = topOf.get(node);
    if (rank === undefined) {
      rank = Math.min(partOf.get(node) ?? Infinity, ...ariaNodes(node.children).map(top));
      topOf.set(node, rank);
    }
    return rank;
  };
  const shownAt = new Map<AriaNode, readonly [number, number] | undefined>();
  const visibleAt = (node: AriaNode): readonly [number, number] | undefined => {
    if (!shownAt.has(node)) {
      let at = placements.get(node)?.visibleAt;
      if (!at)
        for (const child of ariaNodes(node.children)) {
          const childAt = visibleAt(child);
          if (childAt && (!at || childAt[0] < at[0] || (childAt[0] === at[0] && childAt[1] < at[1]))) at = childAt;
        }
      shownAt.set(node, at);
    }
    return shownAt.get(node);
  };
  interface Keyed {
    readonly node: AriaNode;
    readonly index: number;
    top: number;
    at: readonly [number, number] | undefined;
    dialog: boolean;
  }
  const compare = (left: Keyed, right: Keyed): number => {
    if (left.top !== right.top) return left.top < right.top ? -1 : 1;
    if (Boolean(left.at) !== Boolean(right.at)) return left.at ? -1 : 1;
    if (left.at && right.at) {
      const position = left.at[0] - right.at[0] || left.at[1] - right.at[1];
      if (position) return position;
      if (left.dialog !== right.dialog) return left.dialog ? -1 : 1;
    }
    return left.index - right.index;
  };
  const follow = (entry: Keyed, neighbour: Keyed): void => {
    entry.top = Math.min(entry.top, neighbour.top);
    entry.at ??= neighbour.at;
    entry.dialog = neighbour.dialog;
  };
  const order = (nodes: readonly AriaNode[]): AriaNode[] => {
    const keyed = nodes.map((node, index): Keyed => ({
      node,
      index,
      top: top(node),
      at: visibleAt(node),
      dialog: DIALOG_ROLES.has(node.role),
    }));
    let lead: Keyed | undefined;
    const boxless: Keyed[] = [];
    for (const entry of keyed) {
      if (placements.get(entry.node)?.box) {
        for (const before of boxless.splice(0)) follow(before, entry);
        lead = entry;
      } else if (lead) follow(entry, lead);
      else boxless.push(entry);
    }
    return keyed.sort(compare).map(({ node }) => node);
  };
  const ordered = new Map<AriaNode, AriaNode[]>();
  const children = (node: AriaNode): readonly AriaNode[] => {
    let list = ordered.get(node);
    if (!list) {
      list = order(ariaNodes(node.children));
      ordered.set(node, list);
    }
    return list;
  };
  const leaders = [...partOf]
    .sort((left, right) => left[1] - right[1])
    .map(([node]) => (typeof node.ref === 'string' ? node.ref : ''));
  return {
    roots: order(roots),
    children,
    facts: (node) => {
      const found = facts.get(node);
      if (!partOf.has(node)) return found ?? NO_FACTS;
      return { ...found, onTop: true };
    },
    topKey: leaders.join(','),
    located: { boxes: located, order: refOrder },
  };
}

function nodeLabel(node: AriaNode, facts: NodeFacts): string {
  let label = node.role;
  if (typeof node.name === 'string' && node.name) label += ` ${JSON.stringify(node.name)}`;
  for (const name of ['checked', 'disabled', 'expanded', 'active', 'invalid', 'level', 'pressed', 'selected']) {
    const value = node[name];
    if (value === true) label += ` [${name}]`;
    else if (typeof value === 'string' || typeof value === 'number') label += ` [${name}=${JSON.stringify(value)}]`;
  }
  if (typeof node.ref === 'string') label += ` [ref=${node.ref}]`;
  if (node.cursor === 'pointer') label += ' [cursor=pointer]';
  if (facts.unreadable) label += ' [unreadable]';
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
/** Cut parts name their frames' origins, which the agent reads as it reads the page's own text. */
function redactFrameOrigins(page: Page, screen: ScreenRead): ScreenRead {
  const redact = pageTextRedactor(page);
  return {
    ...screen,
    frames: new Map(
      [...screen.frames].map(([id, frame]): [string, ScreenFrame] => [
        id,
        frame.origin ? { ...frame, origin: redact(frame.origin) } : frame,
      ]),
    ),
  };
}
/** Boxes rank a look; host readers of the stored snapshot see the tree without them. */
function withoutBoxes(item: unknown): unknown {
  if (Array.isArray(item)) return item.map(withoutBoxes);
  if (!isRecord(item)) return item;
  return Object.fromEntries(
    Object.entries(item).flatMap(([key, child]) => (key === 'box' ? [] : [[key, withoutBoxes(child)]])),
  );
}

/** Page text stays JSON-quoted, so it can never read as a line of its own. */
function presentNode(ranked: RankedTree, node: AriaNode, depth: number): string[] {
  const indent = '  '.repeat(depth);
  if (node.role === 'text') return [`${indent}- text: ${JSON.stringify(String(node.text ?? ''))}`];
  const label = nodeLabel(node, ranked.facts(node));
  const properties = nodeProperties(node, indent);
  const children = ranked.children(node).flatMap((child) => presentNode(ranked, child, depth + 1));
  if (!properties.length && !children.length && typeof node.text === 'string')
    return [`${indent}- ${label}: ${JSON.stringify(node.text)}`];
  return [
    `${indent}- ${label}${properties.length || children.length ? ':' : ''}`,
    ...properties,
    ...(typeof node.text === 'string' ? [`${indent}  - text: ${JSON.stringify(node.text)}`] : children),
  ];
}
function presentNodes(ranked: RankedTree, nodes: readonly AriaNode[]): string {
  return nodes.flatMap((node) => presentNode(ranked, node, 0)).join('\n');
}
function textSize(lines: readonly string[]): number {
  return lines.reduce((total, line) => total + line.length + 1, 0);
}

function unseenRefs(ranked: RankedTree, node: AriaNode): number {
  return ranked
    .children(node)
    .reduce((total, child) => total + (typeof child.ref === 'string' ? 1 : 0) + unseenRefs(ranked, child), 0);
}

/** A cut part as the agent can read it: its frame's origin alone, never a path or query, and what it still holds. */
function cutEntry(ranked: RankedTree, node: AriaNode): string {
  const name =
    typeof node.name === 'string' && node.name
      ? ` ${JSON.stringify(node.name.length > CUT_ENTRY_NAME_LENGTH ? `${node.name.slice(0, CUT_ENTRY_NAME_LENGTH)}…` : node.name)}`
      : '';
  const facts = ranked.facts(node);
  const frame = facts.frameOrigin ? ` in ${facts.frameOrigin}` : '';
  const count = unseenRefs(ranked, node);
  const unseen = facts.unreadable ? 'unreadable' : `${count} unseen ref${count === 1 ? '' : 's'}`;
  return `${node.role}${name} [ref=${String(node.ref)}]${frame}, ${unseen}`;
}

/**
 * Top-level parts first, as nothing shown holds them, then frames, then parts on top, then the rest, shallow
 * before deep: whatever goes unlisted sits inside a part whose ref the snapshot shows. The part being read is
 * never listed as a part of itself.
 */
function cutLines(
  ranked: RankedTree,
  cut: ReadonlyArray<{ node: AriaNode; depth: number }>,
  reading: readonly AriaNode[],
): string[] {
  const group = ({ node, depth }: { node: AriaNode; depth: number }): number =>
    depth === 0 ? 0 : node.role === 'iframe' ? 1 : ranked.facts(node).onTop ? 2 : 3;
  const listed = cut
    .filter(({ node }) => typeof node.ref === 'string' && !reading.includes(node))
    .sort((left, right) => group(left) - group(right) || left.depth - right.depth);
  if (!listed.length) return [];
  const lines = ['# Cut to fit. To read a part, observe with within set to its ref:'];
  let used = textSize(lines);
  let shown = 0;
  for (const { node } of listed) {
    const line = `#   ${cutEntry(ranked, node)}`;
    if (used + line.length + 1 > CUT_LIST_ROOM - 80) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < listed.length) lines.push(`#   …and ${listed.length - shown} more inside the parts shown above`);
  return lines;
}

/**
 * Bounds what the agent reads, in ranked order. A part too large for the space left is opened into its
 * children; once the space is spent, the remaining parts are listed by ref so a scoped read can reach every
 * control.
 */
function compactSnapshot(ranked: RankedTree, reading: readonly AriaNode[]): string {
  const text = presentNodes(ranked, reading);
  if (text.length <= BROWSER_SNAPSHOT_BUDGET) return text;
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
    const rendered = presentNode(ranked, node, depth);
    if (used + textSize(rendered) <= room) {
      lines.push(...rendered);
      used += textSize(rendered);
      return;
    }
    const indent = '  '.repeat(depth);
    const header = [`${indent}- ${nodeLabel(node, ranked.facts(node))}:`, ...nodeProperties(node, indent)];
    const children = typeof node.text === 'string' ? [] : ranked.children(node);
    if (children.length && used + textSize(header) <= room) {
      lines.push(...header);
      used += textSize(header);
      for (const child of children) visit(child, depth + 1);
      return;
    }
    spent = true;
    cut.push({ node, depth });
  };
  for (const node of reading) visit(node, 0);
  return [...lines, ...cutLines(ranked, cut, reading)].join('\n');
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
      topKey: '',
      text: '',
      located: NOTHING_LOCATED,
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

/**
 * The ref the latest read gives a cover: the outermost element that shows of the part it stacks in, else the
 * innermost element hit that shows. Undefined when none of it shows, as for an empty overlay. `aimed` is the ref
 * of the control the click was aimed at.
 */
export function coverRef(page: Page, cover: CoverMark, aimed: string | undefined): string | undefined {
  const { boxes, order } = stateFor(page).located;
  const refs = boxes.get(cover.frameId);
  const control = aimed === undefined ? undefined : order.get(aimed);
  // An element around the control can share the cover's box, as a page root the size of the screen shares a
  // backdrop's, and it is not the cover.
  const at = (index: number): readonly string[] =>
    (refs?.get(boxKey(cover.chain[index])) ?? [])
      .filter((entry) => control === undefined || control < entry.from || control >= entry.to)
      .map((entry) => entry.ref);
  if (cover.part >= 0) {
    for (let index = cover.part; index >= 0; index--) if (at(index).length) return at(index)[0];
    return undefined;
  }
  for (let index = 0; index < cover.chain.length; index++) if (at(index).length) return at(index).at(-1);
  return undefined;
}

export interface VaultSiteInfo {
  readonly info: Record<string, unknown>;
  readonly accounts: readonly { readonly name: string; readonly label: string }[];
}
interface BrowserSiteInfo {
  recipes?(origin: string): Promise<Record<string, unknown>>;
  vault?(
    origins: readonly string[],
    assertActive: () => Promise<void>,
    identityContext?: BrowserIdentityContext,
  ): Promise<VaultSiteInfo>;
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
  /** Scopes saved-login metadata strictly to the errand's identity context. */
  readonly identityContext?: BrowserIdentityContext;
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
    // eslint-disable-next-line no-catch-all/no-catch-all -- Optional site metadata degrades to unavailable on timeout/error.
  } catch {
    return unavailable;
  } finally {
    active = false;
    if (stop) options.signal?.removeEventListener('abort', stop);
  }
}

/** The screen read is optional: up to a second and a half, leaving a second for the required answer. */
function screenAllowance(options: ObservePageOptions): number {
  return Math.min(1_500, Math.max(0, (options.remaining?.() ?? 2_500) - 1_000));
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
  const { structure, boxed, document } = await takeSnapshot(page, {
    remaining: options.remaining,
    signal: options.signal,
  });
  // Before site metadata, which an observation reports once per set of origins.
  if (options.within) await assertWithinCurrent(page, state, structure.tree, options.within);
  const screen = readScreen(page, screenAllowance(options), options.signal);
  let { url } = structure;
  let tree = boxed;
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
              (check) => readVault([...origins], check, options.identityContext),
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
          state.structure = {
            generation: stored.generation,
            url,
            tree: withoutBoxes(tree),
            ...(replayUrl ? { replayUrl } : {}),
          };
        }
      }
      Object.assign(site, recipes, vault.info);
      site = redactPageData(page, site) as BrowserObservationBase['site'];
      if (!recipes.recipes_status && !vault.info.vault_status) state.siteOriginsKey = originsKey;
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- Optional site metadata cannot prevent a redacted observation.
  } catch {
    /* Optional site metadata cannot prevent a redacted observation. */
  }
  const roots = ariaNodes(tree);
  state.text = presentNodes(pageOrder(roots), roots);
  const read = await screen;
  // A screen read across a navigation saw another document than the tree's: it can neither rank nor place it.
  const shown = read && browserDocumentIdentity(page) === document ? redactFrameOrigins(page, read) : undefined;
  const ranked = rankTree(roots, shown, typeof page.viewportSize === 'function' ? page.viewportSize() : null);
  state.located = ranked.located;
  let snapshot: string;
  let delta: PageRead['delta'];
  if (options.within) {
    const part = findRef(roots, options.within.ref);
    if (!part) throw new BrowserRefError('stale_ref', 'ref_not_found');
    snapshot = compactSnapshot(ranked, [part]);
  } else {
    snapshot = compactSnapshot(ranked, ranked.roots);
    // Whatever came on top is new to the agent, so it gets the whole page.
    if (changes && state.url === url && state.presented && state.topKey === ranked.topKey) {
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
    state.topKey = ranked.topKey;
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
  state.topKey = '';
  state.text = '';
  state.located = NOTHING_LOCATED;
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
  return (await takeSnapshot(page, options)).structure;
}

/**
 * The stored structure, the same redacted tree with each node's box for ranking a look, and the documents it was
 * read from.
 */
async function takeSnapshot(
  page: Page,
  options?: { readonly remaining?: () => number; readonly signal?: AbortSignal },
): Promise<{ structure: BrowserStructure; boxed: unknown; document: BrowserDocumentIdentity }> {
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
    const tree: unknown = await page.locator('body').ariaSnapshotJSON({ mode: 'ai', boxes: true });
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
    const boxed = redactAriaTree(page, tree);
    const structure = {
      generation,
      url: redactPageText(page, page.url()),
      tree: withoutBoxes(boxed),
      replayUrl: browserPageReplayUrl(page),
    };
    state.scope = scope;
    state.structure = structure;
    state.boxed = boxed;
    return { structure: structuredClone(structure), boxed, document };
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

// ---------------------------------------------------------------------------
// Lean Site-Agnostic Observation Enhancements (Playwright 1.64 Native Refs)
// ---------------------------------------------------------------------------

export type ObservationScreenshotReason =
  'navigation' | 'tab_change' | 'not_actionable' | 'post_handback' | 'explicit_annotate';

export interface ErrandObservationOptions extends ObservePageOptions {
  /** Selective vision trigger: captures a 1280x800 JPEG only on state transitions or explicit request. */
  readonly screenshotReason?: ObservationScreenshotReason;
  /** Opt-in host-side Set-of-Marks `[eN]` box overlay rendered on an isolated canvas (zero page DOM mutation). */
  readonly annotate?: boolean;
  /** Isolated `about:blank` host page used to composite opt-in SoM boxes. */
  readonly compositorPage?: Page;
  /** Optional custom compositor hook for tests. */
  readonly composeAnnotated?: (input: {
    readonly screenshotJpeg: Buffer;
    readonly marks: readonly AnnotatedMarkBox[];
  }) => Promise<string>;
}

export interface ErrandPageObservation {
  readonly generation: number;
  readonly url: string;
  readonly snapshot: string;
  readonly nonce: string;
  readonly modalActive: boolean;
  readonly newElementCount: number;
  readonly site?: BrowserObservationBase['site'];
  readonly screenshot_jpeg_base64?: string;
  readonly screenshot_suppressed?: 'secret_document';
  readonly annotated?: boolean;
}

const INTERACTIVE_HINT_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
]);

const prevDocRefSignatures = new WeakMap<Page, { url: string; signatures: Set<string> }>();

function stripSnapshotDelimiters(text: string): string {
  return text.replace(/<<<(?:END_)?UNTRUSTED_PAGE_SNAPSHOT[^>]*>>>/gu, '[stripped]');
}

export function frameUntrustedSnapshot(raw: string): { readonly framed: string; readonly nonce: string } {
  const nonce = randomBytes(8).toString('hex');
  const safe = stripSnapshotDelimiters(raw);
  return {
    nonce,
    framed: `<<<UNTRUSTED_PAGE_SNAPSHOT nonce=${nonce}>>>\n${safe}\n<<<END_UNTRUSTED_PAGE_SNAPSHOT nonce=${nonce}>>>`,
  };
}

function collectAriaMarks(tree: unknown, out: AnnotatedMarkBox[], limit = 60): void {
  if (out.length >= limit) return;
  if (Array.isArray(tree)) {
    for (const child of tree) collectAriaMarks(child, out, limit);
    return;
  }
  if (!isRecord(tree)) return;
  const ref = typeof tree.ref === 'string' && BROWSER_REF_PATTERN.test(tree.ref) ? tree.ref : undefined;
  const role = typeof tree.role === 'string' ? tree.role : '';
  const box = parseBox(tree.box);
  if (ref && box && box.width > 0 && box.height > 0 && INTERACTIVE_HINT_ROLES.has(role)) {
    out.push({
      ref,
      box: {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
    });
  }
  if (Array.isArray(tree.children)) collectAriaMarks(tree.children, out, limit);
}

function findTopmostModalNode(nodes: readonly AriaNode[]): AriaNode | undefined {
  let found: AriaNode | undefined;
  const walk = (list: readonly AriaNode[]): void => {
    for (const node of list) {
      const props = isRecord(node.props) ? node.props : undefined;
      const isModalRole = node.role === 'dialog' || node.role === 'alertdialog';
      const isModalFlag = node.modal === true || props?.modal === true || props?.['aria-modal'] === 'true';
      if (isModalRole && isModalFlag) {
        found = node;
      }
      walk(ariaNodes(node.children));
    }
  };
  walk(nodes);
  return found;
}

async function detectTopmostDomModalRef(page: Page, roots: readonly AriaNode[]): Promise<AriaNode | undefined> {
  const ariaModal = findTopmostModalNode(roots);
  if (ariaModal) return ariaModal;
  let lastDialog: AriaNode | undefined;
  const walk = (list: readonly AriaNode[]): void => {
    for (const node of list) {
      if (node.role === 'dialog' || node.role === 'alertdialog') lastDialog = node;
      walk(ariaNodes(node.children));
    }
  };
  walk(roots);
  if (!lastDialog || typeof page.evaluate !== 'function') return undefined;
  /* eslint-disable no-catch-all/no-catch-all -- best-effort aria-modal fallback */
  try {
    const hasAriaModal = (await page.evaluate(
      `(() => {
        const modals = [...document.querySelectorAll('[aria-modal="true"], dialog[open]')];
        return modals.some((el) => {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      })()`,
    )) as boolean;
    return hasAriaModal ? lastDialog : undefined;
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

const READ_UNNAMED_HINT_FN = new Function(
  'el',
  `if (!el) return '';
   const attr = el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('data-testid') || '';
   if (attr.trim()) return attr.trim().slice(0, 60);
   const svgTitle = el.querySelector && el.querySelector('svg title');
   if (svgTitle && svgTitle.textContent && svgTitle.textContent.trim()) return svgTitle.textContent.trim().slice(0, 60);
   const imgAlt = el.querySelector && el.querySelector('img[alt]');
   if (imgAlt && imgAlt.getAttribute('alt')) return String(imgAlt.getAttribute('alt')).trim().slice(0, 60);
   const cls = typeof el.className === 'string' ? el.className : '';
   const iconToken = cls.split(/\\s+/u).find((t) => /(?:close|dismiss|search|menu|cart|prev|next|back|delete|trash|edit|plus|minus|chevron|arrow)/iu.test(t));
   return iconToken ? iconToken.slice(0, 40) : '';`,
) as (el: unknown) => string;

async function readUnnamedControlHints(page: Page, roots: readonly AriaNode[]): Promise<Map<string, string>> {
  const unnamedRefs: string[] = [];
  const walk = (list: readonly AriaNode[]): void => {
    for (const node of list) {
      if (unnamedRefs.length >= 24) return;
      if (
        typeof node.ref === 'string' &&
        BROWSER_REF_PATTERN.test(node.ref) &&
        INTERACTIVE_HINT_ROLES.has(node.role) &&
        (typeof node.name !== 'string' || !node.name.trim())
      ) {
        unnamedRefs.push(node.ref);
      }
      walk(ariaNodes(node.children));
    }
  };
  walk(roots);
  const hints = new Map<string, string>();
  if (unnamedRefs.length === 0 || typeof page.getByRef !== 'function') return hints;
  await Promise.all(
    unnamedRefs.map(async (ref) => {
      /* eslint-disable no-catch-all/no-catch-all -- best-effort unnamed-control hint lookup */
      try {
        const hint = await page.getByRef(ref).evaluate(READ_UNNAMED_HINT_FN, undefined, { timeout: 250 });
        const clean = redactPageText(
          page,
          String(hint ?? '')
            .replace(/[\r\n"]+/gu, ' ')
            .trim(),
        );
        if (clean) hints.set(ref, clean);
      } catch {
        // transient/detached unnamed element
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }),
  );
  return hints;
}

const REF_LINE_PATTERN = /^(\s*)-\s+([a-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?(.*\[ref=((?:f\d+)?e\d+)\][^\r\n]*)$/u;

function applyUnnamedHintsAndNewMarkers(
  page: Page,
  url: string,
  snapshot: string,
  hints: ReadonlyMap<string, string>,
): { readonly annotatedText: string; readonly newElementCount: number } {
  const prev = prevDocRefSignatures.get(page);
  const sameDoc = prev !== undefined && prev.url === url;
  const currentSignatures = new Set<string>();
  let newElementCount = 0;

  const lines = snapshot.split('\n').map((line) => {
    const match = REF_LINE_PATTERN.exec(line);
    if (!match) return line;
    const [, indent = '', role = '', name = '', rawTail = '', ref = ''] = match;
    const hint = !name && hints.has(ref) ? ` [hint="${hints.get(ref)}"]` : '';
    const sig = `${role}|${name || hints.get(ref) || ''}|${ref}`;
    currentSignatures.add(sig);
    const isNew = sameDoc && INTERACTIVE_HINT_ROLES.has(role) && !prev.signatures.has(sig);
    if (isNew) newElementCount += 1;
    const prefix = isNew ? '*' : '';
    const quotedName = name ? ` "${name}"` : '';
    const hasColon = rawTail.endsWith(':');
    const tailWithHint = hint && hasColon ? `${rawTail.slice(0, -1)}${hint}:` : `${rawTail}${hint}`;
    return `${indent}${prefix}- ${role}${quotedName}${tailWithHint}`;
  });

  prevDocRefSignatures.set(page, { url, signatures: currentSignatures });
  return { annotatedText: lines.join('\n'), newElementCount };
}

/**
 * Lean site-agnostic observation built on Playwright 1.64's `ariaSnapshotJSON({ mode: 'ai', boxes: true })`
 * and `page.getByRef(ref)`:
 *  - Scopes active topmost `aria-modal` dialogs to the front under `[MODAL ACTIVE]`
 *  - Marks newly appeared interactive controls on the same document with `*`
 *  - Adds concise `hint="..."` annotations on unnamed icon controls
 *  - Wraps untrusted snapshot text inside per-response cryptographic nonce delimiters
 *  - Captures selective 1280x800 JPEG screenshots (suppressed on tainted secret documents)
 *    and host-composited `[eN]` SoM boxes only when `annotate: true`
 */
export async function observeErrandPage(
  page: Page,
  assertActive?: () => Promise<void>,
  options: ErrandObservationOptions = {},
): Promise<ErrandPageObservation> {
  const base = await observePage(page, assertActive, options);
  const state = stateFor(page);
  const roots = state.structure ? ariaNodes(state.structure.tree) : [];

  const modalNode = options.within ? undefined : await detectTopmostDomModalRef(page, roots);

  let effectiveGeneration = base.generation;
  let snapshotBody = base.snapshot;
  let modalActive = false;
  let hintRoots: readonly AriaNode[] = roots;
  if (modalNode && typeof modalNode.ref === 'string') {
    modalActive = true;
    const scoped = await observePage(page, assertActive, {
      ...options,
      within: { ref: modalNode.ref, generation: base.generation },
    }).catch(() => undefined);
    if (scoped) {
      effectiveGeneration = scoped.generation;
      snapshotBody = `[MODAL ACTIVE ref=${modalNode.ref}]\n${scoped.snapshot}`;
      const latestRoots = state.structure ? ariaNodes(state.structure.tree) : roots;
      const scopedNode = findRef(latestRoots, modalNode.ref);
      if (scopedNode) hintRoots = [scopedNode];
    }
  }

  const hints = await readUnnamedControlHints(page, hintRoots);
  const { annotatedText, newElementCount } = applyUnnamedHintsAndNewMarkers(page, base.url, snapshotBody, hints);
  const { framed, nonce } = frameUntrustedSnapshot(annotatedText);

  const shouldCaptureImage = options.annotate === true || options.screenshotReason !== undefined;
  let screenshotBase64: string | undefined;
  let screenshotSuppressed: 'secret_document' | undefined;
  let annotated = false;

  if (shouldCaptureImage) {
    if (await pageMayShowSecret(page)) {
      screenshotSuppressed = 'secret_document';
    } else if (typeof page.screenshot === 'function') {
      const rawJpeg = await page.screenshot({ type: 'jpeg', quality: 65 });
      if (options.annotate) {
        const marks: AnnotatedMarkBox[] = [];
        collectAriaMarks(state.boxed ?? [], marks);
        if (options.composeAnnotated) {
          screenshotBase64 = await options.composeAnnotated({ screenshotJpeg: rawJpeg, marks });
          annotated = true;
        } else if (options.compositorPage && !options.compositorPage.isClosed()) {
          screenshotBase64 = await compositeAnnotatedImageOnPage(options.compositorPage, {
            screenshotJpeg: rawJpeg,
            marks,
            quality: 0.65,
          });
          annotated = true;
        } else {
          screenshotBase64 = rawJpeg.toString('base64');
        }
      } else {
        screenshotBase64 = rawJpeg.toString('base64');
      }
    }
  }

  return {
    generation: effectiveGeneration,
    url: base.url,
    snapshot: framed,
    nonce,
    modalActive,
    newElementCount,
    ...(base.site ? { site: base.site } : {}),
    ...(screenshotBase64 ? { screenshot_jpeg_base64: screenshotBase64 } : {}),
    ...(screenshotSuppressed ? { screenshot_suppressed: screenshotSuppressed } : {}),
    ...(annotated ? { annotated: true } : {}),
  };
}
