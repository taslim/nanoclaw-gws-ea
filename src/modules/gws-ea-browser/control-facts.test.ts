import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as authSubmit from './authentication-submit.js';
import { PAGE_VOCABULARY, withVerifiedLabelClick } from './control-facts.js';
import * as pageTargets from './page-targets.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PAGE_VOCABULARY SPA and structured-field rules', () => {
  it('distinguishes inert javascript stubs from executable javascript URLs', () => {
    const inert = PAGE_VOCABULARY.inertJavascript;
    for (const value of [
      'javascript:void(0)',
      'javascript:void(0);',
      'javascript:;',
      'javascript:',
      'JAVASCRIPT: void ( 0 )',
    ])
      expect(inert.test(value), value).toBe(true);
    for (const value of ['javascript:alert(1)', 'javascript:fetch("/pay")', 'https://shop.example/'])
      expect(inert.test(value), value).toBe(false);
  });

  it('keeps prose and speaking field names on the deny-list before recognizing structured single-line fields', () => {
    const prose = PAGE_VOCABULARY.proseField;
    const structuredAc = PAGE_VOCABULARY.structuredAutocomplete;
    const structured = PAGE_VOCABULARY.structuredField;

    // Deny-list catches prose/chat fields even when paired with structured autocomplete or labels.
    for (const desc of [
      'given-name Write a message to host',
      'Message...',
      'Guest comment',
      'Reply to seller',
      'Leave a review',
      'Subject line',
      'Feedback inquiry',
      'Chat compose body',
    ])
      expect(prose.test(desc), desc).toBe(true);

    // Structured autocomplete tokens and single-line travel/identity fields match outside the deny-list.
    for (const token of ['given-name', 'family-name', 'shipping street-address', 'bday', 'postal-code', 'tel-national'])
      expect(structuredAc.test(token), token).toBe(true);
    for (const desc of [
      'firstName First Name',
      'lastName Last Name',
      'date_of_birth',
      'known_traveler_number',
      'ktn',
      'loyalty_id',
    ]) {
      expect(prose.test(desc), desc).toBe(false);
      expect(structured.test(desc), desc).toBe(true);
    }
    // Unlabeled input matches neither structured token nor field name so it stays treated as free text.
    expect(structuredAc.test('')).toBe(false);
    expect(structured.test('')).toBe(false);

    // Express-pay buttons require exact or payment context; appointment options are not commits.
    expect(PAGE_VOCABULARY.expressPay.test('Affirm')).toBe(true);
    expect(PAGE_VOCABULARY.expressPay.test('Pay with Affirm')).toBe(true);
    expect(PAGE_VOCABULARY.expressPay.test('Relaxer with Affirm · ₦40000')).toBe(false);
    expect(PAGE_VOCABULARY.commitName.test('Appointment options')).toBe(false);
    expect(PAGE_VOCABULARY.commitName.test('Confirm appointment')).toBe(true);
    expect(PAGE_VOCABULARY.commitName.test('Complete appointment')).toBe(true);
  });
});

