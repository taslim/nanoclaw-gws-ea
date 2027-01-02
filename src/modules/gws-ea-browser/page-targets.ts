import type { CDPSession, Frame, Page } from 'playwright-core';

interface PageTargetSettings {
  covered: Array<() => Promise<boolean>>;
  frameHosts: Array<() => Promise<Map<string, string> | undefined>>;
  /** Counts what can leave a finished check out of date: a frame arriving, navigating or losing its target. */
  changes: number;
  targetId?: string;
}
const settingsByPage = new WeakMap<Page, PageTargetSettings>();
function settingsFor(page: Page): PageTargetSettings {
  let settings = settingsByPage.get(page);
  if (!settings) {
    settings = { covered: [], frameHosts: [], changes: 0 };
    settingsByPage.set(page, settings);
  }
  return settings;
}

/** Whether every installed page-target setting covers every live out-of-process frame on `page`. */
export async function pageTargetsReady(page: Page): Promise<boolean> {
  const settings = settingsFor(page);
  // A frame can arrive or move to another process while a setting waits on its other frames, so look again.
  for (let pass = 0; pass < 5; pass++) {
    const before = settings.changes;
    if (!(await Promise.all(settings.covered.map((covered) => covered()))).every(Boolean)) return false;
    if (settings.changes === before) return true;
  }
  return false;
}

export const PROTOCOL_READ_TIMEOUT_MS = 2_000;

