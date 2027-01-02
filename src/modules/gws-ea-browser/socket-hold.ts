import type { CDPSession, Page } from 'playwright-core';

import { bounded, coverPageTargets, pageTargetsReady } from './page-targets.js';

type Sites = ReadonlySet<string>;
interface Hold {
  readonly sites: Sites;
  readonly document: number;
}
/** Chrome says nothing when a replaced document's scripts, frames and workers have ended. */
const UNLOAD_WAIT_MS = 2_000;

function conditions(urlPattern: string, offline: boolean) {
  return { urlPattern, offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
}

/**
 * Keeps a held page's WebSockets on its sites. Chrome shows the document gate no WebSocket and the proxy only a
 * tunnel, so the limit is placed in the page's own targets.
 *
 * Chrome queues what a page sends on a limited socket and delivers it once the limit lifts, so an ended hold keeps
 * its limit until the document it was placed on has been replaced and has had time to unload. A cross-site frame's
 * limit ends with its target, so what such a frame queued can still leave while the frame unloads.
 */
export class SocketHold {
  private readonly sessions = new Set<CDPSession>();
  private readonly active = new Map<string, Hold>();
  private readonly ended = new Set<Hold>();
  private document = 0;
  private covering: Promise<void> | undefined;

  constructor(private readonly page: Page) {}

  /** Resolves once every live target of the page is limited; otherwise this hold is withdrawn and it rejects. */
  async place(authority: string, sites: Sites): Promise<void> {
    this.active.set(authority, { sites, document: this.document });
    try {
      this.covering ??= coverPageTargets(this.page, (session) => this.cover(session));
      await this.covering.catch((error: unknown) => {
        this.covering = undefined;
        throw error;
      });
      await this.apply();
      if (!(await pageTargetsReady(this.page))) throw new Error('A frame of this page cannot be limited');
    } catch (error) {
      this.active.delete(authority);
      this.refresh();
      throw error;
    }
  }

  release(authority: string): void {
    const hold = this.active.get(authority);
    if (!hold) return;
    this.active.delete(authority);
    this.ended.add(hold);
    if (hold.document !== this.document) this.liftAfterUnload([hold]);
  }

  private liftAfterUnload(holds: readonly Hold[]): void {
    setTimeout(() => {
      for (const hold of holds) this.ended.delete(hold);
      this.refresh();
    }, UNLOAD_WAIT_MS).unref();
  }

  private async cover(session: CDPSession): Promise<void> {
    // The page's own session is covered first and outlives every document in it.
    if (this.sessions.size === 0) {
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return;
        this.document++;
        this.liftAfterUnload([...this.ended]);
      });
      await bounded(session.send('Page.enable'));
    }
    this.sessions.add(session);
    session.once('close', () => this.sessions.delete(session));
    try {
      await this.limit(session);
    } catch (error) {
      this.sessions.delete(session);
      throw error;
    }
  }

  private limit(session: CDPSession): Promise<unknown> {
    const [first, ...rest] = [...this.active.values(), ...this.ended].map(({ sites }) => sites);
    const allowed = first ? [...first].filter((site) => rest.every((sites) => sites.has(site))) : [];
    return bounded(
      session.send('Network.emulateNetworkConditionsByRule', {
        // Chrome applies the first match.
        matchedNetworkConditions: first
          ? [
              ...allowed.flatMap((site) =>
                ['ws', 'wss'].map((scheme) => conditions(`${scheme}://{*.}?${site}:*/*`, false)),
              ),
              ...['ws', 'wss'].map((scheme) => conditions(`${scheme}://*:*/*`, true)),
            ]
          : [],
      }),
    );
  }

  private async apply(): Promise<void> {
    await Promise.all(
      [...this.sessions].map(async (session) => {
        try {
          await this.limit(session);
        } catch (error) {
          // A frame removed meanwhile takes its session with it; asking the page again lets that arrive.
          await pageTargetsReady(this.page);
          if (this.sessions.has(session)) throw error;
        }
      }),
    );
  }

  /** A limit that cannot be lifted only leaves the page without those sockets. */
  private refresh(): void {
    void this.apply().catch(() => undefined);
  }
}