describe('withVerifiedLabelClick', () => {
  function setupVerifiedLabelFixture(
    onDisarmGuard: () => Promise<{
      readonly exceptionDetails?: unknown;
      readonly result: { readonly value?: unknown };
    }>,
  ) {
    const disarms: string[] = [];
    const labelDisposed = vi.fn(async () => undefined);
    const sessionDetached = vi.fn(async () => undefined);
    const page = { context: () => ({}) } as unknown as Page;
    const labelHandle = {
      asElement: () => labelHandle,
      $: async () => ({ dispose: async () => undefined }),
      scrollIntoViewIfNeeded: async () => undefined,
      dispose: labelDisposed,
    } as unknown as ElementHandle;
    const frame = {
      page: () => page,
      parentFrame: () => null,
      isDetached: () => false,
      evaluateHandle: async () => labelHandle,
    } as unknown as Frame;
    const inputHandle = {
      ownerFrame: async () => frame,
      $: async () => ({ dispose: async () => undefined }),
    } as unknown as ElementHandle;
    const session = {
      send: async (_method: string, params?: { readonly expression?: string }) => {
        const expr = params?.expression ?? '';
        if (expr.includes('.arm(')) return { result: { value: undefined } };
        if (expr.includes('.received(')) return { result: { value: 1 } };
        if (expr.includes('.associatedLabelPaths(')) return { result: { value: [[0]] } };
        if (expr.includes('.confirmLabel(')) return { result: { value: true } };
        if (expr.includes('.labelPoint(')) return { result: { value: { x: 10, y: 12 } } };
        if (expr.includes('.armLabelClickGuard(')) return { result: { value: true } };
        if (expr.includes('.disarmLabelClickGuard(')) {
          disarms.push('guard');
          return onDisarmGuard();
        }
        if (expr.includes('.disarm(')) {
          disarms.push('slot');
          return { result: { value: undefined } };
        }
        return { result: { value: undefined } };
      },
      detach: sessionDetached,
    } as unknown as CDPSession;
    vi.spyOn(authSubmit, 'isolationSelector').mockReturnValue(Promise.resolve('gws-ea-test'));
    vi.spyOn(pageTargets, 'openTargetSessions').mockResolvedValue(new Map([[frame, session]]));
    vi.spyOn(pageTargets, 'installReaders').mockResolvedValue({
      frames: new Map([['frame-1', { id: 'frame-1', url: 'https://shop.example/', session, context: 1 }]]),
    });
    return { page, inputHandle, disarms, labelDisposed, sessionDetached };
  }

  it('propagates errors thrown by the click callback after disarming and cleaning up', async () => {
    const fixture = setupVerifiedLabelFixture(async () => ({ result: { value: { blocked: false } } }));
    await expect(
      withVerifiedLabelClick(fixture.page, fixture.inputHandle, async () => {
        throw new Error('Element is not attached to the DOM');
      }),
    ).rejects.toThrow('Element is not attached to the DOM');
    expect(fixture.disarms).toContain('guard');
    expect(fixture.disarms).toContain('slot');
    expect(fixture.labelDisposed).toHaveBeenCalledTimes(1);
    expect(fixture.sessionDetached).toHaveBeenCalledTimes(1);
  });

  it('reports clicked with unknown guard status when disarmLabelClickGuard rejects or raises exceptionDetails', async () => {
    let disarmAttempts = 0;
    const rejectingFixture = setupVerifiedLabelFixture(async () => {
      disarmAttempts += 1;
      if (disarmAttempts === 1) throw new Error('Target closed');
      return { result: { value: undefined } };
    });
    await expect(
      withVerifiedLabelClick(rejectingFixture.page, rejectingFixture.inputHandle, async () => true),
    ).resolves.toEqual({ status: 'clicked', guard: 'unknown' });

    const exceptionFixture = setupVerifiedLabelFixture(async () => ({
      exceptionDetails: { text: 'Uncaught' },
      result: {},
    }));
    await expect(
      withVerifiedLabelClick(exceptionFixture.page, exceptionFixture.inputHandle, async () => true),
    ).resolves.toEqual({ status: 'clicked', guard: 'unknown' });

    const blockedFixture = setupVerifiedLabelFixture(async () => ({
      result: { value: { blocked: true } },
    }));
    await expect(
      withVerifiedLabelClick(blockedFixture.page, blockedFixture.inputHandle, async () => true),
    ).resolves.toEqual({ status: 'clicked', guard: 'blocked' });

    const allowedFixture = setupVerifiedLabelFixture(async () => ({
      result: { value: { blocked: false } },
    }));
    await expect(
      withVerifiedLabelClick(allowedFixture.page, allowedFixture.inputHandle, async () => true),
    ).resolves.toEqual({ status: 'clicked', guard: 'allowed' });
  });
});
