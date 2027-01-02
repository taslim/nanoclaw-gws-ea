import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { errors, type ElementHandle, type Frame, type Page } from 'playwright-core';
import { getDomain } from 'tldts';
import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
import { httpsOrigin } from './authentication-signatures.js';
import type { BrowserIdentityContext } from './errands.js';
import { compositeAnnotatedImageOnPage, type AnnotatedMarkBox } from './judge.js';
import {
  browserDocumentIdentity,
  browserPageReplayUrl,
  collectSecretFields,
  ControlFactsUnavailableError,
  isCommonFieldSecret,
  mainDocumentLoader,
  pageMayShowSecret,
  pageTextRedactor,
  REDACTED,
  redactPageText,
  redactPageData,
  registerPageAccount,
  type BrowserDocumentIdentity,
  type BrowserReplayUrl,
} from './page-privacy.js';
import type { BrowserStopCause } from './operational-codes.js';
import { withinTime } from './page-targets.js';

interface ScreenBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function parseBox(raw: unknown): ScreenBox | undefined {
  if (!isRecord(raw)) return undefined;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

const PASSIVE_CAPTCHA_FOOTER =
  /\bprotected by (?:re)?captcha\b|\bprotected by hcaptcha\b|\brecaptcha\b[^.\n]{0,80}\b(?:privacy policy|terms of service)\b/giu;

/** True when a signed-out watch poll hits a challenge or access-denied page. */
export function hasBrowserChallenge(snapshot: string): boolean {
  const cleaned = snapshot.replace(PASSIVE_CAPTCHA_FOOTER, '');
  return /captcha|(?:verify|confirm|make sure) (?:that )?you(?: are|'re|’re) (?:a )?(?:human\b(?! resources)|not a robot)|enter the characters you see|access denied|unusual traffic|checking your browser/iu.test(
    cleaned,
  );
}

interface BrowserObservationBase {
  generation: number;
  url: string;
  site?: { origin: string; untrusted: true; [key: string]: unknown };
}
export interface BrowserSnapshotObservation extends BrowserObservationBase {
  snapshot: string;
}
export type BrowserObservation = BrowserSnapshotObservation;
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
  /** The latest page read uncut, for host checks. */
  text: string;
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
const CUT_ENTRY_BUTTONS = 3;
const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);

type AriaNode = Record<string, unknown> & { role: string };
function isAriaNode(value: unknown): value is AriaNode {
  return isRecord(value) && typeof value.role === 'string';
}
function ariaNodes(value: unknown): AriaNode[] {
  if (Array.isArray(value)) return value.flatMap(ariaNodes);
  return isAriaNode(value) ? [value] : [];
}

interface NodeFacts {
  readonly unreadable?: boolean;
}
const NO_FACTS: NodeFacts = {};

/** The page's nodes in the order the agent reads them. */
interface RankedTree {
  readonly roots: readonly AriaNode[];
  children(node: AriaNode): readonly AriaNode[];
  facts(node: AriaNode): NodeFacts;
  /** Whether a child of a part on the screen is on it too. A part read on its own counts as on the screen. */
  onScreen(node: AriaNode): boolean;
}

