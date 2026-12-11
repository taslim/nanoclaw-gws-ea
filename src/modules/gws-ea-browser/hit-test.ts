import type { CDPSession, ElementHandle, Page } from 'playwright-core';

import { isRecord } from '../../gws-ea/validation.js';
import { EXACT_NODE_HANDOFF_SOURCE, isolationSelector } from './authentication-submit.js';
import {
  bounded,
  installReaders,
  withHandedElement,
  withinAllowance,
  withTargetSessions,
  type HostedFrame,
  type IsolatedReader,
} from './page-targets.js';

/** A box as the aria snapshot gives one: the element's client rect, each part rounded. */
export interface ScreenBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function boxKey(box: ScreenBox): string {
  return `${box.x},${box.y},${box.width},${box.height}`;
}

/** A frame of the page, placed in its parent. */
export interface ScreenFrame {
  readonly id: string;
  readonly parentId?: string;
  /** Its document's origin; absent when its address has none. */
  readonly origin?: string;
  /** Its iframe's box in the parent frame. */
  readonly ownerBox?: ScreenBox;
  /**
   * Where its content starts in the parent frame, which places its own boxes on the parent's; absent when a
   * transform on its iframe or around it turns, flips, scales or skews it.
   */
  readonly contentOrigin?: { readonly x: number; readonly y: number };
}

/** One part of the page that is on top of the screen: an element that stacks above the page, in one frame. */
export interface ScreenLayer {
  readonly frameId: string;
  /** The boxes of the element and of everything inside it, as `boxKey` writes them. */
  readonly boxes: ReadonlySet<string>;
}

export interface ScreenRead {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly mainFrameId: string;
  readonly frames: ReadonlyMap<string, ScreenFrame>;
  /** What is on top, the screen centre's first and an inner part before the part that holds it. */
  readonly layers: readonly ScreenLayer[];
}

/** The screen centre, then a 4×4 grid; a part on top at the centre or at a quarter of the grid is on top. */
const SAMPLES: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  ...[0.125, 0.375, 0.625, 0.875].flatMap((y) =>
    [0.125, 0.375, 0.625, 0.875].map((x): readonly [number, number] => [x, y]),
  ),
];
const GRID_QUARTER = 4;
/** A part holding more boxes than this is most of the page, not something on top of it. */
const MAX_LAYER_BOXES = 4_000;
/** The most elements read for one part's boxes, so hidden or stacked ones cannot hold the page up. */
const MAX_LAYER_ELEMENTS = 20_000;

/**
 * What both isolated-world readers share, so page script cannot answer for either. A point lands on the element
 * the browser would hit there, through open shadow roots. An element stacks above the page when it is a modal
 * dialog, an open popover, a full-screen element, or a fixed, sticky or stacked absolute one. Boxes are rounded as
 * the aria snapshot rounds them, so each element's matches its aria node's.
 */
const SCREEN_HELPERS = String.raw`
  const rounded = (rect) => ({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
  const parentOf = (element) =>
    element.assignedSlot || element.parentElement || (element.parentNode instanceof ShadowRoot ? element.parentNode.host : null);
  const hit = (x, y) => {
    let element = document.elementFromPoint(x, y);
    while (element && element.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  };
  const matches = (element, selector) => {
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  };
  const stacks = (element) => {
    if (element === document.body || element === document.documentElement) return false;
    if (matches(element, ':modal') || matches(element, ':popover-open') || matches(element, ':fullscreen')) return true;
    const style = getComputedStyle(element);
    return (
      style.position === 'fixed' ||
      style.position === 'sticky' ||
      (style.position === 'absolute' && style.zIndex !== 'auto')
    );
  };
  // Chrome gives a rotate property's angle last, in degrees, and a scale property's factors as numbers.
  const turns = (rotate) => Boolean(rotate) && rotate !== 'none' && parseFloat(rotate.split(' ').at(-1)) % 360 !== 0;
  const resizes = (scale) =>
    Boolean(scale) && scale !== 'none' && scale.split(' ').some((factor) => parseFloat(factor) !== 1);
  // Whether nothing but offsets places an element on the screen: no transform on it or around it turns, flips,
  // scales or skews it.
  const offsetOnly = (element) => {
    for (let current = element; current; current = parentOf(current)) {
      const style = getComputedStyle(current);
      if (turns(style.rotate) || resizes(style.scale)) return false;
      if (style.transform && style.transform !== 'none') {
        const matrix = new DOMMatrixReadOnly(style.transform);
        if (!matrix.is2D || matrix.a !== 1 || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== 1) return false;
      }
    }
    return true;
  };
  // Where an iframe's document starts in this frame's viewport; null when anything but an offset sits between the
  // two documents, as an offset alone cannot then carry a point from one to the other.
  const contentOf = (owner) => {
    const rect = owner.getBoundingClientRect();
    if (Math.abs(rect.width - owner.offsetWidth) > 1 || Math.abs(rect.height - owner.offsetHeight) > 1) return null;
    if (!offsetOnly(owner)) return null;
    const style = getComputedStyle(owner);
    return {
      x: rect.left + owner.clientLeft + (parseFloat(style.paddingLeft) || 0),
      y: rect.top + owner.clientTop + (parseFloat(style.paddingTop) || 0),
    };
  };
`;

