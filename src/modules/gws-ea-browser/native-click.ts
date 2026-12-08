import { errors, type ElementHandle, type Page } from 'playwright-core';

import { readPageControlFacts, withVerifiedLabelClick, type VerifiedLabelClickOutcome } from './control-facts.js';
import { classifyControlFacts } from './control-policy.js';

export type NativeClickActionabilityCause =
  'target_covered' | 'target_hidden' | 'target_disabled' | 'target_detached' | 'actionability_timeout';

/**
 * Typed non-forced click actionability stop carrying a closed-enum cause derived strictly from structured DOM probes
 * (never by parsing raw Playwright error strings). Extends `errors.TimeoutError` so existing timeout callers retain
 * identical semantics.
 */
export class NativeClickActionabilityError extends errors.TimeoutError {
  readonly reason = 'not_actionable' as const;
  constructor(readonly cause: NativeClickActionabilityCause) {
    super(cause);
  }
}

export interface NativeClickOptions {
  readonly timeout: number;
  readonly noWaitAfter?: true;
  readonly signal?: AbortSignal;
  /** When supplied, allows isolated-world verified `<label>` redirect for covered/hidden checkbox/radio inputs. */
  readonly page?: Page;
}

type ClickProbeResult =
  | { readonly kind: 'center' }
  | { readonly kind: 'position'; readonly x: number; readonly y: number }
  | { readonly kind: 'interactive_child_only' }
  | { readonly kind: 'covered'; readonly mayHaveLabel?: boolean }
  | { readonly kind: 'not_visible'; readonly mayHaveLabel?: boolean }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'detached' };

interface DomRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface DomNodeLike {
  readonly assignedSlot?: DomElementLike | null;
  readonly parentNode: DomNodeLike | null;
  readonly host?: DomNodeLike | null;
}

interface DomShadowRootLike extends DomNodeLike {
  elementFromPoint(x: number, y: number): DomElementLike | null;
}

interface DomStyleLike {
  readonly borderLeftWidth?: string;
  readonly borderTopWidth?: string;
  readonly borderRightWidth?: string;
  readonly borderBottomWidth?: string;
}

interface DomElementLike extends DomNodeLike {
  readonly isConnected: boolean;
  readonly tagName: string;
  readonly shadowRoot: DomShadowRootLike | null;
  readonly control?: DomElementLike | null;
  readonly ownerDocument: {
    readonly documentElement?: { readonly clientWidth: number; readonly clientHeight: number } | null;
    readonly defaultView?: {
      readonly innerWidth: number;
      readonly innerHeight: number;
      getComputedStyle?(el: DomElementLike): DomStyleLike;
    } | null;
    elementFromPoint(x: number, y: number): DomElementLike | null;
  } | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches?(selector: string): boolean;
  getBoundingClientRect(): DomRectLike;
  getClientRects(): ArrayLike<DomRectLike>;
  scrollIntoView?(options?: {
    block?: 'start' | 'center' | 'end' | 'nearest';
    inline?: 'start' | 'center' | 'end' | 'nearest';
    behavior?: 'instant' | 'auto' | 'smooth';
  }): void;
}

const COVERED_POLL_MS = 100;

/**
 * Fallback scroll alignments tried when nearest-edge `scrollIntoViewIfNeeded` leaves a target covered
 * (for example, pinned beneath a fixed header or sticky footer), mirroring Playwright's pointer retry.
 */
const RETRY_SCROLL_ALIGNMENTS: ReadonlyArray<{
  readonly block: 'center' | 'end' | 'start';
  readonly inline: 'center' | 'end' | 'start';
}> = [
  { block: 'center', inline: 'center' },
  { block: 'end', inline: 'end' },
  { block: 'start', inline: 'start' },
];

/**
 * Interior sample fractions for finding an uncovered hit-point when the geometric center of a control is
 * intercepted (for example, a React Aria 1×1 visually-hidden input centered over a stretched button, or a
 * stretched card link partially covered by a sibling media carousel). Cardinal offsets come first so a
 * centered 1×1 cover resolves on the first sample.
 */
