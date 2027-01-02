import { EventEmitter } from 'node:events';
import type { Frame, Page } from 'playwright-core';
import { expect, it } from 'vitest';

import { SocketHold } from './socket-hold.js';

const LIMIT = 'Network.emulateNetworkConditionsByRule';
interface Rules {
  matchedNetworkConditions: Array<{ urlPattern: string; offline: boolean }>;
}

/** One target's session, remembering the sites its page may still open sockets to. */
function target() {
  const state = { fails: false, reachable: undefined as string[] | undefined };
  const session = Object.assign(new EventEmitter(), {
    detach: async () => undefined,
    send: async (method: string, params?: unknown) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page' } };
      if (method !== LIMIT) return {};
      if (state.fails) throw new Error('Not limited');
      state.reachable = (params as Rules).matchedNetworkConditions
        .filter(({ offline, urlPattern }) => !offline && urlPattern.startsWith('wss:'))
        .map(({ urlPattern }) => urlPattern);
      return {};
    },
  });
  return { state, session };
}

/** A page whose sessions open as `open` says, given each frame. */
function pageOf(
  frames: Frame[],
  main: ReturnType<typeof target>,
  open: (frame: Frame) => unknown,
): Page & EventEmitter {
  return Object.assign(new EventEmitter(), {
    frames: () => frames.slice(),
    mainFrame: () => frames[0],
    context: () => ({
      newCDPSession: async (owner: unknown) => (frames.includes(owner as Frame) ? open(owner as Frame) : main.session),
    }),
  }) as unknown as Page & EventEmitter;
}
const frame = (): Frame => ({ isDetached: () => false }) as unknown as Frame;

it('puts every frame back to the earlier limit when a later hold cannot limit them all', async () => {
  const main = target();
  const child = target();
  const sockets = new SocketHold(pageOf([frame(), frame()], main, () => child.session));
  await sockets.place('first', new Set(['shop.example', 'pay.example']));
  child.state.fails = true;
  await expect(sockets.place('second', new Set(['pay.example']))).rejects.toThrow('Not limited');
  child.state.fails = false;
  const both = ['wss://{*.}?shop.example:*/*', 'wss://{*.}?pay.example:*/*'];
  await expect.poll(() => main.state.reachable).toEqual(both);
  expect(child.state.reachable).toEqual(both);
});

it('refuses a hold when a frame that attached during its last check cannot be limited', async () => {
  const late = target();
  late.state.fails = true;
  const frames = [frame(), frame()];
  const inProcess = frames[1];
  let probes = 0;
  const page: Page & EventEmitter = pageOf(frames, target(), (owner) => {
    if (owner !== inProcess) return late.session;
    if (++probes === 2) {
      const arrived = frame();
      frames.push(arrived);
      page.emit('frameattached', arrived);
    }
    throw new Error('This frame does not have a separate CDP session');
  });
  await expect(new SocketHold(page).place('fill', new Set(['shop.example']))).rejects.toThrow('cannot be limited');
});