function pageOrder(roots: readonly AriaNode[]): RankedTree {
  return {
    roots,
    children: (node) => ariaNodes(node.children),
    facts: () => NO_FACTS,
    onScreen: () => true,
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

/** A native window reports no size to Playwright, so the page is asked; unread, the page keeps its own order. */
async function windowSize(page: Page): Promise<{ width: number; height: number } | null> {
  try {
    return await withinTime(page.evaluate('({ width: innerWidth, height: innerHeight })'), 1_000);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Ordering is optional; the observation is not.
  } catch {
    return null;
  }
}

function rankTree(roots: readonly AriaNode[], viewport: { width: number; height: number } | null): RankedTree {
  const placements = new Map<AriaNode, { readonly box?: ScreenBox; readonly visibleAt?: readonly [number, number] }>();
  const facts = new Map<AriaNode, NodeFacts>();
  const place = (nodes: readonly AriaNode[], offset: readonly [number, number], clip: ScreenBox | undefined): void => {
    for (const node of nodes) {
      const box = parseBox(node.box);
      const onScreen = box && { x: box.x + offset[0], y: box.y + offset[1], width: box.width, height: box.height };
      const shown = onScreen && clip && overlap(onScreen, clip);
      placements.set(node, {
        ...(box ? { box } : {}),
        ...(shown ? { visibleAt: [shown.y, shown.x] as const } : {}),
      });
      const children = ariaNodes(node.children);
      if (node.role !== 'iframe') {
        place(children, offset, clip);
        continue;
      }
      if (!children.length && box && hasArea(box)) facts.set(node, { unreadable: true });
      const content = box ? { x: box.x, y: box.y } : { x: 0, y: 0 };
      place(
        children,
        [offset[0] + content.x, offset[1] + content.y],
        onScreen && clip ? overlap(onScreen, clip) : undefined,
      );
    }
  };
  place(roots, [0, 0], viewport ? { x: 0, y: 0, width: viewport.width, height: viewport.height } : undefined);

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
    at: readonly [number, number] | undefined;
    dialog: boolean;
  }
  const compare = (left: Keyed, right: Keyed): number => {
    if (Boolean(left.at) !== Boolean(right.at)) return left.at ? -1 : 1;
    if (left.at && right.at) {
      const position = left.at[0] - right.at[0] || left.at[1] - right.at[1];
      if (position) return position;
      if (left.dialog !== right.dialog) return left.dialog ? -1 : 1;
    }
    return left.index - right.index;
  };
  const offScreen = new Set<AriaNode>();
  const order = (nodes: readonly AriaNode[]): AriaNode[] => {
    const keyed = nodes.map((node, index): Keyed => ({
      node,
      index,
      at: visibleAt(node),
      dialog: DIALOG_ROLES.has(node.role),
    }));
    let lead: Keyed | undefined;
    const boxless: Keyed[] = [];
    for (const entry of keyed) {
      if (placements.get(entry.node)?.box) {
        for (const before of boxless.splice(0)) {
          before.at ??= entry.at;
          before.dialog = entry.dialog;
        }
        lead = entry;
      } else if (lead) {
        entry.at ??= lead.at;
        entry.dialog = lead.dialog;
      } else boxless.push(entry);
    }
    for (const { node, at } of keyed) if (lead && !at) offScreen.add(node);
    return keyed.sort(compare).map(({ node }) => node);
  };
  const ordered = new Map<AriaNode, AriaNode[]>();
  return {
    roots: order(roots),
    children: (node) => {
      let list = ordered.get(node);
      if (!list) {
        list = order(ariaNodes(node.children));
        ordered.set(node, list);
      }
      return list;
    },
    facts: (node) => facts.get(node) ?? NO_FACTS,
    onScreen: (node) => !offScreen.has(node),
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
const TEXT_ENTRY_ROLES: ReadonlySet<unknown> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
/** Redacted before serialization, so a value matches as the page holds it, before JSON quoting escapes it. */
function redactAriaTree(page: Page, tree: unknown): unknown {
  const redact = pageTextRedactor(page);
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return redact(item);
    if (Array.isArray(item)) return item.map(visit);
    if (!isRecord(item)) return item;
    const entry = TEXT_ENTRY_ROLES.has(item.role);
    return Object.fromEntries(
      Object.entries(item).map(([key, child]) => {
        if (ARIA_STRUCTURE_KEYS.has(key)) return [key, child];
        const ownSecret = entry && key === 'text' && typeof child === 'string' && isCommonFieldSecret(page, child);
        return [key, ownSecret ? REDACTED : visit(child)];
      }),
    );
  };
  return visit(tree);
}
const ENTRY_LINE = new RegExp(`^\\s*- '?(?:${[...TEXT_ENTRY_ROLES].join('|')})\\b`, 'u');
function yamlText(value: string): string {
  try {
    return value.startsWith('"') ? String(JSON.parse(value)) : value;
    // eslint-disable-next-line no-catch-all/no-catch-all -- YAML has escapes JSON lacks; such a value reads as written.
  } catch {
    return value.slice(1, -1);
  }
}
/**
 * The same rule for Playwright's text snapshot. A field's value ends its own line, or sits on a `text` line under it
 * when the field also has a placeholder.
 */
export function redactAriaText(page: Page, snapshot: string): string {
  let childOfEntry = '';
  return redactPageText(page, snapshot)
    .split('\n')
    .map((line) => {
      const entry = ENTRY_LINE.test(line);
      if (!entry && !(childOfEntry && line.startsWith(childOfEntry))) {
        childOfEntry = '';
        return line;
      }
      if (entry) childOfEntry = line.endsWith(':') ? `${/^\s*/u.exec(line)![0]}  - ` : '';
      else if (!line.startsWith(`${childOfEntry}text: `)) return line;
      // A label can hold a colon too, so every one may be where the value starts.
      for (const { index } of line.matchAll(/: /gu)) {
        if (isCommonFieldSecret(page, yamlText(line.slice(index + 2)))) return `${line.slice(0, index)}: ${REDACTED}`;
      }
      return line;
    })
    .join('\n');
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
function ownLines(ranked: RankedTree, node: AriaNode, depth: number): string[] {
  const indent = '  '.repeat(depth);
  if (node.role === 'text') return [`${indent}- text: ${JSON.stringify(String(node.text ?? ''))}`];
  const label = nodeLabel(node, ranked.facts(node));
  const properties = nodeProperties(node, indent);
  const opens = properties.length > 0 || ranked.children(node).length > 0;
  if (typeof node.text !== 'string') return [`${indent}- ${label}${opens ? ':' : ''}`, ...properties];
  const text = JSON.stringify(node.text);
  return opens
    ? [`${indent}- ${label}:`, ...properties, `${indent}  - text: ${text}`]
    : [`${indent}- ${label}: ${text}`];
}
/** A node's own text stands for what is inside it. */
function innerNodes(ranked: RankedTree, node: AriaNode): readonly AriaNode[] {
  return node.role === 'text' || typeof node.text === 'string' ? [] : ranked.children(node);
}
function presentNode(ranked: RankedTree, node: AriaNode, depth: number): string[] {
  return [
    ...ownLines(ranked, node, depth),
    ...innerNodes(ranked, node).flatMap((child) => presentNode(ranked, child, depth + 1)),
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

function shortName(node: AriaNode): string {
  if (typeof node.name !== 'string' || !node.name) return '';
  const { name } = node;
  return ` ${JSON.stringify(name.length > CUT_ENTRY_NAME_LENGTH ? `${name.slice(0, CUT_ENTRY_NAME_LENGTH)}…` : name)}`;
}

/** The first differently named buttons inside a part, which tell the agent what an unnamed part is for. */
function buttonsInside(node: AriaNode): string[] {
  const named = new Map<string, string>();
  const visit = (nodes: readonly AriaNode[]): void => {
    for (const inner of nodes) {
      if (named.size >= CUT_ENTRY_BUTTONS) return;
      const name = shortName(inner);
      if (inner.role === 'button' && name && typeof inner.ref === 'string' && !named.has(name))
        named.set(name, `button${name} [ref=${inner.ref}]`);
      visit(ariaNodes(inner.children));
    }
  };
  visit(ariaNodes(node.children));
  return [...named.values()];
}

function cutEntry(ranked: RankedTree, node: AriaNode): string {
  const name = shortName(node);
  const entry = `${node.role}${name} [ref=${String(node.ref)}]`;
  if (ranked.facts(node).unreadable) return `${entry}, unreadable`;
  const count = unseenRefs(ranked, node);
  const buttons = name ? [] : buttonsInside(node);
  return `${entry}, ${count} unseen ref${count === 1 ? '' : 's'}${buttons.length ? `: ${buttons.join(', ')}` : ''}`;
}

function cutLines(
  ranked: RankedTree,
  cut: ReadonlyArray<{ node: AriaNode; depth: number }>,
  reading: readonly AriaNode[],
): string[] {
  const group = ({ node, depth }: { node: AriaNode; depth: number }): number =>
    depth === 0 ? 0 : node.role === 'iframe' ? 1 : 2;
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
 * Bounds what the agent reads: first everything on the screen, so a long list never crowds out the controls beside it,
 * then the rest in ranked order. What is left out is listed by ref, so a scoped read can reach every control.
 */
function compactSnapshot(ranked: RankedTree, reading: readonly AriaNode[]): string {
  const text = presentNodes(ranked, reading);
  if (text.length <= BROWSER_SNAPSHOT_BUDGET) return text;
  const room = BROWSER_SNAPSHOT_BUDGET - CUT_LIST_ROOM;
  const kept = new Set<AriaNode>();
  let used = 0;
  /** False once the next node no longer fits. */
  const keep = (nodes: readonly AriaNode[], depth: number, onScreenOnly: boolean): boolean => {
    for (const node of nodes) {
      if (onScreenOnly && !ranked.onScreen(node)) continue;
      if (!kept.has(node)) {
        const size = textSize(ownLines(ranked, node, depth));
        if (used + size > room) return false;
        kept.add(node);
        used += size;
      }
      if (!keep(innerNodes(ranked, node), depth + 1, onScreenOnly)) return false;
    }
    return true;
  };
  if (keep(reading, 0, true)) keep(reading, 0, false);

  const cut: Array<{ node: AriaNode; depth: number }> = [];
  const present = (node: AriaNode, depth: number): string[] => {
    if (!kept.has(node)) {
      cut.push({ node, depth });
      return [];
    }
    return [
      ...ownLines(ranked, node, depth),
      ...innerNodes(ranked, node).flatMap((child) => present(child, depth + 1)),
    ];
  };
  const lines = reading.flatMap((node) => present(node, 0));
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

const pages = new WeakMap<Page, PageObservationState>();

function stateFor(page: Page): PageObservationState {
  let state = pages.get(page);
  if (!state) {
    state = {
      generation: 0,
      minValidGeneration: 0,
      frameMinValidGeneration: new WeakMap(),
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
  vault?(
    origins: readonly string[],
    assertActive: () => Promise<void>,
    identityContext?: BrowserIdentityContext,
  ): Promise<VaultSiteInfo>;
}
let siteInfo: BrowserSiteInfo = {};
/** Set by the composition; reader receives no Page or native handle. */
export function configureBrowserSiteInfo(readers: BrowserSiteInfo): void {
  siteInfo = readers;
}

export interface ObservePageOptions {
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

/** An explicit look: always the compact snapshot, of the whole page or of the part `within` names. */
export async function observePage(
  page: Page,
  assertActive?: () => Promise<void>,
  options: ObservePageOptions = {},
): Promise<BrowserSnapshotObservation> {
  const state = stateFor(page);
  if (options.within) {
    const staleCause = await refStalenessCause(page, [options.within], options.continuity ?? 'strict');
    if (staleCause) throw new BrowserRefError('stale_ref', staleCause);
  }
  const { structure, boxed } = await takeSnapshot(page, {
    remaining: options.remaining,
    signal: options.signal,
  });
  if (options.within) await assertWithinCurrent(page, state, structure.tree, options.within);
  let { url } = structure;
  let tree = boxed;
  let site: BrowserObservationBase['site'];
  try {
    const current = new URL(page.url());
    const domain = getDomain(current.hostname, { allowPrivateDomains: true });
    const origins = new Set([current.origin]);
    for (const frame of page.frames()) {
      const origin = httpsOrigin(frame.url());
      if (origin) origins.add(origin.origin);
    }
    const originsKey = JSON.stringify([current.origin, [...origins].sort()]);
    if (current.protocol === 'https:' && domain && state.siteOriginsKey !== originsKey && siteInfo.vault) {
      site = { origin: current.origin, untrusted: true };
      const { vault: readVault } = siteInfo;
      const vault = await optionalSiteInfo<VaultSiteInfo>(
        (check) => readVault([...origins], check, options.identityContext),
        { info: { vault_status: 'vault_unavailable' }, accounts: [] },
        assertActive,
        options,
      );
      for (const { name, label } of vault.accounts) registerPageAccount(page, name, label);
      if (vault.accounts.length) {
        url = redactPageText(page, url);
        tree = redactAriaTree(page, tree);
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
      Object.assign(site, vault.info);
      site = redactPageData(page, site) as BrowserObservationBase['site'];
      if (!vault.info.vault_status) state.siteOriginsKey = originsKey;
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- Optional site metadata cannot prevent a redacted observation.
  } catch {
    /* Optional site metadata cannot prevent a redacted observation. */
  }
  const roots = ariaNodes(tree);
  state.text = presentNodes(pageOrder(roots), roots);
  const ranked = rankTree(roots, await windowSize(page));
  let snapshot: string;
  if (options.within) {
    const part = findRef(roots, options.within.ref);
    if (!part) throw new BrowserRefError('stale_ref', 'ref_not_found');
    snapshot = compactSnapshot(ranked, [part]);
  } else {
    snapshot = compactSnapshot(ranked, ranked.roots);
  }
  return {
    generation: structure.generation,
    url,
    snapshot,
    ...(site ? { site } : {}),
  };
}

/** An ancillary native snapshot replaces Playwright's ref map even if its caller later fails. */
export function invalidateBrowserRefs(page: Page): void {
  const state = stateFor(page);
  state.generation++;
  state.minValidGeneration = state.generation;
  state.scope = undefined;
  state.structure = undefined;
}

/** Clears refs and cached site metadata so the next observation emits a full snapshot. */
export function resetPageObservation(page: Page): void {
  invalidateBrowserRefs(page);
  const state = stateFor(page);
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
    return { structure, boxed, document };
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
  /** Selective vision trigger: captures a JPEG of the window only on state transitions or explicit request. */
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

const IS_VISIBLE_MODAL_FN = new Function(
  'el',
  `if (!el || typeof el.matches !== 'function') return false;
   let isModal = false;
   try {
     isModal = el.matches('[aria-modal="true"], dialog:modal');
   } catch {
     isModal = Boolean(el.getAttribute && el.getAttribute('aria-modal') === 'true');
   }
   if (!isModal) return false;
   const style = window.getComputedStyle(el);
   if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
   const r = el.getBoundingClientRect();
   return r.width > 0 && r.height > 0;`,
) as (el: unknown) => boolean;

async function detectTopmostDomModalRef(page: Page, roots: readonly AriaNode[]): Promise<AriaNode | undefined> {
  const ariaModal = findTopmostModalNode(roots);
  if (ariaModal) return ariaModal;
  const dialogs: AriaNode[] = [];
  const walk = (list: readonly AriaNode[]): void => {
    for (const node of list) {
      if (
        (node.role === 'dialog' || node.role === 'alertdialog') &&
        typeof node.ref === 'string' &&
        BROWSER_REF_PATTERN.test(node.ref)
      ) {
        dialogs.push(node);
      }
      walk(ariaNodes(node.children));
    }
  };
  walk(roots);
  if (dialogs.length === 0 || typeof page.getByRef !== 'function') return undefined;
  for (let i = dialogs.length - 1; i >= 0; i -= 1) {
    const candidate = dialogs[i]!;
    if (typeof candidate.ref !== 'string') continue;
    /* eslint-disable no-catch-all/no-catch-all -- best-effort per-dialog modal binding */
    try {
      const isVisibleModal = await page
        .getByRef(candidate.ref)
        .evaluate(IS_VISIBLE_MODAL_FN, undefined, { timeout: 250 });
      if (isVisibleModal) return candidate;
    } catch {
      // detached or non-modal candidate; continue to next dialog
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  return undefined;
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
 *  - Captures selective JPEG screenshots of the window (suppressed on tainted secret documents)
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
    const scoped = await observePage(page, assertActive, {
      ...options,
      within: { ref: modalNode.ref, generation: base.generation },
    }).catch(() => undefined);
    if (scoped) {
      modalActive = true;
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
    const documentBeforeCheck = browserDocumentIdentity(page);
    const loaderBeforeCheck = await mainDocumentLoader(page).catch(() => undefined);
    if ((await pageMayShowSecret(page)) || browserDocumentIdentity(page) !== documentBeforeCheck) {
      screenshotSuppressed = 'secret_document';
    } else if (typeof page.screenshot === 'function') {
      const rawJpeg = await page.screenshot({ type: 'jpeg', quality: 65, scale: 'css' });
      const loaderAfterCapture = await mainDocumentLoader(page).catch(() => undefined);
      if (
        browserDocumentIdentity(page) !== documentBeforeCheck ||
        loaderBeforeCheck !== loaderAfterCapture ||
        (await pageMayShowSecret(page))
      ) {
        screenshotSuppressed = 'secret_document';
      } else if (options.annotate) {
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