const BOX_SAMPLE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0.25, 0.5],
  [0.75, 0.5],
  [0.5, 0.25],
  [0.5, 0.75],
  [0.15, 0.5],
  [0.85, 0.5],
  [0.5, 0.15],
  [0.5, 0.85],
  [0.25, 0.75],
  [0.75, 0.75],
  [0.25, 0.25],
  [0.75, 0.25],
  [0.1, 0.85],
  [0.9, 0.85],
  [0.1, 0.15],
  [0.9, 0.15],
  [0.5, 0.92],
  [0.5, 0.08],
  [0.08, 0.5],
  [0.92, 0.5],
];

const CLIENT_RECT_SAMPLE_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  [0.2, 0.5],
  [0.8, 0.5],
];

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clickOptions(
  options: NativeClickOptions,
  timeout: number,
  position?: { readonly x: number; readonly y: number },
): { timeout: number; noWaitAfter?: true; position?: { x: number; y: number } } {
  return {
    timeout: Math.max(1, Math.floor(timeout)),
    ...(options.noWaitAfter ? { noWaitAfter: true } : {}),
    ...(position ? { position: { x: position.x, y: position.y } } : {}),
  };
}

function isValidPosition(
  value: ClickProbeResult,
): value is { readonly kind: 'position'; readonly x: number; readonly y: number } {
  return (
    value.kind === 'position' && Number.isFinite(value.x) && Number.isFinite(value.y) && value.x > 0 && value.y > 0
  );
}

function probeToCause(
  probe: ClickProbeResult | undefined,
  fallback: NativeClickActionabilityCause,
): NativeClickActionabilityCause {
  switch (probe?.kind) {
    case 'detached':
      return 'target_detached';
    case 'disabled':
      return 'target_disabled';
    case 'covered':
      return 'target_covered';
    case 'not_visible':
      return 'target_hidden';
    default:
      return fallback;
  }
}

/**
 * Probes `element` in its own frame for a visible, uncovered hit-point where real browser hit-testing
 * lands on `element` or a non-interactive descendant of `element`. Returns a padding-box relative hint
 * matching Playwright's `click({ position })` origin; Playwright's own non-forced click independently
 * verifies visibility, enabled state, stability, and the real Blink hit-target before dispatching any event.
 */
