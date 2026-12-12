import { afterEach, describe, expect, it, vi } from 'vitest';
import { errors, type ElementHandle, type Page } from 'playwright-core';
import * as controlFacts from './control-facts.js';
import * as hitTest from './hit-test.js';
import { nativeClick, NativeClickActionabilityError } from './native-click.js';

afterEach(() => vi.restoreAllMocks());

type ClickOpts = { timeout?: number; noWaitAfter?: boolean; position?: { x: number; y: number } };

function fakeElement(overrides: {
  evaluate?: () => Promise<unknown>;
  scrollIntoViewIfNeeded?: (options?: { timeout?: number }) => Promise<void>;
  click?: (options?: ClickOpts) => Promise<void>;
}): ElementHandle {
  return overrides as unknown as ElementHandle;
}

describe('nativeClick', () => {
  it('clicks center or resolved off-center points, polls until uncovered, retries scroll alignments, and never forces on timeout', async () => {
    // 1. Center uncovered -> clicks without position hint.
    const centerClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const scrollIntoViewIfNeeded = vi.fn(async () => undefined);
    await nativeClick(
      fakeElement({ scrollIntoViewIfNeeded, evaluate: async () => ({ kind: 'center' }), click: centerClick }),
      { timeout: 2_000, noWaitAfter: true },
    );
    expect(scrollIntoViewIfNeeded).toHaveBeenCalledTimes(1);
    expect(centerClick.mock.calls[0]?.[0]).toMatchObject({ noWaitAfter: true });
    expect(centerClick.mock.calls[0]?.[0]?.position).toBeUndefined();

    // 2. Covered -> retries scroll alignment & polls until an off-center point appears.
    const alignments: Array<unknown> = [];
    const polledClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    await nativeClick(
      {
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async (_fn: unknown, args: { scrollAlignment?: unknown }) => {
          alignments.push(args?.scrollAlignment);
          return alignments.length < 2 ? { kind: 'covered' } : { kind: 'position', x: 42, y: 18 };
        },
        click: polledClick,
      } as unknown as ElementHandle,
      { timeout: 2_000, noWaitAfter: true },
    );
    expect(alignments).toEqual([undefined, { block: 'center', inline: 'center' }]);
    expect(polledClick.mock.calls[0]?.[0]?.position).toEqual({ x: 42, y: 18 });

    // 3. Permanently covered -> never forces a click; final Playwright click uses timeout: 1 without force.
    const coveredClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => {
      throw new errors.TimeoutError('Element is covered');
    });
    await expect(
      nativeClick(
        fakeElement({
          scrollIntoViewIfNeeded: async () => undefined,
          evaluate: async () => ({ kind: 'covered' }),
          click: coveredClick,
        }),
        { timeout: 40, noWaitAfter: true },
      ),
    ).rejects.toBeInstanceOf(errors.TimeoutError);
    expect(coveredClick).toHaveBeenCalledTimes(1);
    expect(coveredClick.mock.calls[0]?.[0]).toEqual({ timeout: 1, noWaitAfter: true });
  });

  it('stops promptly on abort while waiting, after a pending probe resolves, or after a failing probe', async () => {
    const waiting = new AbortController();
    const waitClick = vi.fn(async () => undefined);
    const started = Date.now();
    setTimeout(() => waiting.abort(), 30);
    await expect(
      nativeClick(
        fakeElement({
          scrollIntoViewIfNeeded: async () => undefined,
          evaluate: async () => ({ kind: 'covered' }),
          click: waitClick,
        }),
        { timeout: 5_000, signal: waiting.signal },
      ),
    ).rejects.toBeInstanceOf(errors.TimeoutError);
    expect(Date.now() - started).toBeLessThan(500);
    expect(waitClick).not.toHaveBeenCalled();

    for (const throws of [false, true]) {
      const controller = new AbortController();
      const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
      await expect(
        nativeClick(
          fakeElement({
            scrollIntoViewIfNeeded: async () => undefined,
            evaluate: async () => {
              controller.abort();
              if (throws) throw new TypeError('probe failed');
              return { kind: 'position', x: 20, y: 10 };
            },
            click,
          }),
          { timeout: 2_000, signal: controller.signal },
        ),
      ).rejects.toBeInstanceOf(errors.TimeoutError);
      expect(click).not.toHaveBeenCalled();
    }
  });

  it('falls back to a direct Playwright click when probing is unavailable or throws', async () => {
    const stubClick = vi.fn(async () => undefined);
    await nativeClick(fakeElement({ click: stubClick }), { timeout: 1_000, noWaitAfter: true });
    expect(stubClick).toHaveBeenCalledWith({ timeout: 1_000, noWaitAfter: true });

    const brokenProbeClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    await nativeClick(
      fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => {
          throw new TypeError('elementFromPoint overridden by page');
        },
        click: brokenProbeClick,
      }),
      { timeout: 1_000 },
    );
    expect(brokenProbeClick).toHaveBeenCalledTimes(1);
    expect(brokenProbeClick.mock.calls[0]?.[0]?.position).toBeUndefined();
  });

  it('redirects a covered checkbox/radio through a verified label click and caps timeout before falling back to scroll retry', async () => {
    const page = {} as unknown as Page;
    vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
      name: 'Window seat',
      visibleLabel: 'Window seat',
      role: '',
      tag: 'label',
      type: '',
      href: null,
      transaction: false,
    });

    // 1. Verified label click succeeds without touching the covered input.
    const inputClick = vi.fn(async () => undefined);
    const labelClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const labelEl = { click: labelClick } as unknown as ElementHandle;
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async (_page, _el, run) =>
      (await run({ handle: labelEl, position: { x: 12, y: 12 } }))
        ? { status: 'clicked', guard: 'allowed' }
        : { status: 'not_attempted' },
    );
    await nativeClick(
      fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'covered' }),
        click: inputClick,
      }),
      { page, timeout: 2_000, noWaitAfter: true },
    );
    expect(inputClick).not.toHaveBeenCalled();
    expect(labelClick.mock.calls[0]?.[0]?.position).toEqual({ x: 12, y: 12 });

    // 2. Timed-out label click is capped <= 1_000ms and lets scroll retries uncover the input.
    let probes = 0;
    const retriedInputClick = vi.fn(async () => undefined);
    const slowLabelClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => {
      throw new errors.TimeoutError('Label temporarily covered');
    });
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async (_page, _el, run) =>
      (await run({ handle: { click: slowLabelClick } as unknown as ElementHandle, position: { x: 10, y: 10 } }))
        ? { status: 'clicked', guard: 'allowed' }
        : { status: 'not_attempted' },
    );
    await nativeClick(
      fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => (++probes <= 4 ? { kind: 'covered', mayHaveLabel: true } : { kind: 'center' }),
        click: retriedInputClick,
      }),
      { page, timeout: 2_000, noWaitAfter: true },
    );
    expect(slowLabelClick).toHaveBeenCalledTimes(1);
    expect(slowLabelClick.mock.calls[0]?.[0]?.timeout).toBeLessThanOrEqual(1_000);
    expect(retriedInputClick).toHaveBeenCalledTimes(1);
  });

  it('refuses label redirect when the verified label or input classifies as non-ordinary (such as consent_control)', async () => {
    vi.useFakeTimers();
    try {
      const inputClick = vi.fn(async () => {
        throw new errors.TimeoutError('Element is covered');
      });
      const labelClick = vi.fn(async () => undefined);
      const inputEl = fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'covered' }),
        click: inputClick,
      });
      const labelEl = {
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'center' }),
        click: labelClick,
      } as unknown as ElementHandle;
      const page = {} as unknown as Page;

      vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async (_page, _el, run) =>
        (await run({ handle: labelEl, position: { x: 12, y: 12 } }))
          ? { status: 'clicked', guard: 'allowed' }
          : { status: 'not_attempted' },
      );
      const factsSpy = vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
        name: 'Send me offers',
        visibleLabel: 'Send me offers',
        role: '',
        tag: 'label',
        type: '',
        href: null,
        transaction: false,
        toggles: { kind: 'checkbox', label: 'Send me offers' },
      });

      const pending = nativeClick(inputEl, { page, timeout: 120, noWaitAfter: true }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(factsSpy).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120);
      const error = await pending;
      expect(error).toBeInstanceOf(NativeClickActionabilityError);
      expect(error).toBeInstanceOf(errors.TimeoutError);
      expect((error as NativeClickActionabilityError).cause).toBe('target_covered');
      expect(labelClick).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a timed-out click with what the read after it found, else the cause it saw, and rechecks cancellation before the final fallback click', async () => {
    const page = {} as unknown as Page;
    const cover = { frameId: 'frame-1', chain: [{ x: 0, y: 0, width: 400, height: 300 }], part: 0 };
    const timedOut = (): ElementHandle =>
      fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'center' }),
        click: async () => {
          throw new errors.TimeoutError('Timeout exceeded');
        },
      });
    const diagnose = vi.spyOn(hitTest, 'diagnoseCover');
    diagnose.mockResolvedValueOnce({ cause: 'target_covered', cover });
    const covered = await nativeClick(timedOut(), { page, timeout: 60, noWaitAfter: true }).catch(
      (error: unknown) => error,
    );
    expect(covered).toBeInstanceOf(NativeClickActionabilityError);
    expect(covered).toMatchObject({ cause: 'target_covered', cover });
    expect(diagnose).toHaveBeenLastCalledWith(page, expect.anything(), undefined, 1_000, undefined);

    diagnose.mockResolvedValueOnce({ cause: 'target_disabled' });
    await expect(nativeClick(timedOut(), { page, timeout: 60, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_disabled',
      cover: undefined,
    });
    // Reaching the control through every frame leaves the timeout's own cause.
    diagnose.mockResolvedValueOnce({ cause: 'uncovered' });
    await expect(nativeClick(timedOut(), { page, timeout: 60, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'actionability_timeout',
    });
    // An unreadable page keeps the cause the click's own probe saw.
    diagnose.mockResolvedValueOnce(undefined);
    const disabled = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'disabled' }),
      click: async () => {
        throw new errors.TimeoutError('Element is disabled');
      },
    });
    await expect(nativeClick(disabled, { page, timeout: 60, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_disabled',
    });
    // Cancelled while the read ran: the click answers its own timeout, not what the read found.
    const cancelled = new AbortController();
    diagnose.mockImplementationOnce(async () => {
      cancelled.abort();
      return { cause: 'target_covered', cover };
    });
    const unanswered = await nativeClick(timedOut(), {
      page,
      timeout: 60,
      noWaitAfter: true,
      signal: cancelled.signal,
    }).catch((error: unknown) => error);
    expect(unanswered).toBeInstanceOf(errors.TimeoutError);
    expect(unanswered).not.toBeInstanceOf(NativeClickActionabilityError);

    // Cancellation occurring while label lookup runs aborts deterministically before any final fallback click.
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const controller = new AbortController();
      const fallbackClick = vi.fn(async () => undefined);
      const hiddenInput = fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'not_visible', mayHaveLabel: true }),
        click: fallbackClick,
      });
      const labelLookup = vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async () => {
        now += 100;
        controller.abort();
        return { status: 'not_attempted' };
      });
      await expect(
        nativeClick(hiddenInput, {
          page: {} as unknown as Page,
          timeout: 40,
          noWaitAfter: true,
          signal: controller.signal,
        }),
      ).rejects.toThrow('Click aborted');
      expect(labelLookup).toHaveBeenCalledTimes(1);
      expect(fallbackClick).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never falls back to clicking the original input after a label click dispatches or throws a detach error', async () => {
    const page = {} as unknown as Page;

    // 1. Dispatched label click whose guard status read failed fails closed without a second click on the input.
    let probes = 0;
    const inputClickAfterUnknown = vi.fn(async () => undefined);
    const inputEl1 = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        probes += 1;
        return probes === 1 ? { kind: 'not_visible', mayHaveLabel: true } : { kind: 'center' };
      },
      click: inputClickAfterUnknown,
    });
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockResolvedValueOnce({ status: 'clicked', guard: 'unknown' });
    await expect(nativeClick(inputEl1, { page, timeout: 1_000, noWaitAfter: true })).rejects.toMatchObject({
      dispatch: 'dispatched',
      cause: 'actionability_timeout',
    });
    expect(inputClickAfterUnknown).not.toHaveBeenCalled();

    // 2. Dispatched label click blocked by the capture-phase guard fails closed with lastCause without re-clicking.
    const inputClickAfterBlocked = vi.fn(async () => undefined);
    const inputEl2 = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'not_visible', mayHaveLabel: true }),
      click: inputClickAfterBlocked,
    });
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockResolvedValueOnce({ status: 'clicked', guard: 'blocked' });
    await expect(nativeClick(inputEl2, { page, timeout: 1_000, noWaitAfter: true })).rejects.toMatchObject({
      dispatch: 'dispatched',
      cause: 'target_hidden',
    });
    expect(inputClickAfterBlocked).not.toHaveBeenCalled();

    const controller = new AbortController();
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async () => {
      controller.abort();
      return { status: 'clicked', guard: 'unknown' };
    });
    await expect(
      nativeClick(inputEl2, { page, timeout: 1_000, noWaitAfter: true, signal: controller.signal }),
    ).rejects.toMatchObject({ dispatch: 'dispatched' });
    expect(inputClickAfterBlocked).not.toHaveBeenCalled();

    // 3. Callback error (e.g. detached label) propagates directly without falling back to the original input.
    const inputClickAfterThrow = vi.fn(async () => undefined);
    const inputEl3 = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'not_visible', mayHaveLabel: true }),
      click: inputClickAfterThrow,
    });
    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockRejectedValueOnce(new Error('Label detached during click'));
    await expect(nativeClick(inputEl3, { page, timeout: 1_000, noWaitAfter: true })).rejects.toThrow(
      'Label detached during click',
    );
    expect(inputClickAfterThrow).not.toHaveBeenCalled();
  });

  it('throws typed NativeClickActionabilityError causes from structured probe states without parsing Playwright error strings', async () => {
    vi.useFakeTimers();
    try {
      for (const [kind, expectedCause, clickMessage] of [
        ['covered', 'target_covered', 'generic message mentioning disabled and detached'],
        ['not_visible', 'target_hidden', 'generic message'],
        ['disabled', 'target_disabled', 'generic message'],
        ['center', 'actionability_timeout', 'Element is covered by another element'],
      ] as const) {
        const evaluate = vi.fn(async () => ({ kind }));
        const el = fakeElement({
          scrollIntoViewIfNeeded: async () => undefined,
          evaluate,
          click: async () => {
            throw new errors.TimeoutError(clickMessage);
          },
        });
        const pending = nativeClick(el, { timeout: 120, noWaitAfter: true }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluate, kind).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(120);
        const error = await pending;
        expect(error, kind).toBeInstanceOf(NativeClickActionabilityError);
        expect(error, kind).toMatchObject({ cause: expectedCause });
      }

      const detachedClick = vi.fn(async () => undefined);
      const detached = fakeElement({
        scrollIntoViewIfNeeded: async () => undefined,
        evaluate: async () => ({ kind: 'detached' }),
        click: detachedClick,
      });
      const detachedError = await nativeClick(detached, { timeout: 120, noWaitAfter: true }).catch(
        (error: unknown) => error,
      );
      expect(detachedError).toBeInstanceOf(NativeClickActionabilityError);
      expect(detachedError).toBeInstanceOf(errors.TimeoutError);
      expect((detachedError as NativeClickActionabilityError).cause).toBe('target_detached');
      expect(detachedClick).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