/** The screen reader: the part each point is in is its nearest ancestor that stacks above the page. */
const READER_SOURCE = String.raw`(() => {
  ${SCREEN_HELPERS}
  const layerOf = (element) => {
    for (let current = element; current; current = parentOf(current)) if (stacks(current)) return current;
    return null;
  };
  const boxesOf = (layer, limits) => {
    const boxes = new Set();
    const pending = [layer];
    let seen = 1;
    while (pending.length) {
      const element = pending.pop();
      const box = rounded(element.getBoundingClientRect());
      if (box.width > 0 && box.height > 0) boxes.add(box.x + ',' + box.y + ',' + box.width + ',' + box.height);
      if (boxes.size > limits.boxes) return null;
      const shadow = element.shadowRoot ? element.shadowRoot.children : [];
      seen += element.children.length + shadow.length;
      if (seen > limits.elements) return null;
      for (const child of element.children) pending.push(child);
      for (const child of shadow) pending.push(child);
    }
    return [...boxes];
  };
  return {
    read(points, fractional, limits, owners) {
      const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
      const layers = [];
      const indexes = new Map();
      const layerIndex = (layer) => {
        if (!indexes.has(layer)) {
          indexes.set(layer, layers.length);
          layers.push(boxesOf(layer, limits));
        }
        return indexes.get(layer);
      };
      const placed = owners.map((owner) => ({ box: rounded(owner.getBoundingClientRect()), content: contentOf(owner) }));
      const hits = points.map(([px, py]) => {
        const x = fractional ? px * viewport.width : px;
        const y = fractional ? py * viewport.height : py;
        const element = hit(x, y);
        if (!element) return { owner: -1, layer: -1 };
        const layer = layerOf(element);
        return { owner: owners.indexOf(element), layer: layer ? layerIndex(layer) : -1 };
      });
      return { viewport, owners: placed, hits, layers };
    },
  };
})()`;

const READER: IsolatedReader = { world: 'gws-ea-screen', global: '__gwsEaScreen', source: READER_SOURCE };

