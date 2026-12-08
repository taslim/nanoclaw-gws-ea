import { afterEach, describe, expect, it, vi } from 'vitest';
import { errors, type ElementHandle, type Page } from 'playwright-core';
import * as controlFacts from './control-facts.js';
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
  it('clicks with no position when the geometric center is uncovered', async () => {
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const scrollIntoViewIfNeeded = vi.fn(async () => undefined);
    const element = fakeElement({
      scrollIntoViewIfNeeded,
      evaluate: async () => ({ kind: 'center' }),
      click,
    });

    await nativeClick(element, { timeout: 2_000, noWaitAfter: true });

    expect(scrollIntoViewIfNeeded).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    const call = click.mock.calls[0]?.[0];
    expect(call?.position).toBeUndefined();
    expect(call?.noWaitAfter).toBe(true);
    expect(call?.timeout).toBeGreaterThan(0);
    expect(call?.timeout).toBeLessThanOrEqual(2_000);
  });

  it('clicks at the resolved off-center position when only the center is intercepted', async () => {
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const element = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'position', x: 198, y: 32.5 }),
      click,
    });

    await nativeClick(element, { timeout: 2_000, noWaitAfter: true });

    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[0]).toMatchObject({
      noWaitAfter: true,
      position: { x: 198, y: 32.5 },
    });
  });

  it('polls while fully covered and clicks once an uncovered point appears within the timeout', async () => {
    let attempts = 0;
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const element = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        attempts++;
        return attempts < 3 ? { kind: 'covered' } : { kind: 'position', x: 42, y: 18 };
      },
      click,
    });

    await nativeClick(element, { timeout: 2_000, noWaitAfter: true });

    expect(attempts).toBe(3);
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[0]?.position).toEqual({ x: 42, y: 18 });
  });

  it('never forces a click when a control remains covered until timeout', async () => {
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => {
      throw new errors.TimeoutError('Element is covered');
    });
    const element = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'covered' }),
      click,
    });

    await expect(nativeClick(element, { timeout: 150, noWaitAfter: true })).rejects.toBeInstanceOf(errors.TimeoutError);
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[0]).toEqual({ timeout: 1, noWaitAfter: true });
  });

  it('stops promptly when the abort signal fires while waiting on a covered control', async () => {
    const controller = new AbortController();
    const click = vi.fn(async () => undefined);
    const element = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'covered' }),
      click,
    });

    const started = Date.now();
    setTimeout(() => controller.abort(), 40);
    await expect(nativeClick(element, { timeout: 5_000, signal: controller.signal })).rejects.toBeInstanceOf(
      errors.TimeoutError,
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(click).not.toHaveBeenCalled();
  });

  it('retries with alternative scroll alignments when nearest-edge scroll leaves the target covered', async () => {
    const alignments: Array<unknown> = [];
    const scrollIntoViewIfNeeded = vi.fn(async () => undefined);
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const element = {
      scrollIntoViewIfNeeded,
      evaluate: async (_fn: unknown, args: { scrollAlignment?: unknown }) => {
        alignments.push(args?.scrollAlignment);
        return alignments.length < 2 ? { kind: 'covered' } : { kind: 'center' };
      },
      click,
    } as unknown as ElementHandle;

    await nativeClick(element, { timeout: 2_000, noWaitAfter: true });

    expect(scrollIntoViewIfNeeded).toHaveBeenCalledTimes(1);
    expect(alignments).toEqual([undefined, { block: 'center', inline: 'center' }]);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a click if aborted while the async probe is pending', async () => {
    const controller = new AbortController();
    const click = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const element = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        controller.abort();
        return { kind: 'position', x: 20, y: 10 };
      },
      click,
    });

    await expect(nativeClick(element, { timeout: 2_000, signal: controller.signal })).rejects.toBeInstanceOf(
      errors.TimeoutError,
    );
    expect(click).not.toHaveBeenCalled();

    const controller2 = new AbortController();
    const fallbackClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
    const failingElement = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        controller2.abort();
        throw new TypeError('probe failed');
      },
      click: fallbackClick,
    });

    await expect(nativeClick(failingElement, { timeout: 2_000, signal: controller2.signal })).rejects.toBeInstanceOf(
      errors.TimeoutError,
    );
    expect(fallbackClick).not.toHaveBeenCalled();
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

  it('redirects a covered or hidden checkbox/radio through the dispatch-guarded verified label click', async () => {
    const inputClick = vi.fn(async () => undefined);
    const labelClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => undefined);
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
    vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
      name: 'Window seat',
      visibleLabel: 'Window seat',
      role: '',
      tag: 'label',
      type: '',
      href: null,
      transaction: false,
    });

    await nativeClick(inputEl, { page, timeout: 2_000, noWaitAfter: true });
    expect(inputClick).not.toHaveBeenCalled();
    expect(labelClick).toHaveBeenCalledTimes(1);
    expect(labelClick.mock.calls[0]?.[0]?.position).toEqual({ x: 12, y: 12 });
  });

  it('caps label-redirect timeout and retries scroll alignments before giving up on a covered input', async () => {
    let probes = 0;
    const inputClick = vi.fn(async () => undefined);
    const labelClick = vi.fn<(options?: ClickOpts) => Promise<void>>(async () => {
      throw new errors.TimeoutError('Label temporarily covered');
    });
    const inputEl = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        probes += 1;
        return probes <= 4 ? { kind: 'covered', mayHaveLabel: true } : { kind: 'center' };
      },
      click: inputClick,
    });
    const labelEl = {
      click: labelClick,
    } as unknown as ElementHandle;
    const page = {} as unknown as Page;

    vi.spyOn(controlFacts, 'withVerifiedLabelClick').mockImplementationOnce(async (_page, _el, run) =>
      (await run({ handle: labelEl, position: { x: 10, y: 10 } }))
        ? { status: 'clicked', guard: 'allowed' }
        : { status: 'not_attempted' },
    );
    vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
      name: 'Window seat',
      visibleLabel: 'Window seat',
      role: '',
      tag: 'label',
      type: '',
      href: null,
      transaction: false,
    });

    await nativeClick(inputEl, { page, timeout: 2_000, noWaitAfter: true });
    expect(labelClick).toHaveBeenCalledTimes(1);
    expect(labelClick.mock.calls[0]?.[0]?.timeout).toBeLessThanOrEqual(1_000);
    expect(inputClick).toHaveBeenCalledTimes(1);
  });

  it('refuses label redirect when the verified label or input classifies as non-ordinary (such as consent_control)', async () => {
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
    vi.spyOn(controlFacts, 'readPageControlFacts').mockResolvedValue({
      name: 'Send me offers',
      visibleLabel: 'Send me offers',
      role: '',
      tag: 'label',
      type: '',
      href: null,
      transaction: false,
      toggles: { kind: 'checkbox', label: 'Send me offers' },
    });

    await expect(nativeClick(inputEl, { page, timeout: 150, noWaitAfter: true })).rejects.toBeInstanceOf(
      errors.TimeoutError,
    );
    expect(labelClick).not.toHaveBeenCalled();
  });

  it('bounds post-timeout diagnostic probes and rechecks cancellation before the final fallback click', async () => {
    // A hung renderer probe after click timeout falls back to hintCause within the remaining budget.
    let evalCalls = 0;
    const hungAfterClick = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        evalCalls += 1;
        if (evalCalls === 1) return { kind: 'disabled' };
        return new Promise<never>(() => undefined);
      },
      click: async () => {
        throw new errors.TimeoutError('Element is disabled');
      },
    });
    const start = Date.now();
    await expect(nativeClick(hungAfterClick, { timeout: 60, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_disabled',
    });
    expect(Date.now() - start).toBeLessThan(500);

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
      cause: 'target_hidden',
    });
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
    const covered = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'covered' }),
      click: async () => {
        throw new errors.TimeoutError('generic message mentioning disabled and detached');
      },
    });
    await expect(nativeClick(covered, { timeout: 120, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_covered',
    });

    const hidden = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'not_visible' }),
      click: async () => {
        throw new errors.TimeoutError('generic message');
      },
    });
    await expect(nativeClick(hidden, { timeout: 120, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_hidden',
    });

    const disabled = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'disabled' }),
      click: async () => {
        throw new errors.TimeoutError('generic message');
      },
    });
    await expect(nativeClick(disabled, { timeout: 120, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'target_disabled',
    });

    const detached = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'detached' }),
      click: async () => undefined,
    });
    const detachedError = await nativeClick(detached, { timeout: 120, noWaitAfter: true }).catch(
      (error: unknown) => error,
    );
    expect(detachedError).toBeInstanceOf(NativeClickActionabilityError);
    expect(detachedError).toBeInstanceOf(errors.TimeoutError);
    expect((detachedError as NativeClickActionabilityError).cause).toBe('target_detached');

    const fallback = fakeElement({
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => ({ kind: 'center' }),
      click: async () => {
        throw new errors.TimeoutError('Element is covered by another element');
      },
    });
    await expect(nativeClick(fallback, { timeout: 120, noWaitAfter: true })).rejects.toMatchObject({
      cause: 'actionability_timeout',
    });
  });
});
