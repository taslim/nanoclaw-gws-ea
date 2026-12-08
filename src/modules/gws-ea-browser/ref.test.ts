import { expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { validateBrowserBatch } from './executor.js';

import { validateFillSecret } from './fill.js';
import { validateSignInCode } from './sign-in-mail.js';
import { observePage, pinBrowserRefs, disposeBrowserRefs } from './observe.js';

it('accepts document-prefixed native references on every host browser surface', () => {
  const target = { ref: 'f2e17', generation: 1 };
  expect(validateBrowserBatch({ actions: [{ kind: 'click', ...target }] })).toEqual({
    actions: [{ kind: 'click', ...target }],
  });
  expect(validateFillSecret({ item_handle: 'vault_opaque', password: target, submit: target }).password).toEqual(
    target,
  );
  expect(validateSignInCode({ email_field: target })).toEqual({ email_field: target });
  for (const ref of ['fe17', 'f2e17extra', 'f2f3e4', 'e-1', 'f1e1foo']) {
    expect(() => validateBrowserBatch({ actions: [{ kind: 'click', ref, generation: 1 }] })).toThrow();
    expect(() =>
      validateFillSecret({
        item_handle: 'vault_opaque',
        password: { ref, generation: 1 },
        submit: target,
      }),
    ).toThrow();
    expect(() => validateSignInCode({ email_field: { ref, generation: 1 } })).toThrow();
  }
});

it('resolves a prefixed reference and still rejects it after its observation generation changes', async () => {
  const frame = { url: () => 'https://example.com/' };
  const element = { ownerFrame: async () => frame, dispose: vi.fn(async () => undefined) };
  const getByRef = vi.fn(() => ({ elementHandle: async () => element }));
  const page = {
    url: () => 'https://example.com/',
    on() {},
    frames: () => [],
    locator: () => ({ ariaSnapshotJSON: async () => [{ role: 'button', name: 'Continue', ref: 'f2e17' }] }),
    getByRef,
  } as unknown as Page;
  const observation = await observePage(page);
  const refs = await pinBrowserRefs(page, [{ ref: 'f2e17', generation: observation.generation }]);
  expect(getByRef).toHaveBeenCalledWith('f2e17');
  expect(refs.get('f2e17')?.element).toBe(element);
  await disposeBrowserRefs(refs);
  await observePage(page);
  await expect(pinBrowserRefs(page, [{ ref: 'f2e17', generation: observation.generation }])).rejects.toMatchObject({
    reason: 'stale_ref',
  });
  // Document-scoped continuity accepts an unchanged ref on the same un-navigated document.
  const reused = await pinBrowserRefs(page, [{ ref: 'f2e17', generation: observation.generation }], {
    continuity: 'document',
  });
  expect(reused.get('f2e17')?.element).toBe(element);
  await disposeBrowserRefs(reused);
});