async function probeClickablePoint(
  element: ElementHandle,
  scrollAlignment?: { readonly block: 'center' | 'end' | 'start'; readonly inline: 'center' | 'end' | 'start' },
): Promise<ClickProbeResult> {
  const result = await element.evaluate(
    (node, args) => {
      const el = node as unknown as DomElementLike;
      if (!el || !el.isConnected) return { kind: 'detached' } as const;
      const inputType = (el.getAttribute('type') ?? '').toLowerCase();
      const mayHaveLabel = el.tagName === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio');
      const isDisabled = (target: DomElementLike): boolean => {
        if (typeof target.matches === 'function' && target.matches(':disabled')) return true;
        if (target.hasAttribute('disabled')) return true;
        let current: DomNodeLike | null = target;
        while (current) {
          const asEl = current as Partial<DomElementLike>;
          if (typeof asEl.getAttribute === 'function') {
            const aria = asEl.getAttribute('aria-disabled');
            if (aria && aria.trim().toLowerCase() === 'true') return true;
          }
          current = current.assignedSlot ?? current.parentNode ?? current.host ?? null;
        }
        return false;
      };
      if (isDisabled(el)) return { kind: 'disabled' } as const;
      if (args.scrollAlignment && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ ...args.scrollAlignment, behavior: 'instant' });
      }
      const doc = el.ownerDocument;
      if (!doc || typeof doc.elementFromPoint !== 'function') return { kind: 'not_visible', mayHaveLabel } as const;
      const box = el.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0)) return { kind: 'not_visible', mayHaveLabel } as const;
      const vw = doc.documentElement?.clientWidth || doc.defaultView?.innerWidth || 0;
      const vh = doc.documentElement?.clientHeight || doc.defaultView?.innerHeight || 0;
      if (!(vw > 0 && vh > 0)) return { kind: 'not_visible', mayHaveLabel } as const;

      // Playwright adds parseInt(borderLeftWidth, 10) and parseInt(borderTopWidth, 10) to `position`.
      // Use those exact border offsets when converting viewport coordinates into `position`, and use
      // exact computed border widths to check that the adjusted point stays strictly inside the padding box.
      const style = doc.defaultView?.getComputedStyle?.(el);
      const pwBorderLeft = parseInt(style?.borderLeftWidth ?? '', 10) || 0;
      const pwBorderTop = parseInt(style?.borderTopWidth ?? '', 10) || 0;
      const borderLeft = parseFloat(style?.borderLeftWidth ?? '') || 0;
      const borderTop = parseFloat(style?.borderTopWidth ?? '') || 0;
      const borderRight = parseFloat(style?.borderRightWidth ?? '') || 0;
      const borderBottom = parseFloat(style?.borderBottomWidth ?? '') || 0;
      const paddingRect: DomRectLike = {
        left: box.left + borderLeft,
        top: box.top + borderTop,
        right: box.right - borderRight,
        bottom: box.bottom - borderBottom,
        width: box.width - borderLeft - borderRight,
        height: box.height - borderTop - borderBottom,
      };

      const interactiveRole =
        /^(?:button|link|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|combobox|textbox|searchbox|slider|spinbutton)$/iu;

      const isInteractiveChild = (target: DomElementLike, candidate: DomElementLike): boolean => {
        if (target.tagName === 'LABEL' && target.control === candidate) return false;
        const tag = candidate.tagName;
        if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
        if (tag === 'A' && candidate.hasAttribute('href')) return true;
        if (tag === 'INPUT' && (candidate.getAttribute('type') ?? '').toLowerCase() !== 'hidden') return true;
        const role = candidate.getAttribute('role');
        if (role && interactiveRole.test(role.trim())) return true;
        if (candidate.hasAttribute('contenteditable')) {
          const editable = (candidate.getAttribute('contenteditable') ?? '').toLowerCase();
          if (editable !== 'false') return true;
        }
        return false;
      };

      const elementFromPointDeep = (x: number, y: number): DomElementLike | null => {
        let hit = doc.elementFromPoint(x, y);
        while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      };

      const classifyHit = (hit: DomElementLike | null): 'self' | 'interactive_child' | 'other' => {
        let current: DomNodeLike | null = hit;
        let sawInteractive = false;
        while (current) {
          if (current === el) return sawInteractive ? 'interactive_child' : 'self';
          const asEl = current as Partial<DomElementLike>;
          if (typeof asEl.tagName === 'string' && isInteractiveChild(el, asEl as DomElementLike)) {
            sawInteractive = true;
          }
          current = current.assignedSlot ?? current.parentNode ?? current.host ?? null;
        }
        return 'other';
      };

      const checkCenter = (): 'self' | 'interactive_child' | 'other' => {
        const vx = box.left + box.width / 2;
        const vy = box.top + box.height / 2;
        if (vx < 0 || vy < 0 || vx >= vw || vy >= vh) return 'other';
        return classifyHit(elementFromPointDeep(vx, vy));
      };

      const checkPositionPoint = (
        vx: number,
        vy: number,
      ): { status: 'self' | 'interactive_child' | 'other'; x: number; y: number } => {
        if (vx < 0 || vy < 0 || vx >= vw || vy >= vh) return { status: 'other', x: -1, y: -1 };
        if (!(vx > paddingRect.left && vx < paddingRect.right && vy > paddingRect.top && vy < paddingRect.bottom)) {
          return { status: 'other', x: -1, y: -1 };
        }
        const x = vx - box.left - pwBorderLeft;
        const y = vy - box.top - pwBorderTop;
        if (!(x > 0 && x < paddingRect.width && y > 0 && y < paddingRect.height)) {
          return { status: 'other', x: -1, y: -1 };
        }
        return { status: classifyHit(elementFromPointDeep(vx, vy)), x, y };
      };

      const centerStatus = checkCenter();
      if (centerStatus === 'self') return { kind: 'center' } as const;
      let sawInteractiveChild = centerStatus === 'interactive_child';

      const sampleRect = (
        rect: DomRectLike,
        points: ReadonlyArray<readonly [number, number]>,
      ): { readonly kind: 'position'; readonly x: number; readonly y: number } | undefined => {
        const left = Math.max(rect.left, paddingRect.left, 0);
        const top = Math.max(rect.top, paddingRect.top, 0);
        const right = Math.min(rect.right, paddingRect.right, vw);
        const bottom = Math.min(rect.bottom, paddingRect.bottom, vh);
        const width = right - left;
        const height = bottom - top;
        if (!(width > 0 && height > 0)) return undefined;
        for (const [fx, fy] of points) {
          const hit = checkPositionPoint(left + width * fx, top + height * fy);
          if (hit.status === 'self') return { kind: 'position', x: hit.x, y: hit.y } as const;
          if (hit.status === 'interactive_child') sawInteractiveChild = true;
        }
        return undefined;
      };

      if (paddingRect.width > 0 && paddingRect.height > 0) {
        const boxHit = sampleRect(paddingRect, args.boxPoints);
        if (boxHit) return boxHit;

        const rects = el.getClientRects();
        if (rects.length > 1) {
          for (let index = 0; index < rects.length; index++) {
            const rectHit = sampleRect(rects[index], args.rectPoints);
            if (rectHit) return rectHit;
          }
        }
      }

      return sawInteractiveChild
        ? ({ kind: 'interactive_child_only' } as const)
        : ({ kind: 'covered', mayHaveLabel } as const);
    },
    { boxPoints: BOX_SAMPLE_POINTS, rectPoints: CLIENT_RECT_SAMPLE_POINTS, scrollAlignment },
  );
  return result;
}

