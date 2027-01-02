import vm from 'node:vm';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import {
  readPageSecretValues,
  scrubPageSecretFields,
  scrubTakeoverSecretInputs,
  scrubTakeoverSecretInputsAcrossPages,
  TAKEOVER_SECRET_HINT,
} from './page-privacy.js';

interface MockInputConfig {
  readonly backendNodeId: number;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly labels?: readonly string[];
  readonly value?: string;
}

function createIsolatedPageHarness(options: {
  readonly url?: string;
  readonly elementsById?: Readonly<Record<string, { readonly textContent: string }>>;
  readonly initialInputs: readonly MockInputConfig[];
  readonly repeatMutation?: boolean;
  readonly frameUnavailable?: boolean;
  readonly onScrubCall?: (helpers: {
    readonly appendInput: (cfg: MockInputConfig) => void;
    readonly emitCdpEvent: (event: string, payload?: Record<string, unknown>) => void;
  }) => void;
}): {
  readonly page: Page;
  readonly valuesByNodeId: () => ReadonlyMap<number, string>;
} {
  const sandbox = vm.createContext({
    Object,
    Array,
    Boolean,
    String,
    RegExp,
  });

  vm.runInContext(
    `
    class MockRoot {
      constructor(byId) { this._byId = byId; }
      getElementById(id) { return this._byId[id] || null; }
    }
    class HTMLInputElement {
      constructor(attrs, labels, value, root) {
        this._attrs = { ...attrs };
        this._value = value;
        this._root = root;
        this.name = attrs.name || '';
        this.id = attrs.id || '';
        this.placeholder = attrs.placeholder || '';
        this.type = attrs.type || 'text';
        this.labels = labels.map((text) => ({ textContent: text }));
      }
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
      getRootNode() { return this._root; }
      get value() { return this._value; }
      set value(v) { this._value = String(v); }
    }
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}
    class HTMLOptionElement {}
    `,
    sandbox,
  );

  const makeRoot = vm.runInContext('(byId) => new MockRoot(byId)', sandbox) as (
    byId: Readonly<Record<string, { readonly textContent: string }>>,
  ) => unknown;
  const makeInput = vm.runInContext(
    '(attrs, labels, value, root) => new HTMLInputElement(attrs, labels, value, root)',
    sandbox,
  ) as (
    attrs: Readonly<Record<string, string>>,
    labels: readonly string[],
    value: string,
    root: unknown,
  ) => { value: string };

  const root = makeRoot(options.elementsById ?? {});
  const configs: MockInputConfig[] = [...options.initialInputs];
  const fieldMap = new Map<number, { value: string }>();
  const objectsById = new Map<string, unknown>();

  const registerInput = (cfg: MockInputConfig): void => {
    fieldMap.set(cfg.backendNodeId, makeInput(cfg.attrs ?? {}, cfg.labels ?? [], cfg.value ?? '', root));
  };
  for (const cfg of configs) registerInput(cfg);

  const cdpListeners = new Map<string, Set<(payload: Record<string, unknown>) => void>>();
  const emitCdpEvent = (event: string, payload: Record<string, unknown> = {}): void => {
    for (const fn of cdpListeners.get(event) ?? []) fn(payload);
  };

  let scrubTriggered = false;
  const mainFrame = { isDetached: () => false };
  const session = {
    on: (event: string, fn: (payload: Record<string, unknown>) => void) => {
      const bucket = cdpListeners.get(event) ?? new Set();
      bucket.add(fn);
      cdpListeners.set(event, bucket);
    },
    off: (event: string, fn: (payload: Record<string, unknown>) => void) => {
      cdpListeners.get(event)?.delete(fn);
    },
    once: () => undefined,
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') {
        if (options.frameUnavailable) throw new Error('Target closed');
        return {
          frameTree: {
            frame: {
              id: 'frame-1',
              loaderId: 'loader-1',
              url: options.url ?? 'https://merchant.example/checkout',
            },
          },
        };
      }
      if (method === 'DOM.getDocument') {
        return {
          root: {
            backendNodeId: 1,
            localName: 'html',
            children: configs.map((cfg) => ({ backendNodeId: cfg.backendNodeId, localName: 'input' })),
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 101 };
      if (method === 'DOM.resolveNode') {
        const backendNodeId = Number(params.backendNodeId);
        const objectId = `obj-${backendNodeId}`;
        objectsById.set(objectId, fieldMap.get(backendNodeId));
        return { object: { objectId } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const fn = vm.runInContext(`(${String(params.functionDeclaration)})`, sandbox) as (
          ...args: unknown[]
        ) => unknown;
        const rawArgs = (params.arguments as Array<{ value?: unknown; objectId?: string }>) ?? [];
        const resolvedArgs = rawArgs.map((arg) =>
          arg.objectId !== undefined ? objectsById.get(arg.objectId) : arg.value,
        );
        const result = fn(...resolvedArgs);
        if (
          (!scrubTriggered || options.repeatMutation) &&
          options.onScrubCall &&
          String(params.functionDeclaration).includes('clearedCount')
        ) {
          scrubTriggered = true;
          options.onScrubCall({
            appendInput: (cfg) => {
              configs.push(cfg);
              registerInput(cfg);
            },
            emitCdpEvent,
          });
        }
        return { result: { value: result } };
      }
      return {};
    },
    detach: async () => undefined,
  };

  const page = {
    on: () => undefined,
    once: () => undefined,
    url: () => options.url ?? 'https://merchant.example/checkout',
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    context: () => ({ newCDPSession: async () => session }),
  } as unknown as Page;

  return {
    page,
    valuesByNodeId: () => new Map([...fieldMap].map(([id, el]) => [id, el.value])),
  };
}

describe('shared takeover secret classification and post-snapshot insertion guards', () => {
  it('classifies and scrubs verification code inputs on merchant pages while leaving ordinary address fields untouched', async () => {
    for (const safe of [
      'shipping_address',
      'billing_address',
      'street_address',
      'postal_code',
      'zip_code',
      'city',
      'secretary',
    ]) {
      expect(TAKEOVER_SECRET_HINT.test(safe), safe).toBe(false);
    }
    for (const secret of ['Verification code', 'verification_code', 'verificationCode', 'totp', 'secret']) {
      expect(TAKEOVER_SECRET_HINT.test(secret), secret).toBe(true);
    }

    const { page, valuesByNodeId } = createIsolatedPageHarness({
      initialInputs: [
        {
          backendNodeId: 10,
          attrs: { type: 'text', name: 'code' },
          labels: ['Verification code'],
          value: '642981',
        },
        {
          backendNodeId: 11,
          attrs: { type: 'text', name: 'shipping_address' },
          labels: ['Shipping address'],
          value: '742 Evergreen Terrace',
        },
        {
          backendNodeId: 12,
          attrs: { type: 'text', name: 'postal_code' },
          labels: ['Postal code'],
          value: '94107',
        },
      ],
    });

    const readValues = await readPageSecretValues(page, { takeover: true });
    expect(readValues).toEqual({ values: ['642981'], expiry: [] });

    const scrub = await scrubPageSecretFields(page);
    expect(scrub).toEqual({ values: ['642981'], expiry: [], clearedCount: 1, allCleared: true });
    expect(valuesByNodeId().get(10)).toBe('');
    expect(valuesByNodeId().get(11)).toBe('742 Evergreen Terrace');
    expect(valuesByNodeId().get(12)).toBe('94107');
  });

  it('rejects handback cleanliness when a populated secret field is inserted after the scrub snapshot', async () => {
    const { page, valuesByNodeId } = createIsolatedPageHarness({
      initialInputs: [
        {
          backendNodeId: 10,
          attrs: { type: 'password', name: 'password' },
          value: 'initial-pw',
        },
      ],
      onScrubCall: ({ appendInput }) => {
        appendInput({
          backendNodeId: 99,
          attrs: { type: 'password', name: 'late_password' },
          value: 'late-inserted-secret',
        });
      },
    });

    const scrub = await scrubPageSecretFields(page);
    expect(scrub).toMatchObject({ values: ['initial-pw'], expiry: [], clearedCount: 1, allCleared: false });
    expect(valuesByNodeId().get(99)).toBe('late-inserted-secret');
  });

  it('requires a fresh clean scan after a late insertion and retains evidence from both scans', async () => {
    const { page, valuesByNodeId } = createIsolatedPageHarness({
      initialInputs: [{ backendNodeId: 10, attrs: { type: 'password' }, value: 'first' }],
      onScrubCall: ({ appendInput }) => {
        appendInput({ backendNodeId: 99, attrs: { type: 'password' }, value: 'second' });
      },
    });
    const result = await scrubTakeoverSecretInputs(page);
    expect(result).toEqual({ scrubbedCount: 2, unreadableFrame: false, permanentlyTainted: true });
    expect([...valuesByNodeId().values()]).toEqual(['', '']);
  });

  it('never accepts a document that changes throughout the bounded privacy checks', async () => {
    let attempts = 0;
    const { page } = createIsolatedPageHarness({
      repeatMutation: true,
      initialInputs: [
        {
          backendNodeId: 10,
          attrs: { type: 'text', name: 'shipping_address' },
          value: '123 Main St',
        },
      ],
      onScrubCall: ({ emitCdpEvent }) => {
        attempts += 1;
        emitCdpEvent('DOM.childNodeInserted', {
          node: { nodeType: 1, localName: 'input' },
        });
      },
    });

    // Exercise the attempt cap independently of the wall-clock deadline on slow runners.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const takeoverScrub = await scrubTakeoverSecretInputs(page);
      expect(takeoverScrub).toMatchObject({
        scrubbedCount: 0,
        unreadableFrame: true,
        permanentlyTainted: true,
        retry: 'document_changed',
      });
      expect(attempts).toBe(4);
    } finally {
      now.mockRestore();
    }
    const unavailable = createIsolatedPageHarness({ initialInputs: [], frameUnavailable: true }).page;
    for (const pages of [
      [unavailable, page],
      [page, unavailable],
    ]) {
      const result = await scrubTakeoverSecretInputsAcrossPages(pages);
      expect(result.unreadableFrame).toBe(true);
      expect(result.retry).toBeUndefined();
    }
  });

  it('keeps scrub clean when only a benign text node updates during scrub and no new fields appear', async () => {
    const { page } = createIsolatedPageHarness({
      initialInputs: [
        {
          backendNodeId: 10,
          attrs: { type: 'password', name: 'password' },
          value: 'clean-pw',
        },
      ],
      onScrubCall: ({ emitCdpEvent }) => {
        emitCdpEvent('DOM.childNodeInserted', {
          node: { nodeType: 3, nodeName: '#text' },
        });
      },
    });

    const scrub = await scrubPageSecretFields(page);
    expect(scrub).toEqual({ values: ['clean-pw'], expiry: [], clearedCount: 1, allCleared: true });
  });
});