export function withinTime<T>(work: Promise<T>, ms: number, timeoutError?: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(timeoutError?.() ?? new Error(`No answer within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function bounded<T>(work: Promise<T>, ms = PROTOCOL_READ_TIMEOUT_MS): Promise<T> {
  return withinTime(work, ms);
}

/** Each frame id to the id of the target hosting it now; undefined when the page's targets cannot all be read. */
export async function pageTargetFrameHosts(page: Page): Promise<ReadonlyMap<string, string> | undefined> {
  for (const read of settingsFor(page).frameHosts) {
    const hosts = await read();
    if (hosts) return hosts;
  }
  return undefined;
}

/** Undefined until some setting covers the page. */
export function pageTargetId(page: Page): string | undefined {
  return settingsFor(page).targetId;
}

const ensuring = new WeakMap<Page, Promise<void>>();
/** A page with no setting yet gets sessions with none, so its frame trees stay readable. */
export async function ensurePageTargets(page: Page): Promise<void> {
  if (settingsFor(page).frameHosts.length) return;
  let pending = ensuring.get(page);
  if (!pending) {
    pending = coverPageTargets(page, async () => undefined).finally(() => ensuring.delete(page));
    ensuring.set(page, pending);
  }
  await pending;
}

export interface TreeFrame {
  id: string;
  parentId?: string;
  loaderId: string;
  url: string;
}
export interface FrameTreeNode {
  frame: TreeFrame;
  childFrames?: FrameTreeNode[];
}

export function frameTreeFrames(tree: FrameTreeNode): TreeFrame[] {
  return [tree.frame, ...(tree.childFrames ?? []).flatMap(frameTreeFrames)];
}

/** Playwright opens no CDP session for an in-process frame: its local root's session hosts it. */
export function sharesTargetSession(error: unknown): boolean {
  return error instanceof Error && error.message.includes('does not have a separate CDP session');
}

/**
 * A CDP session on the target hosting `frame`: its own, or for an in-process frame its nearest ancestor's,
 * with the frame that target is. Undefined when no frame up to the page has a session of its own. `ms`
 * bounds each attempt.
 */
export async function attachFrameTarget(
  frame: Frame,
  ms?: number,
): Promise<{ session: CDPSession; owner: Frame } | undefined> {
  for (let owner: Frame | null = frame; owner; owner = owner.parentFrame()) {
    try {
      const opening = frame.page().context().newCDPSession(owner);
      return { session: await (ms === undefined ? opening : withinTime(opening, ms)), owner };
    } catch (error) {
      if (!sharesTargetSession(error)) throw error;
    }
  }
  return undefined;
}

/**
 * One CDP session per target, opened together: the page's, first and under its main frame, and each
 * out-of-process frame's; an in-process frame shares its local root's. Any other frame that cannot be opened
 * fails the opening unless `leaveOut` leaves it unread; the page's own session never can be. Undefined on a
 * failure, every session opened detached again. Once `signal` aborts, no opening is waited for.
 */
export async function openTargetSessions(
  page: Page,
  leaveOut: (frame: Frame) => boolean,
  signal?: AbortSignal,
): Promise<Map<Frame, CDPSession> | undefined> {
  const frames = page.frames().filter((frame) => frame !== page.mainFrame());
  let stop = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error('The read stopped while its sessions opened'));
  });
  signal?.addEventListener('abort', stop, { once: true });
  const open = (target: Page | Frame): Promise<CDPSession> => {
    const opening = page.context().newCDPSession(target);
    return Promise.race([bounded(opening), stopped]).catch((error: unknown) => {
      // One that opens after its bound or the stop would stay attached, with nothing left to detach it.
      void opening.then((session) => session.detach()).catch(() => undefined);
      throw error;
    });
  };
  let opened: Array<PromiseSettledResult<CDPSession>>;
  try {
    opened = await Promise.allSettled([open(page), ...frames.map(open)]);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  const sessions = new Map<Frame, CDPSession>();
  let failed = false;
  opened.forEach((attempt, index) => {
    const frame = index === 0 ? page.mainFrame() : frames[index - 1];
    if (attempt.status === 'fulfilled') sessions.set(frame, attempt.value);
    else if (index === 0 || !(sharesTargetSession(attempt.reason) || leaveOut(frame))) failed = true;
  });
  if (!failed) return sessions;
  for (const session of sessions.values()) void session.detach().catch(() => undefined);
  return undefined;
}

/**
 * Chrome runs a cross-site frame as its own target, so a setting made on the page session never reaches it.
 * `setup` runs on the page session and on one session per live out-of-process frame until the page closes;
 * an in-process frame shares its local root's session.
 */
export async function coverPageTargets(page: Page, setup: (session: CDPSession) => Promise<void>): Promise<void> {
  const settings = settingsFor(page);
  const pageSession = await page.context().newCDPSession(page);
  try {
    settings.targetId ??= (await pageSession.send('Target.getTargetInfo')).targetInfo.targetId;
    await setup(pageSession);
  } catch (error) {
    // The page that left the setup unanswered may leave this unanswered too.
    void pageSession.detach().catch(() => undefined);
    throw error;
  }
  let closed = false;
  const frameSessions = new Set<CDPSession>();
  const frames = new Map<Frame, Promise<boolean>>();
  const attach = async (
    frame: Frame,
    ended: () => void,
  ): Promise<'own' | 'shared' | 'gone' | 'missing' | 'uncovered'> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed || frame.isDetached()) return 'gone';
      let frameSession: CDPSession;
      try {
        frameSession = await page.context().newCDPSession(frame);
        // eslint-disable-next-line no-catch-all/no-catch-all -- Any other attach failure is retried, then reported uncovered.
      } catch (error) {
        if (sharesTargetSession(error)) return 'shared';
        if (error instanceof Error && error.message.includes('No target with given id found')) return 'missing';
        continue;
      }
      let live = true;
      let ready = false;
      frameSession.once('close', () => {
        live = false;
        frameSessions.delete(frameSession);
        if (ready) ended();
      });
      frameSessions.add(frameSession);
      const applied = await setup(frameSession).then(
        () => true,
        () => false,
      );
      if (applied && live && !closed) {
        ready = true;
        return 'own';
      }
      // A session lost here may mean the frame moved to another process, so ask again rather than take it as gone.
      frameSessions.delete(frameSession);
      void frameSession.detach().catch(() => undefined);
    }
    return closed || frame.isDetached() ? 'gone' : 'uncovered';
  };
  const cover = (frame: Frame): Promise<boolean> => {
    if (closed || frame === page.mainFrame() || frame.isDetached()) return Promise.resolve(true);
    const existing = frames.get(frame);
    if (existing) return existing;
    const covering: Promise<boolean> = attach(frame, () => {
      settings.changes++;
      if (frames.get(frame) === covering) frames.delete(frame);
      if (!closed && !frame.isDetached()) void cover(frame);
    }).then((coverage) => {
      if (coverage !== 'own' && frames.get(frame) === covering) frames.delete(frame);
      // Removed or moving to another process, and its event may not have arrived: a check under way looks again.
      if (coverage === 'missing') settings.changes++;
      return coverage !== 'uncovered';
    });
    frames.set(frame, covering);
    return covering;
  };
  const covered = async (): Promise<boolean> => (await Promise.all(page.frames().map(cover))).every(Boolean);
  const coverChanged = (frame: Frame): void => {
    settings.changes++;
    void cover(frame);
  };
  page.on('frameattached', coverChanged);
  page.on('framenavigated', coverChanged);
  page.once('close', () => {
    closed = true;
    page.off('frameattached', coverChanged);
    page.off('framenavigated', coverChanged);
    for (const session of [pageSession, ...frameSessions]) void session.detach().catch(() => undefined);
    frameSessions.clear();
  });
  const frameHosts = async (): Promise<Map<string, string> | undefined> => {
    if (!(await covered())) return undefined;
    const sessions = [pageSession, ...frameSessions];
    const trees = await Promise.all(
      sessions.map((session) =>
        withinTime(session.send('Page.getFrameTree'), PROTOCOL_READ_TIMEOUT_MS).then(
          ({ frameTree }) => frameTree as FrameTreeNode,
          () => (session !== pageSession && !frameSessions.has(session) ? null : undefined),
        ),
      ),
    );
    const hosts = new Map<string, string>();
    for (const tree of trees) {
      if (tree === undefined) return undefined;
      if (tree === null) continue;
      const host = tree.frame.id;
      for (const frame of frameTreeFrames(tree)) hosts.set(frame.id, host);
    }
    return hosts;
  };
  settings.covered.push(covered);
  settings.frameHosts.push(frameHosts);
  await covered();
}