interface FrameRead {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly owners: ReadonlyArray<{
    readonly box: ScreenBox;
    readonly content?: { readonly x: number; readonly y: number };
  }>;
  readonly hits: ReadonlyArray<{ readonly owner: number; readonly layer: number }>;
  readonly layers: ReadonlyArray<readonly string[] | null>;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export function parseBox(value: unknown): ScreenBox | undefined {
  return isRecord(value) && finite(value.x) && finite(value.y) && finite(value.width) && finite(value.height)
    ? { x: value.x, y: value.y, width: value.width, height: value.height }
    : undefined;
}
function parsePoint(value: unknown): { x: number; y: number } | undefined {
  return isRecord(value) && finite(value.x) && finite(value.y) ? { x: value.x, y: value.y } : undefined;
}

function parseFrameRead(value: unknown, owners: number, points: number): FrameRead | undefined {
  if (!isRecord(value) || !Array.isArray(value.owners) || !Array.isArray(value.hits) || !Array.isArray(value.layers))
    return undefined;
  const viewport = isRecord(value.viewport) ? value.viewport : undefined;
  if (!viewport || !finite(viewport.width) || !finite(viewport.height)) return undefined;
  if (value.owners.length !== owners || value.hits.length !== points) return undefined;
  const placed: Array<FrameRead['owners'][number]> = [];
  for (const owner of value.owners as unknown[]) {
    if (!isRecord(owner)) return undefined;
    const box = parseBox(owner.box);
    const content = owner.content === null ? null : parsePoint(owner.content);
    if (!box || content === undefined) return undefined;
    placed.push({ box, ...(content ? { content } : {}) });
  }
  const layers: Array<readonly string[] | null> = [];
  for (const layer of value.layers as unknown[]) {
    if (layer === null) layers.push(null);
    else if (Array.isArray(layer) && layer.every((box) => typeof box === 'string')) layers.push(layer as string[]);
    else return undefined;
  }
  const hits: Array<FrameRead['hits'][number]> = [];
  for (const hit of value.hits as unknown[]) {
    if (
      !isRecord(hit) ||
      !Number.isInteger(hit.owner) ||
      !Number.isInteger(hit.layer) ||
      Number(hit.owner) >= owners ||
      Number(hit.layer) >= layers.length
    )
      return undefined;
    hits.push({ owner: Number(hit.owner), layer: Number(hit.layer) });
  }
  return { viewport: { width: viewport.width, height: viewport.height }, owners: placed, hits, layers };
}

function originOf(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : undefined;
}

/** Each child frame's iframe, as an object in its parent's reader world; a frame gone meanwhile is left out. */
async function frameOwners(
  parent: HostedFrame,
  children: readonly HostedFrame[],
  signal: AbortSignal,
): Promise<Array<{ child: HostedFrame; objectId: string }>> {
  const owners = await Promise.all(
    children.map(async (child) => {
      try {
        signal.throwIfAborted();
        const { backendNodeId } = await bounded(parent.session.send('DOM.getFrameOwner', { frameId: child.id }));
        signal.throwIfAborted();
        const { object } = await bounded(
          parent.session.send('DOM.resolveNode', { backendNodeId, executionContextId: parent.context }),
        );
        return object.objectId ? { child, objectId: object.objectId } : undefined;
      } catch (error) {
        if (signal.aborted) throw error;
        // A frame whose iframe cannot be found is left unread, never fails the look.
        return undefined;
      }
    }),
  );
  return owners.filter((owner) => owner !== undefined);
}

async function readFrame(
  frame: HostedFrame,
  points: readonly (readonly [number, number])[],
  fractional: boolean,
  owners: readonly { objectId: string }[],
  signal: AbortSignal,
): Promise<FrameRead | undefined> {
  signal.throwIfAborted();
  const answer = await bounded(
    frame.session.send('Runtime.callFunctionOn', {
      executionContextId: frame.context,
      functionDeclaration: `function (points, fractional, limits, ...owners) { return globalThis.${READER.global}.read(points, fractional, limits, owners); }`,
      arguments: [
        { value: points },
        { value: fractional },
        { value: { boxes: MAX_LAYER_BOXES, elements: MAX_LAYER_ELEMENTS } },
        ...owners.map(({ objectId }) => ({ objectId })),
      ],
      returnByValue: true,
    }),
  );
  return answer.exceptionDetails ? undefined : parseFrameRead(answer.result.value, owners.length, points.length);
}

interface Placed {
  readonly sample: number;
  readonly point: readonly [number, number];
}

async function readThroughFrames(sessions: Iterable<CDPSession>, signal: AbortSignal): Promise<ScreenRead | undefined> {
  const { main, frames } = await installReaders(
    sessions,
    READER,
    { unreadTree: true, unreadFrame: () => true },
    signal,
  );
  const top = main && frames.get(main.id);
  if (!top) return undefined;
  const children = new Map<string, HostedFrame[]>();
  for (const frame of frames.values())
    if (frame.parentId) children.set(frame.parentId, [...(children.get(frame.parentId) ?? []), frame]);
  const placed = new Map<string, ScreenFrame>([
    [top.id, { id: top.id, ...(originOf(top.url) ? { origin: originOf(top.url) } : {}) }],
  ]);
  // Each sample's parts on top, outermost frame first.
  const paths: string[][] = SAMPLES.map(() => []);
  const boxes = new Map<string, ReadonlySet<string> | undefined>();
  let viewport: ScreenRead['viewport'] | undefined;
  let level: Array<{ frame: HostedFrame; points: Placed[] }> = [
    { frame: top, points: SAMPLES.map((point, sample) => ({ sample, point })) },
  ];
  while (level.length) {
    const next = await Promise.all(
      level.map(async ({ frame, points }) => {
        const owners = await frameOwners(frame, children.get(frame.id) ?? [], signal);
        const isTop = frame === top;
        const read = await readFrame(
          frame,
          points.map(({ point }) => point),
          isTop,
          owners,
          signal,
        );
        if (!read) return [];
        if (isTop) viewport = read.viewport;
        const routed = new Map<HostedFrame, Placed[]>(owners.map(({ child }) => [child, []]));
        owners.forEach(({ child }, index) => {
          const origin = originOf(child.url);
          const { box, content } = read.owners[index];
          placed.set(child.id, {
            id: child.id,
            parentId: frame.id,
            ...(origin ? { origin } : {}),
            ownerBox: box,
            ...(content ? { contentOrigin: content } : {}),
          });
        });
        read.hits.forEach((hit, index) => {
          const { sample, point } = points[index];
          if (hit.layer >= 0) {
            const id = `${frame.id}#${hit.layer}`;
            const layer = read.layers[hit.layer];
            if (!boxes.has(id)) boxes.set(id, layer ? new Set(layer) : undefined);
            paths[sample].push(id);
          }
          const content = hit.owner >= 0 ? read.owners[hit.owner].content : undefined;
          if (content) {
            const { child } = owners[hit.owner];
            const { x, y } = content;
            routed.get(child)?.push({
              sample,
              point: isTop
                ? [point[0] * read.viewport.width - x, point[1] * read.viewport.height - y]
                : [point[0] - x, point[1] - y],
            });
          }
        });
        return [...routed].map(([child, childPoints]) => ({ frame: child, points: childPoints }));
      }),
    );
    level = next.flat();
  }
  if (!viewport) return undefined;
  return { viewport, mainFrameId: top.id, frames: placed, layers: winningLayers(paths, boxes) };
}

/** The parts on top: the centre's, inner first, then each other part a quarter of the grid lands in. */
function winningLayers(
  paths: readonly (readonly string[])[],
  boxes: ReadonlyMap<string, ReadonlySet<string> | undefined>,
): ScreenLayer[] {
  const counts = new Map<string, number>();
  for (const path of paths.slice(1)) {
    const innermost = path.at(-1);
    if (innermost) counts.set(innermost, (counts.get(innermost) ?? 0) + 1);
  }
  const depth = (id: string): number => Math.min(...paths.map((path) => path.indexOf(id)).filter((at) => at >= 0));
  const centre = paths[0];
  const winners = new Set<string>();
  const centreInnermost = centre.at(-1);
  if (centreInnermost) winners.add(centreInnermost);
  for (const [id, count] of counts) if (count >= GRID_QUARTER) winners.add(id);
  const ranked = [
    ...[...centre].reverse().filter((id) => winners.has(id)),
    ...[...winners]
      .filter((id) => !centre.includes(id))
      .sort((left, right) => depth(right) - depth(left) || (counts.get(right) ?? 0) - (counts.get(left) ?? 0)),
  ];
  return ranked.flatMap((id) => {
    const layerBoxes = boxes.get(id);
    return layerBoxes ? [{ frameId: id.slice(0, id.lastIndexOf('#')), boxes: layerBoxes }] : [];
  });
}

/**
 * What is on top of the screen, read within `allowanceMs` unless `signal` aborts first; undefined whenever it
 * cannot be read in time.
 */
export async function readScreen(
  page: Page,
  allowanceMs: number,
  signal?: AbortSignal,
): Promise<ScreenRead | undefined> {
  try {
    if (allowanceMs <= 0 || signal?.aborted || page.isClosed()) return undefined;
    return await withinAllowance(allowanceMs, signal, (scope) =>
      withTargetSessions(
        page,
        () => true,
        (sessions) => readThroughFrames(sessions.values(), scope),
        scope,
      ),
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- an optional read: the look ranks by visible boxes instead
  } catch {
    return undefined;
  }
}

/** Where a click on a covered control lands instead, in the frame that holds the cover. */
export interface CoverMark {
  readonly frameId: string;
  /** The boxes from the element hit up to the outermost one around it that does not also hold the control. */
  readonly chain: readonly ScreenBox[];
  /** The chain's outermost element that stacks above the page, or -1 when none does. */
  readonly part: number;
}

type ControlState = 'target_detached' | 'target_disabled' | 'target_hidden';

/** Why a click was held back, read after it was: the control's own state, or what lies over it. */
export type CoverDiagnosis =
  | { readonly cause: ControlState }
  | { readonly cause: 'target_covered'; readonly cover?: CoverMark }
  /** The click's point reaches the control through every frame: something else held the click back. */
  | { readonly cause: 'uncovered' };

/**
 * The cover reader: the handed control's state and the point a click on it lands, then that point through each
 * frame above it. A cover is the element hit and the elements around it, up to the first that also holds what
 * the click aimed at.
 */
const COVER_SOURCE = String.raw`(() => {
  ${SCREEN_HELPERS}
  ${EXACT_NODE_HANDOFF_SOURCE}
  const slots = new Map();
  const holds = (ancestor, node) => {
    for (let current = node; current; current = parentOf(current)) if (current === ancestor) return true;
    return false;
  };
  const disabled = (node) => {
    if (matches(node, ':disabled')) return true;
    for (let current = node; current; current = parentOf(current))
      if ((current.getAttribute('aria-disabled') || '').trim().toLowerCase() === 'true') return true;
    return false;
  };
  const coverOf = (element, aimed) => {
    const chain = [];
    let part = -1;
    for (let current = element; current && !holds(current, aimed); current = parentOf(current)) {
      if (current === document.body || current === document.documentElement) break;
      if (stacks(current)) part = chain.length;
      chain.push(rounded(current.getBoundingClientRect()));
    }
    return { chain, part };
  };
  const landing = (x, y, aimed, reached) => {
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    if (!(x >= 0 && y >= 0 && x < width && y < height)) return { cause: 'target_hidden' };
    const element = hit(x, y);
    if (element && reached(element)) return { cause: 'uncovered', point: { x, y } };
    return { cause: 'target_covered', cover: element ? coverOf(element, aimed) : null };
  };
  return {
    arm(eventName) {
      const accept = exactNodeFilter();
      const slot = { count: 0, node: null, roots: exactNodeRoots() };
      slot.listener = (event) => {
        if (!accept(event)) return;
        slot.count++;
        slot.node = slot.count === 1 ? event.target : null;
      };
      for (const root of slot.roots) root.addEventListener(eventName, slot.listener, true);
      slots.set(eventName, slot);
      return true;
    },
    received(eventName) {
      return slots.has(eventName) ? slots.get(eventName).count : 0;
    },
    disarm(eventName) {
      const slot = slots.get(eventName);
      if (slot) for (const root of slot.roots) root.removeEventListener(eventName, slot.listener, true);
      return slots.delete(eventName);
    },
    control(eventName, position) {
      const slot = slots.get(eventName);
      const node = slot && slot.count === 1 ? slot.node : null;
      if (!node || !node.isConnected) return { cause: 'target_detached' };
      if (disabled(node)) return { cause: 'target_disabled' };
      const box = node.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0) || !node.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }))
        return { cause: 'target_hidden' };
      // Playwright places a click's position past the border's whole pixels, and with none clicks the middle of
      // what of the control the viewport shows.
      const style = getComputedStyle(node);
      const shown = (start, end, size) => {
        const from = Math.max(start, 0);
        const to = Math.min(end, size);
        return to > from ? (from + to) / 2 : (start + end) / 2;
      };
      const x = position
        ? box.left + (parseInt(style.borderLeftWidth, 10) || 0) + position.x
        : shown(box.left, box.right, document.documentElement.clientWidth);
      const y = position
        ? box.top + (parseInt(style.borderTopWidth, 10) || 0) + position.y
        : shown(box.top, box.bottom, document.documentElement.clientHeight);
      return landing(x, y, node, (element) => holds(node, element));
    },
    above(point, owner) {
      const content = contentOf(owner);
      if (!content) return null;
      return landing(content.x + point.x, content.y + point.y, owner, (element) => element === owner);
    },
  };
})()`;

const COVER_READER: IsolatedReader = { world: 'gws-ea-cover', global: '__gwsEaCover', source: COVER_SOURCE };

type Landing =
  | { readonly cause: ControlState }
  | { readonly cause: 'target_covered'; readonly cover?: Omit<CoverMark, 'frameId'> }
  | { readonly cause: 'uncovered'; readonly point: { readonly x: number; readonly y: number } };

function parseLanding(value: unknown): Landing | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.cause) {
    case 'target_detached':
    case 'target_disabled':
    case 'target_hidden':
      return { cause: value.cause };
    case 'uncovered': {
      const point = parsePoint(value.point);
      return point ? { cause: 'uncovered', point } : undefined;
    }
    case 'target_covered': {
      if (value.cover === null) return { cause: 'target_covered' };
      const cover = isRecord(value.cover) ? value.cover : undefined;
      if (!cover || !Array.isArray(cover.chain) || !Number.isInteger(cover.part)) return undefined;
      const chain = (cover.chain as unknown[]).map(parseBox);
      const part = Number(cover.part);
      if (!chain.every((box) => box !== undefined) || part < -1 || part >= chain.length) return undefined;
      return { cause: 'target_covered', cover: { chain, part } };
    }
    default:
      return undefined;
  }
}