/**
 * A genuine, non-forced native click on `element`. When the geometric center is uncovered it delegates directly
 * to Playwright's default `element.click(...)`. When only the center is intercepted by a sibling element
 * (such as a visually-hidden 1×1 input or a card's media carousel) while another region of `element` is
 * uncovered, it resolves an uncovered point and clicks there through Playwright's normal hit-target check.
 * When nearest-edge scrolling leaves a target under a fixed header/footer, it retries with Playwright's
 * alternative scroll alignments (`center`, `end`, `start`). A control wholly covered by an overlay is never
 * forced and times out with `errors.TimeoutError`.
 */
export async function nativeClick(element: ElementHandle, options: NativeClickOptions): Promise<void> {
  if (typeof element.evaluate !== 'function' || typeof element.scrollIntoViewIfNeeded !== 'function') {
    try {
      await element.click(clickOptions(options, options.timeout));
    } catch (error) {
      if (error instanceof errors.TimeoutError && !options.signal?.aborted) {
        throw new NativeClickActionabilityError('actionability_timeout');
      }
      throw error;
    }
    return;
  }

  const deadline = Date.now() + Math.max(1, options.timeout);
  const remaining = (): number => deadline - Date.now();
  let attempt = 0;
  let triedLabelRedirect = false;
  let lastCause: NativeClickActionabilityCause = 'actionability_timeout';

  const probeDiagnosticWithBudget = async (budgetMs: number): Promise<ClickProbeResult | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        probeClickablePoint(element).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), budgetMs);
          onAbort = () => resolve(undefined);
          options.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    }
  };

  const throwActionabilityTimeout = async (
    error: unknown,
    hintCause: NativeClickActionabilityCause,
  ): Promise<never> => {
    if (error instanceof errors.TimeoutError && !options.signal?.aborted) {
      const budget = Math.min(250, remaining());
      const finalProbe = budget > 0 ? await probeDiagnosticWithBudget(budget) : undefined;
      throw new NativeClickActionabilityError(probeToCause(finalProbe, hintCause));
    }
    throw error;
  };

  const runClick = async (
    position: { readonly x: number; readonly y: number } | undefined,
    timeout: number,
    hintCause: NativeClickActionabilityCause,
  ): Promise<void> => {
    if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
    try {
      await element.click(clickOptions(options, timeout, position));
    } catch (error) {
      await throwActionabilityTimeout(error, hintCause);
    }
  };

  const tryVerifiedLabelClick = async (): Promise<VerifiedLabelClickOutcome> => {
    if (triedLabelRedirect || !options.page || options.signal?.aborted || remaining() <= 0) {
      return { status: 'not_attempted' };
    }
    triedLabelRedirect = true;
    const page = options.page;
    return withVerifiedLabelClick(page, element, async (verified) => {
      const inputFacts = await readPageControlFacts(page, element).catch(() => undefined);
      if (!inputFacts || classifyControlFacts(inputFacts, 'click') !== 'ordinary') return false;
      const labelFacts = await readPageControlFacts(page, verified.handle).catch(() => undefined);
      if (!labelFacts || classifyControlFacts(labelFacts, 'click') !== 'ordinary') return false;
      if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
      const leftForLabel = Math.min(remaining(), Math.max(500, Math.floor(options.timeout / 2)));
      if (leftForLabel <= 0) return false;
      try {
        await verified.handle.click(clickOptions(options, leftForLabel, verified.position));
        return true;
      } catch (error) {
        if (error instanceof errors.TimeoutError) {
          if (options.signal?.aborted) throw error;
          if (remaining() > 0) return false;
          throw new NativeClickActionabilityError(lastCause);
        }
        throw error;
      }
    });
  };

  for (;;) {
    if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
    const left = remaining();
    if (left <= 0) {
      await runClick(undefined, 1, lastCause);
      return;
    }

    let scrollAlignment: (typeof RETRY_SCROLL_ALIGNMENTS)[number] | undefined;
    if (attempt === 0) {
      if (options.page) {
        await element.scrollIntoViewIfNeeded({ timeout: Math.min(250, Math.max(1, left)) }).catch((error: unknown) => {
          if (!(error instanceof errors.TimeoutError)) throw error;
        });
      } else {
        try {
          await element.scrollIntoViewIfNeeded({ timeout: Math.max(1, left) });
        } catch (error) {
          await throwActionabilityTimeout(error, 'actionability_timeout');
        }
      }
    } else if (attempt <= RETRY_SCROLL_ALIGNMENTS.length) {
      scrollAlignment = RETRY_SCROLL_ALIGNMENTS[attempt - 1];
    }
    if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');

    let probe: ClickProbeResult;
    try {
      probe = await probeClickablePoint(element, scrollAlignment);
    } catch (_error) {
      if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
      await runClick(undefined, Math.max(1, remaining()), 'actionability_timeout');
      return;
    }
    if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
    const afterProbe = remaining();

    switch (probe.kind) {
      case 'detached':
        throw new NativeClickActionabilityError('target_detached');
      case 'disabled':
        await runClick(undefined, Math.max(1, afterProbe), 'target_disabled');
        return;
      case 'center':
      case 'interactive_child_only':
        await runClick(undefined, Math.max(1, afterProbe), 'actionability_timeout');
        return;
      case 'position':
        await runClick(isValidPosition(probe) ? probe : undefined, Math.max(1, afterProbe), 'actionability_timeout');
        return;
      case 'covered':
      case 'not_visible':
        lastCause = probeToCause(probe, 'actionability_timeout');
        if (
          probe.mayHaveLabel !== false &&
          (probe.kind === 'not_visible' || attempt >= RETRY_SCROLL_ALIGNMENTS.length)
        ) {
          const labelOutcome = await tryVerifiedLabelClick();
          if (labelOutcome.status === 'clicked') {
            if (labelOutcome.guard === 'allowed') return;
            if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
            throw new NativeClickActionabilityError(
              labelOutcome.guard === 'blocked' ? lastCause : 'actionability_timeout',
            );
          }
        }
        if (options.signal?.aborted) throw new errors.TimeoutError('Click aborted');
        attempt++;
        if (remaining() <= 0) {
          await runClick(undefined, 1, lastCause);
          return;
        }
        // Try alternative scroll alignments immediately before polling for transient covers.
        if (attempt > RETRY_SCROLL_ALIGNMENTS.length) {
          await sleepAbortable(Math.min(COVERED_POLL_MS, remaining()), options.signal);
        }
        break;
    }
  }
}