async function landAbove(
  frame: HostedFrame,
  point: { readonly x: number; readonly y: number },
  ownerId: string,
  signal: AbortSignal,
): Promise<Landing | undefined> {
  signal.throwIfAborted();
  const answer = await bounded(
    frame.session.send('Runtime.callFunctionOn', {
      executionContextId: frame.context,
      functionDeclaration: `function (point, owner) { return globalThis.${COVER_READER.global}.above(point, owner); }`,
      arguments: [{ value: point }, { objectId: ownerId }],
      returnByValue: true,
    }),
  );
  return answer.exceptionDetails ? undefined : parseLanding(answer.result.value);
}

async function diagnoseNow(
  page: Page,
  element: ElementHandle,
  position: { readonly x: number; readonly y: number } | undefined,
  signal: AbortSignal,
): Promise<CoverDiagnosis | undefined> {
  const selector = isolationSelector(page.context());
  const frame = await element.ownerFrame();
  if (!selector || !frame || frame.page() !== page) return undefined;
  const selectorName = await selector;
  // A frame left unread fails the walk only if the control or a frame above it is in it.
  return withTargetSessions(
    page,
    () => true,
    async (sessions) => {
      const { frames } = await installReaders(
        sessions.values(),
        COVER_READER,
        { unreadTree: true, unreadFrame: () => true },
        signal,
      );
      // Each request checks the stop before it goes, so the handoff's listeners are taken down before the sessions go.
      return await withHandedElement(
        element,
        frame,
        sessions,
        frames,
        { selectorName, global: COVER_READER.global, unavailable: () => new Error('No one frame holds the control') },
        async ({ hosted, eventName, call }) => {
          const answer = await call(
            hosted,
            `control(${JSON.stringify(eventName)}, ${JSON.stringify(position ?? null)})`,
          );
          let landing = answer.exceptionDetails ? undefined : parseLanding(answer.result.value);
          let current = hosted;
          // A frame's document paints inside its iframe, so whatever the parent paints over that iframe covers it.
          while (landing?.cause === 'uncovered' && current.parentId) {
            const parent = frames.get(current.parentId);
            const owner = parent && (await frameOwners(parent, [current], signal))[0];
            if (!parent || !owner) return undefined;
            landing = await landAbove(parent, landing.point, owner.objectId, signal);
            current = parent;
          }
          if (!landing) return undefined;
          if (landing.cause === 'uncovered') return { cause: 'uncovered' };
          if (landing.cause !== 'target_covered') return { cause: landing.cause };
          return landing.cover
            ? { cause: 'target_covered', cover: { frameId: current.id, ...landing.cover } }
            : { cause: 'target_covered' };
        },
        signal,
      );
    },
    signal,
  );
}

/**
 * Why a click on `element` at `position` (Playwright's, from its padding box; its centre when absent) was held
 * back, read in isolated worlds from its frame up through every frame above it, within `allowanceMs`. Undefined
 * whenever it cannot be read in time.
 */
export async function diagnoseCover(
  page: Page,
  element: ElementHandle,
  position: { readonly x: number; readonly y: number } | undefined,
  allowanceMs: number,
  signal?: AbortSignal,
): Promise<CoverDiagnosis | undefined> {
  try {
    if (allowanceMs <= 0 || signal?.aborted || page.isClosed()) return undefined;
    return await withinAllowance(allowanceMs, signal, (scope) => diagnoseNow(page, element, position, scope));
    // eslint-disable-next-line no-catch-all/no-catch-all -- an optional read: the click answers its own cause instead
  } catch {
    return undefined;
  }
}
