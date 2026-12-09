import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import type { CDPSession, Frame, Page } from 'playwright-core';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import { getDb } from '../../db/connection.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { isPrincipalWebIdentity, type VerifiedWebIdentity } from '../gws-ea-web/access.js';
import type { WebUpgradeHandler } from '../gws-ea-web/mounts.js';
import { readWebPolicy, webPolicyDigest, type WebPolicy, type WebPolicyFile } from '../gws-ea-web/policy.js';
import { refuseUpgrade } from '../gws-ea-web/server.js';
import type { BrowserExecutionContext } from './actions.js';
import {
  ensureBrowserNavigationGuard,
  registrableSite,
  type BrowserNavigationGuard,
  type NavigationRefusal,
  type ScriptRefusalRule,
  type TakeoverScriptRefusal,
} from './commit-classifier.js';
import { closeFreeDialog } from './free-press.js';
import { SiteLeaseStore } from './leases.js';
import { resetPageObservation } from './observe.js';
import { collectSecretFields, pageHostnameIsPrivate, redactPageText, sanitizeBrowserUrl } from './page-privacy.js';
import { settleActiveTakeover, type TakeoverSessionHooks, type TakeoverTeardownResult } from './takeover-approval.js';
import {
  clearTakeoverGrace,
  getChallengeStopByTakeoverId,
  isTerminalTakeoverStatus,
  type ActiveTakeoverTerminalStatus,
  type ChallengeStop,
} from './takeover-store.js';

/** Raw 192-bit base64url token regex source emitted by `randomBytes(24).toString('base64url')`. */
export const TAKEOVER_ID_SOURCE = '[A-Za-z0-9_-]{32}';
/** Strict 192-bit base64url token format emitted by `randomBytes(24).toString('base64url')`. */
export const TAKEOVER_ID_PATTERN = new RegExp(`^${TAKEOVER_ID_SOURCE}$`, 'u');

const WS_PATH_PATTERN = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})\\/ws$`, 'u');
const MAX_CLIENT_PAYLOAD_BYTES = 8_192;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;
const BACKPRESSURE_ACK_DELAY_MS = 120;
const HEARTBEAT_INTERVAL_MS = 25_000;
const FORCE_TERMINATE_MS = 1_500;
const SETTLE_RETRY_MS = 150;
const INPUT_DRAIN_MS = 1_000;
const RATE_WINDOW_MS = 1_000;
const MAX_DISCRETE_EVENTS_PER_SEC = 40;
const MAX_CONTINUOUS_EVENTS_PER_SEC = 200;
const MAX_QUEUED_INPUT_EVENTS = 64;
const MAX_COORDINATE_BOUND = 16_384;
const MAX_TEXT_LENGTH = 512;
const MAX_WHEEL_DELTA = 2_000;
const DEFAULT_VIEWPORT_WIDTH = 1_280;
const DEFAULT_VIEWPORT_HEIGHT = 800;
const SCREENCAST_MAX_DIM = 1_280;
const SCREENCAST_QUALITY = 75;
const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });

type MouseButtonName = 'left' | 'middle' | 'right';
type AllowedCommandName = 'selectAll' | 'undo' | 'redo';

interface KeyDescriptor {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
}

const KEY_DESCRIPTORS: Readonly<Record<string, KeyDescriptor>> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
  Control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
};

const ALLOWED_COMMANDS: ReadonlySet<string> = new Set<AllowedCommandName>(['selectAll', 'undo', 'redo']);

const BUTTON_MASKS: Readonly<Record<MouseButtonName, number>> = {
  left: 1,
  right: 2,
  middle: 4,
};

type ClientMessage =
  | {
      readonly type: 'pointerdown';
      readonly x: number;
      readonly y: number;
      readonly button: MouseButtonName;
      readonly clickCount: 1 | 2 | 3;
    }
  | { readonly type: 'pointermove'; readonly x: number; readonly y: number }
  | {
      readonly type: 'pointerup';
      readonly x: number;
      readonly y: number;
      readonly button: MouseButtonName;
      readonly clickCount: 1 | 2 | 3;
    }
  | { readonly type: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  | {
      readonly type: 'key';
      readonly descriptor: KeyDescriptor;
      readonly action: 'press' | 'down' | 'up';
      readonly modifiers: number;
    }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'command'; readonly name: AllowedCommandName }
  | { readonly type: 'back' }
  | { readonly type: 'reload' };

interface HeldKeyEntry {
  readonly descriptor: KeyDescriptor;
  readonly modifiers: number;
}

interface PendingPointerMove {
  readonly x: number;
  readonly y: number;
  readonly button: 'left' | 'middle' | 'right' | 'none';
  readonly mask: number;
}

interface PendingWheel {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
}

interface StreamingViewer {
  readonly phase: 'streaming';
  readonly viewerId: number;
  readonly ws: WebSocket;
  readonly wss: WebSocketServer;
  readonly identity: VerifiedWebIdentity;
  readonly policyDigest: string;
  readonly navScope: { readonly pop: () => void };
  readonly heartbeatTimer: NodeJS.Timeout;
  awaitingPong: boolean;
  advertisedViewportWidth: number;
  advertisedViewportHeight: number;
  lastCanGoBack: boolean;
  readonly heldButtons: Set<MouseButtonName>;
  readonly heldKeys: Map<string, HeldKeyEntry>;
  readonly dispatchedButtons: Set<MouseButtonName>;
  readonly dispatchedKeys: Map<string, HeldKeyEntry>;
  lastPointerX: number;
  lastPointerY: number;
  dispatchedPointerX: number;
  dispatchedPointerY: number;
  readonly discreteTimestamps: number[];
  readonly continuousTimestamps: number[];
  readonly inputItems: Array<(cdp: CDPSession) => Promise<void>>;
  pendingMove: PendingPointerMove | undefined;
  pendingWheel: PendingWheel | undefined;
  inputDraining: boolean;
  inputDrainPromise: Promise<void>;
}

type StreamState =
  | { readonly phase: 'awaiting_connection' }
  | StreamingViewer
  | { readonly phase: 'paused' }
  | { readonly phase: 'closed' };

interface LiveTakeoverSession {
  readonly stopId: string;
  readonly takeoverId: string;
  readonly jobId: string;
  readonly initialSite: string;
  challengePostOriginPath: string | undefined;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly page: Page;
  readonly guard: BrowserNavigationGuard;
  cdp: CDPSession | undefined;
  cdpPromise: Promise<CDPSession | undefined> | undefined;
  screencastActive: boolean;
  screencastStarting: boolean;
  hasScreencastDimensions: boolean;
  navEpoch: number;
  viewportWidth: number;
  viewportHeight: number;
  hadViewer: boolean;
  stream: StreamState;
  cleanupQueue: Promise<void>;
  toolbarQueue: Promise<void>;
  readonly detachPageListeners: () => void;
}

export interface TakeoverSessionManagerOptions {
  readonly heartbeatIntervalMs?: number;
  readonly settleRetryMs?: number;
  readonly readPolicy?: () => Promise<WebPolicy>;
  readonly isPrincipal?: (email: string | undefined) => Promise<boolean>;
  readonly ensureGuard?: (page: Page) => Promise<BrowserNavigationGuard>;
  readonly onPageClosed?: (stopId: string) => Promise<void> | void;
  readonly onExpired?: (stopId: string) => Promise<void> | void;
}

function buttonMask(held: ReadonlySet<MouseButtonName>): number {
  let mask = 0;
  for (const button of held) mask |= BUTTON_MASKS[button];
  return mask;
}

function primaryHeldButton(held: ReadonlySet<MouseButtonName>): 'left' | 'middle' | 'right' | 'none' {
  if (held.has('left')) return 'left';
  if (held.has('right')) return 'right';
  if (held.has('middle')) return 'middle';
  return 'none';
}

function closeSocketBounded(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === WebSocket.CLOSED) return;
  try {
    ws.close(code, reason);
    // eslint-disable-next-line no-catch-all/no-catch-all -- closing a half-dead socket must fall back to terminate
  } catch {
    ws.terminate();
    return;
  }
  const timer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
  }, FORCE_TERMINATE_MS);
  timer.unref();
  ws.once('close', () => clearTimeout(timer));
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
    // eslint-disable-next-line no-catch-all/no-catch-all -- closed/errored sockets are cleaned up by their close handler
  } catch {
    // ignore send error on closing socket
  }
}

function sendNavigationRefusedToast(ws: WebSocket, classification: NavigationRefusal): void {
  let message: string;
  switch (classification) {
    case 'site_busy':
      message = 'Another browser errand is currently using that site.';
      break;
    case 'purchase_control':
      message = 'Payment and order submissions are blocked during this security check.';
      break;
    case 'account_security':
      message = 'Account security pages are blocked during this security check.';
      break;
    case 'speaks_as_principal':
      message = 'Messaging and posting pages are blocked during this security check.';
      break;
    default:
      message = 'That navigation is not allowed during this security check.';
      break;
  }
  sendJson(ws, { type: 'toast', code: classification, message });
}

function sendScriptRefusedToast(ws: WebSocket, rule: ScriptRefusalRule): void {
  let message: string;
  switch (rule) {
    case 'purchase_control':
      message = 'A payment or order request was blocked during this security check.';
      break;
    case 'account_security':
      message = 'An account security request was blocked during this security check.';
      break;
    case 'speaks_as_principal':
      message = 'A messaging or posting request was blocked during this security check.';
      break;
  }
  sendJson(ws, { type: 'toast', code: rule, message });
}

function safeRefusedPathname(page: Page, pathname: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return '[redacted]';
  }
  const safeRaw = stripUnsafeChars(pathname);
  const safeDecoded = stripUnsafeChars(decoded);
  if (
    redactPageText(page, pathname) !== pathname ||
    redactPageText(page, decoded) !== decoded ||
    redactPageText(page, safeRaw) !== safeRaw ||
    redactPageText(page, safeDecoded) !== safeDecoded
  ) {
    return '[redacted]';
  }
  return safeRaw;
}

function safeRefusedRequestTarget(page: Page, rawUrl: string): { readonly host: string; readonly pathname: string } {
  if (!URL.canParse(rawUrl)) return { host: '[invalid]', pathname: '' };
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { host: '[non-http]', pathname: '' };
  const asciiHost = stripUnsafeChars(parsed.hostname);
  const hostPrivate = pageHostnameIsPrivate(page, asciiHost) || redactPageText(page, asciiHost) !== asciiHost;
  const host = hostPrivate ? '[redacted]' : asciiHost;
  return { host, pathname: safeRefusedPathname(page, parsed.pathname) };
}

export function stripUnsafeChars(value: string): string {
  let out = '';
  for (const ch of value.replace(BIDI_MARKS, '')) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && (code < 0x7f || code > 0x9f)) out += ch;
  }
  return out;
}

function previousNavigableEntry(
  history:
    | { readonly currentIndex: number; readonly entries: ReadonlyArray<{ readonly id: number; readonly url: string }> }
    | undefined,
): { readonly id: number; readonly url: string } | undefined {
  if (!history || history.currentIndex <= 0) return undefined;
  const entry = history.entries[history.currentIndex - 1];
  return entry !== undefined && entry.url !== 'about:blank' && entry.url !== '' ? entry : undefined;
}

async function dispatchKey(
  cdp: CDPSession,
  type: 'rawKeyDown' | 'char' | 'keyUp',
  descriptor: KeyDescriptor,
  modifiers: number,
): Promise<void> {
  await cdp.send('Input.dispatchKeyEvent', {
    type,
    ...(type === 'char' && descriptor.text !== undefined
      ? { text: descriptor.text, unmodifiedText: descriptor.text }
      : {}),
    key: descriptor.key,
    code: descriptor.code,
    windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    modifiers,
  });
}

function challengeOriginPath(rawUrl: string): string | undefined {
  if (!URL.canParse(rawUrl)) return undefined;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  return `${parsed.origin}${parsed.pathname}`;
}

function decodeUtf8Frame(data: RawData): string | undefined {
  const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  try {
    return FATAL_UTF8.decode(buffer);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function parseButton(raw: unknown): MouseButtonName | undefined {
  if (raw === undefined) return 'left';
  if (raw === 'left' || raw === 'middle' || raw === 'right') return raw;
  return undefined;
}

function parseClickCount(raw: unknown): 1 | 2 | 3 | undefined {
  if (raw === undefined) return 1;
  if (raw === 1 || raw === 2 || raw === 3) return raw;
  return undefined;
}

function parseCoordinate(raw: unknown, max: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < 0 || raw > MAX_COORDINATE_BOUND) return undefined;
  return Math.min(raw, max);
}

function parseClientMessage(rawText: string, viewportWidth: number, viewportHeight: number): ClientMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined;

  switch (parsed.type) {
    case 'pointerdown':
    case 'pointerup': {
      const x = parseCoordinate(parsed.x, viewportWidth);
      const y = parseCoordinate(parsed.y, viewportHeight);
      const button = parseButton(parsed.button);
      const clickCount = parseClickCount(parsed.clickCount);
      if (x === undefined || y === undefined || !button || !clickCount) return undefined;
      return { type: parsed.type, x, y, button, clickCount };
    }
    case 'pointermove': {
      const x = parseCoordinate(parsed.x, viewportWidth);
      const y = parseCoordinate(parsed.y, viewportHeight);
      if (x === undefined || y === undefined) return undefined;
      return { type: 'pointermove', x, y };
    }
    case 'wheel': {
      const x = parseCoordinate(parsed.x, viewportWidth);
      const y = parseCoordinate(parsed.y, viewportHeight);
      if (
        x === undefined ||
        y === undefined ||
        typeof parsed.deltaX !== 'number' ||
        !Number.isFinite(parsed.deltaX) ||
        typeof parsed.deltaY !== 'number' ||
        !Number.isFinite(parsed.deltaY)
      ) {
        return undefined;
      }
      const deltaX = Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, parsed.deltaX));
      const deltaY = Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, parsed.deltaY));
      return { type: 'wheel', x, y, deltaX, deltaY };
    }
    case 'key': {
      if (typeof parsed.key !== 'string') return undefined;
      const descriptor = KEY_DESCRIPTORS[parsed.key];
      if (!descriptor) return undefined;
      const action = parsed.action ?? 'press';
      if (action !== 'press' && action !== 'down' && action !== 'up') return undefined;
      const modifiers = parsed.modifiers ?? 0;
      if (typeof modifiers !== 'number' || !Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) {
        return undefined;
      }
      return { type: 'key', descriptor, action, modifiers };
    }
    case 'text': {
      if (
        typeof parsed.text !== 'string' ||
        parsed.text.length === 0 ||
        parsed.text.length > MAX_TEXT_LENGTH ||
        parsed.text.includes('\0')
      ) {
        return undefined;
      }
      return { type: 'text', text: parsed.text };
    }
    case 'command': {
      if (typeof parsed.name !== 'string' || !ALLOWED_COMMANDS.has(parsed.name)) return undefined;
      return { type: 'command', name: parsed.name as AllowedCommandName };
    }
    case 'back':
      return { type: 'back' };
    case 'reload':
      return { type: 'reload' };
    default:
      return undefined;
  }
}

function checkRateLimit(timestamps: number[], maxPerSecond: number, now: number): boolean {
  const cutoff = now - RATE_WINDOW_MS;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
  if (timestamps.length >= maxPerSecond) return false;
  timestamps.push(now);
  return true;
}

/**
 * Coordinates all in-memory live CDP screencast bridges and WebSocket viewers for active principal takeovers.
 */
export class TakeoverSessionManager {
  private readonly sessionsByTakeoverId = new Map<string, LiveTakeoverSession>();
  private readonly sessionsByStopId = new Map<string, LiveTakeoverSession>();
  private readonly activeServers = new Set<WebSocketServer>();
  private readonly heartbeatIntervalMs: number;
  private readonly settleRetryMs: number;
  private readonly readPolicy: () => Promise<WebPolicy>;
  private readonly isPrincipal: (email: string | undefined) => Promise<boolean>;
  private readonly ensureGuard: (page: Page) => Promise<BrowserNavigationGuard>;
  private readonly onPageClosed: (stopId: string) => Promise<void> | void;
  private readonly onExpired: (stopId: string) => Promise<void> | void;
  private nextViewerId = 0;

  constructor(options: TakeoverSessionManagerOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.settleRetryMs = options.settleRetryMs ?? SETTLE_RETRY_MS;
    this.readPolicy = options.readPolicy ?? readWebPolicy;
    this.isPrincipal = options.isPrincipal ?? isPrincipalWebIdentity;
    this.ensureGuard = options.ensureGuard ?? ensureBrowserNavigationGuard;
    this.onPageClosed =
      options.onPageClosed ??
      ((stopId) => {
        void settleActiveTakeover(stopId, 'disconnected').catch((error: unknown) => {
          log.warn('Failed to settle takeover after page close', { stopId, error: String(error) });
        });
      });
    this.onExpired =
      options.onExpired ??
      ((stopId) => {
        void settleActiveTakeover(stopId, 'expired').catch((error: unknown) => {
          log.warn('Failed to settle expired takeover on heartbeat', { stopId, error: String(error) });
        });
      });
  }

  /** Hooks consumed by `takeover-approval.ts` via `configureTakeoverSessionHooks`. */
  get hooks(): TakeoverSessionHooks {
    return {
      onActivate: (stop, page) => this.activate(stop, page),
      onSettle: (stop, outcome, options) => this.onSettle(stop, outcome, options),
      closeAll: () => this.closeAll(),
    };
  }

  /** True while an in-memory live CDP takeover session exists for `takeoverId`. */
  hasLiveSession(takeoverId: string): boolean {
    const session = this.sessionsByTakeoverId.get(takeoverId);
    return session !== undefined && session.stream.phase !== 'closed' && !session.page.isClosed();
  }

  /** Registers an active takeover tab, enables browser-level payment-script blocking, and listens for tab close. */
  async activate(stop: ChallengeStop, page: Page): Promise<void> {
    if (!stop.takeover_id || !stop.expires_at) {
      throw new Error('Cannot activate takeover session without token or expiry.');
    }
    const existing = this.sessionsByStopId.get(stop.id);
    if (existing && existing.stream.phase !== 'closed') return;

    const guard = await this.ensureGuard(page);

    const onClose = (): void => {
      if (session.stream.phase === 'closed') return;
      void this.onPageClosed(stop.id);
    };
    const onFrameNavigated = (frame: Frame): void => {
      if (frame !== page.mainFrame()) return;
      if (
        session.challengePostOriginPath !== undefined &&
        challengeOriginPath(frame.url()) !== session.challengePostOriginPath
      ) {
        session.challengePostOriginPath = undefined;
      }
      if (session.stream.phase !== 'streaming') return;
      const viewerId = session.stream.viewerId;
      void this.refreshStateAndScreenshot(session, viewerId);
    };
    page.on('close', onClose);
    page.on('framenavigated', onFrameNavigated);

    const session: LiveTakeoverSession = {
      stopId: stop.id,
      takeoverId: stop.takeover_id,
      jobId: stop.job_id,
      initialSite: stop.site,
      challengePostOriginPath: challengeOriginPath(stop.url),
      expiresAt: stop.expires_at,
      expiresAtMs: Date.parse(stop.expires_at),
      page,
      guard,
      cdp: undefined,
      cdpPromise: undefined,
      screencastActive: false,
      screencastStarting: false,
      hasScreencastDimensions: false,
      navEpoch: 0,
      viewportWidth: DEFAULT_VIEWPORT_WIDTH,
      viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
      hadViewer: false,
      stream: { phase: 'awaiting_connection' },
      cleanupQueue: Promise.resolve(),
      toolbarQueue: Promise.resolve(),
      detachPageListeners() {
        page.off('close', onClose);
        page.off('framenavigated', onFrameNavigated);
      },
    };

    guard.setTakeoverScriptBlocking(true, {
      onRefused: (refusal: TakeoverScriptRefusal) => {
        const target = safeRefusedRequestTarget(session.page, refusal.url);
        log.warn('Blocked script request during takeover', {
          stopId: session.stopId,
          jobId: session.jobId,
          rule: refusal.rule,
          method: refusal.method,
          resource: refusal.resource,
          host: target.host,
          pathname: target.pathname,
        });
        if (session.stream.phase === 'streaming') {
          sendScriptRefusedToast(session.stream.ws, refusal.rule);
        }
      },
    });

    this.sessionsByStopId.set(stop.id, session);
    this.sessionsByTakeoverId.set(stop.takeover_id, session);
  }

  /** Builds a `WebUpgradeHandler` for `PrincipalPageMount.upgrade` with bounded Node #53536 shutdown. */
  createUpgradeHandler(config: WebPolicyFile): WebUpgradeHandler {
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: MAX_CLIENT_PAYLOAD_BYTES,
    });
    const policyDigest = webPolicyDigest(config);
    this.activeServers.add(wss);

    return {
      handle: (request: IncomingMessage, socket: Duplex, head: Buffer, identity: VerifiedWebIdentity) => {
        const rawPath = (request.url ?? '').split('?', 1)[0];
        const match = WS_PATH_PATTERN.exec(rawPath);
        if (!match) {
          refuseUpgrade(socket);
          return;
        }
        const takeoverId = match[1];
        const live = this.sessionsByTakeoverId.get(takeoverId);
        if (live && live.stream.phase !== 'closed' && !live.page.isClosed()) {
          wss.handleUpgrade(request, socket, head, (ws) => {
            this.attachViewer(live, ws, wss, identity, policyDigest);
          });
          return;
        }
        void this.handleNonLiveUpgrade(wss, takeoverId, request, socket, head);
      },
      close: async () => {
        this.activeServers.delete(wss);
        await this.closeWebSocketServer(wss);
      },
    };
  }

  private async handleNonLiveUpgrade(
    wss: WebSocketServer,
    takeoverId: string,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const ignoreSocketError = (): void => undefined;
    socket.on('error', ignoreSocketError);
    /* eslint-disable no-catch-all/no-catch-all -- any lookup error fails closed with 404 */
    try {
      const stop = await getChallengeStopByTakeoverId(getDb(), takeoverId);
      if (socket.destroyed) return;
      if (stop && isTerminalTakeoverStatus(stop.status)) {
        socket.off('error', ignoreSocketError);
        wss.handleUpgrade(request, socket, head, (ws) => {
          ws.on('error', () => undefined);
          sendJson(ws, { type: 'ended', status: stop.status });
          closeSocketBounded(ws, 4410, 'Takeover ended');
        });
        return;
      }
      socket.off('error', ignoreSocketError);
      refuseUpgrade(socket);
    } catch {
      socket.off('error', ignoreSocketError);
      refuseUpgrade(socket);
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private async closeWebSocketServer(wss: WebSocketServer): Promise<void> {
    const pauseTasks: Promise<void>[] = [];
    for (const session of this.sessionsByStopId.values()) {
      if (session.stream.phase === 'streaming' && session.stream.wss === wss) {
        pauseTasks.push(
          this.pauseViewer(session, session.stream.viewerId, {
            kind: 'close',
            code: 1001,
            reason: 'Server shutting down',
          }),
        );
      }
    }
    for (const client of wss.clients) {
      closeSocketBounded(client, 1001, 'Server shutting down');
    }
    await Promise.allSettled(pauseTasks);
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  }

  private attachViewer(
    session: LiveTakeoverSession,
    ws: WebSocket,
    wss: WebSocketServer,
    identity: VerifiedWebIdentity,
    policyDigest: string,
  ): void {
    if (session.stream.phase === 'closed' || session.page.isClosed()) {
      ws.on('error', () => undefined);
      sendJson(ws, { type: 'ended', status: 'disconnected' });
      closeSocketBounded(ws, 4410, 'Takeover ended');
      return;
    }
    if (this.isExpired(session)) {
      ws.on('error', () => undefined);
      sendJson(ws, { type: 'ended', status: 'expired' });
      closeSocketBounded(ws, 4410, 'Takeover expired');
      void this.onExpired(session.stopId);
      return;
    }

    session.hadViewer = true;
    const previous = session.stream;
    const viewerId = ++this.nextViewerId;

    if (previous.phase === 'streaming') {
      previous.inputItems.length = 0;
      previous.pendingMove = undefined;
      previous.pendingWheel = undefined;
      clearInterval(previous.heartbeatTimer);
      previous.navScope.pop();
      this.enqueueSyntheticReleases(session, previous);
    }

    session.navEpoch += 1;
    const scopeEpoch = session.navEpoch;
    const navScope = session.guard.pushPolicyScope({
      leasedSite: registrableSite(session.page.url()) ?? session.initialSite,
      blockUnadmittedTopLevelPost: true,
      get admitChallengePostOriginPath() {
        return session.challengePostOriginPath;
      },
      onChallengePostAdmitted: () => {
        session.challengePostOriginPath = undefined;
      },
      isAborted: () => session.navEpoch !== scopeEpoch || session.stream.phase !== 'streaming',
      beforeNavigate: async (url, document) => {
        if (session.navEpoch !== scopeEpoch || session.stream.phase !== 'streaming') return 'blocked_address';
        if (!document.topLevel) return 'ordinary';
        const targetSite = registrableSite(url.href);
        if (!targetSite) return 'blocked_address';
        const lease = await new SiteLeaseStore(getDb()).tryAcquireForTakeover(session.jobId, url.href);
        if (!lease.acquired) {
          return lease.reason === 'site_busy' ? 'site_busy' : 'blocked_address';
        }
        return 'ordinary';
      },
      onRefused: (classification) => {
        if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
        sendNavigationRefusedToast(session.stream.ws, classification);
      },
    });

    const heartbeatTimer = setInterval(() => {
      void this.runHeartbeat(session, viewerId);
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref();

    const viewer: StreamingViewer = {
      phase: 'streaming',
      viewerId,
      ws,
      wss,
      identity,
      policyDigest,
      navScope,
      heartbeatTimer,
      awaitingPong: false,
      advertisedViewportWidth: 0,
      advertisedViewportHeight: 0,
      lastCanGoBack: false,
      heldButtons: new Set(),
      heldKeys: new Map(),
      dispatchedButtons: new Set(),
      dispatchedKeys: new Map(),
      lastPointerX: 0,
      lastPointerY: 0,
      dispatchedPointerX: 0,
      dispatchedPointerY: 0,
      discreteTimestamps: [],
      continuousTimestamps: [],
      inputItems: [],
      pendingMove: undefined,
      pendingWheel: undefined,
      inputDraining: false,
      inputDrainPromise: Promise.resolve(),
    };
    session.stream = viewer;

    if (previous.phase === 'streaming') {
      sendJson(previous.ws, { type: 'replaced' });
      closeSocketBounded(previous.ws, 4009, 'Replaced by another viewer');
    }

    ws.on('pong', () => {
      if (session.stream.phase === 'streaming' && session.stream.viewerId === viewerId) {
        session.stream.awaitingPong = false;
      }
    });
    ws.on('message', (data, isBinary) => {
      this.handleClientMessage(session, viewerId, data, isBinary);
    });
    ws.on('close', () => {
      if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
      void this.pauseViewer(session, viewerId, { kind: 'none' });
    });
    ws.on('error', () => {
      if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
      void this.pauseViewer(session, viewerId, { kind: 'terminate' });
    });

    void this.startViewerStream(session, viewerId);
  }

  private async ensureCdp(session: LiveTakeoverSession): Promise<CDPSession | undefined> {
    if (session.stream.phase === 'closed' || session.page.isClosed()) return undefined;
    if (session.cdp) return session.cdp;
    if (session.cdpPromise) return session.cdpPromise;
    const pending = (async (): Promise<CDPSession | undefined> => {
      const cdp = await session.page.context().newCDPSession(session.page);
      if (session.stream.phase === 'closed' || session.page.isClosed()) {
        await cdp.detach().catch(() => undefined);
        return undefined;
      }
      cdp.on('Page.screencastFrame', (event) => {
        this.handleScreencastFrame(session, event);
      });
      session.cdp = cdp;
      return cdp;
    })();
    session.cdpPromise = pending;
    try {
      return await pending;
    } finally {
      if (session.cdpPromise === pending) session.cdpPromise = undefined;
    }
  }

  private async startViewerStream(session: LiveTakeoverSession, viewerId: number): Promise<void> {
    /* eslint-disable no-catch-all/no-catch-all -- CDP attach failure pauses this viewer cleanly without crashing the host */
    try {
      const cdp = await this.ensureCdp(session);
      if (!cdp || session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
      if (this.isExpired(session)) {
        this.expireViewer(session, viewerId);
        return;
      }
      this.pumpViewerInput(session, session.stream);

      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) {
        if (session.stream.phase !== 'streaming') {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
        }
        return;
      }
      if (this.isExpired(session)) {
        this.expireViewer(session, viewerId);
        return;
      }

      if (!session.screencastActive && !session.screencastStarting) {
        session.screencastStarting = true;
        try {
          await cdp.send('Page.startScreencast', {
            format: 'jpeg',
            quality: SCREENCAST_QUALITY,
            maxWidth: SCREENCAST_MAX_DIM,
            maxHeight: SCREENCAST_MAX_DIM,
            everyNthFrame: 1,
          });
          session.screencastActive = true;
        } catch (error) {
          session.screencastActive = false;
          throw error;
        } finally {
          session.screencastStarting = false;
        }
        if (session.stream.phase !== 'streaming') {
          session.screencastActive = false;
          await cdp.send('Page.stopScreencast').catch(() => undefined);
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
          return;
        }
        if (session.stream.viewerId !== viewerId) return;
      }

      await this.refreshStateAndScreenshot(session, viewerId);
    } catch (error) {
      log.warn('Failed to start takeover screencast stream', { stopId: session.stopId, error: String(error) });
      if (session.stream.phase === 'streaming' && session.stream.viewerId === viewerId) {
        await this.pauseViewer(session, viewerId, { kind: 'close', code: 1011, reason: 'Stream unavailable' });
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private async refreshStateAndScreenshot(session: LiveTakeoverSession, viewerId: number): Promise<void> {
    const cdp = session.cdp;
    if (!cdp || !this.isActiveViewer(session, viewerId)) return;

    /* eslint-disable no-catch-all/no-catch-all -- transient CDP metric/screenshot failures must not crash the bridge */
    try {
      const [metrics, history] = await Promise.all([
        cdp.send('Page.getLayoutMetrics').catch(() => undefined),
        cdp.send('Page.getNavigationHistory').catch(() => undefined),
      ]);
      if (!this.isActiveViewer(session, viewerId) || session.stream.phase !== 'streaming') return;

      if (!session.hasScreencastDimensions) {
        const viewport = metrics?.layoutViewport ?? metrics?.cssLayoutViewport ?? metrics?.cssVisualViewport;
        if (
          viewport &&
          Number.isFinite(viewport.clientWidth) &&
          viewport.clientWidth > 0 &&
          Number.isFinite(viewport.clientHeight) &&
          viewport.clientHeight > 0
        ) {
          session.viewportWidth = Math.round(viewport.clientWidth);
          session.viewportHeight = Math.round(viewport.clientHeight);
        }
      }

      const canGoBack = previousNavigableEntry(history) !== undefined;

      this.sendState(session, session.stream, canGoBack);

      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: SCREENCAST_QUALITY });
      if (!this.isActiveViewer(session, viewerId) || session.stream.phase !== 'streaming') return;
      if (shot?.data && session.stream.ws.readyState === WebSocket.OPEN) {
        const jpeg = Buffer.from(shot.data, 'base64');
        session.stream.ws.send(jpeg, { binary: true });
      }
    } catch {
      // Transient capture failures are superseded by subsequent screencast frames.
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private buildStateMessage(session: LiveTakeoverSession, canGoBack: boolean): Record<string, unknown> {
    const rawUrl = session.page.url();
    if (rawUrl.startsWith('chrome-error://')) {
      return {
        type: 'state',
        url: 'Page failed to load',
        host: '',
        path: '',
        siteChanged: false,
        initialSite: session.initialSite,
        isErrorPage: true,
        canGoBack,
        viewportWidth: session.viewportWidth,
        viewportHeight: session.viewportHeight,
        expiresAt: session.expiresAt,
      };
    }

    const redactedFull = redactPageText(session.page, rawUrl);
    const safeUrl =
      redactedFull !== rawUrl
        ? redactPageText(session.page, sanitizeBrowserUrl(session.page, rawUrl) ?? redactedFull)
        : redactedFull;

    let host = '';
    let urlPath = '';
    if (URL.canParse(rawUrl)) {
      const parsed = new URL(rawUrl);
      const asciiHost = stripUnsafeChars(parsed.hostname);
      host = pageHostnameIsPrivate(session.page, asciiHost) ? '[redacted]' : asciiHost;
      if (URL.canParse(safeUrl)) {
        const safeParsed = new URL(safeUrl);
        urlPath = stripUnsafeChars(`${safeParsed.pathname}${safeParsed.search}`);
      } else {
        urlPath = '[redacted]';
      }
    }

    const currentSite = registrableSite(rawUrl);
    const siteChanged = currentSite !== undefined && currentSite !== session.initialSite;

    return {
      type: 'state',
      url: stripUnsafeChars(safeUrl),
      host,
      path: urlPath,
      siteChanged,
      initialSite: session.initialSite,
      isErrorPage: false,
      canGoBack,
      viewportWidth: session.viewportWidth,
      viewportHeight: session.viewportHeight,
      expiresAt: session.expiresAt,
    };
  }

  private isExpired(session: LiveTakeoverSession, now = Date.now()): boolean {
    return now >= session.expiresAtMs;
  }

  private expireViewer(session: LiveTakeoverSession, viewerId: number): void {
    void this.onExpired(session.stopId);
    void this.pauseViewer(session, viewerId, { kind: 'close', code: 4410, reason: 'Takeover expired' });
  }

  private isActiveViewer(session: LiveTakeoverSession, viewerId: number): boolean {
    if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId || session.page.isClosed()) {
      return false;
    }
    if (this.isExpired(session)) {
      this.expireViewer(session, viewerId);
      return false;
    }
    return true;
  }

  private sendState(session: LiveTakeoverSession, viewer: StreamingViewer, canGoBack: boolean): void {
    viewer.lastCanGoBack = canGoBack;
    viewer.advertisedViewportWidth = session.viewportWidth;
    viewer.advertisedViewportHeight = session.viewportHeight;
    sendJson(viewer.ws, this.buildStateMessage(session, canGoBack));
  }

  private handleScreencastFrame(
    session: LiveTakeoverSession,
    event: {
      readonly data: string;
      readonly metadata: { readonly deviceWidth: number; readonly deviceHeight: number };
      readonly sessionId: number;
    },
  ): void {
    const cdp = session.cdp;
    const ack = (): void => {
      void cdp?.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    };

    if (session.stream.phase !== 'streaming' || session.stream.ws.readyState !== WebSocket.OPEN) {
      ack();
      return;
    }

    const viewer = session.stream;
    if (this.isExpired(session)) {
      ack();
      this.expireViewer(session, viewer.viewerId);
      return;
    }

    if (
      Number.isFinite(event.metadata.deviceWidth) &&
      event.metadata.deviceWidth > 0 &&
      Number.isFinite(event.metadata.deviceHeight) &&
      event.metadata.deviceHeight > 0
    ) {
      session.hasScreencastDimensions = true;
      session.viewportWidth = Math.round(event.metadata.deviceWidth);
      session.viewportHeight = Math.round(event.metadata.deviceHeight);
    }

    if (viewer.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      const delay = setTimeout(ack, BACKPRESSURE_ACK_DELAY_MS);
      delay.unref();
      return;
    }

    if (
      session.viewportWidth !== viewer.advertisedViewportWidth ||
      session.viewportHeight !== viewer.advertisedViewportHeight
    ) {
      this.sendState(session, viewer, viewer.lastCanGoBack);
    }

    const jpeg = Buffer.from(event.data, 'base64');
    try {
      viewer.ws.send(jpeg, { binary: true }, () => ack());
      // eslint-disable-next-line no-catch-all/no-catch-all -- still ack on send failure to avoid stalling Chrome
    } catch {
      ack();
    }
  }

  private async runHeartbeat(session: LiveTakeoverSession, viewerId: number): Promise<void> {
    if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
    const viewer = session.stream;
    const now = Date.now();

    if (this.isExpired(session, now)) {
      this.expireViewer(session, viewerId);
      return;
    }

    let authValid = now < viewer.identity.expiresAtMs;
    if (authValid) {
      /* eslint-disable no-catch-all/no-catch-all -- policy or identity check failure fails closed with 4401 */
      try {
        const policy = await this.readPolicy();
        const policyOk = policy.status === 'enabled' && webPolicyDigest(policy.config) === viewer.policyDigest;
        const principalOk = policyOk && (await this.isPrincipal(viewer.identity.email));
        authValid = principalOk;
      } catch {
        authValid = false;
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }

    if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
    if (!authValid) {
      await this.pauseViewer(session, viewerId, { kind: 'close', code: 4401, reason: 'Session expired' });
      return;
    }

    if (viewer.awaitingPong) {
      await this.pauseViewer(session, viewerId, { kind: 'terminate' });
      return;
    }

    viewer.awaitingPong = true;
    try {
      viewer.ws.ping();
      // eslint-disable-next-line no-catch-all/no-catch-all -- ping failure indicates dead socket
    } catch {
      await this.pauseViewer(session, viewerId, { kind: 'terminate' });
    }
  }

  private handleClientMessage(session: LiveTakeoverSession, viewerId: number, data: RawData, isBinary: boolean): void {
    if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
    const viewer = session.stream;
    if (this.isExpired(session)) {
      this.expireViewer(session, viewerId);
      return;
    }

    if (isBinary) {
      void this.pauseViewer(session, viewerId, {
        kind: 'close',
        code: 1003,
        reason: 'Binary messages are not accepted',
      });
      return;
    }

    const decoded = decodeUtf8Frame(data);
    if (decoded === undefined) {
      void this.pauseViewer(session, viewerId, { kind: 'close', code: 1008, reason: 'Invalid UTF-8 frame' });
      return;
    }

    const message = parseClientMessage(decoded, session.viewportWidth, session.viewportHeight);
    if (!message) {
      void this.pauseViewer(session, viewerId, { kind: 'close', code: 1008, reason: 'Invalid message' });
      return;
    }

    const now = Date.now();
    if (message.type === 'pointermove' || message.type === 'wheel') {
      if (!checkRateLimit(viewer.continuousTimestamps, MAX_CONTINUOUS_EVENTS_PER_SEC, now)) return;
    } else if (!checkRateLimit(viewer.discreteTimestamps, MAX_DISCRETE_EVENTS_PER_SEC, now)) {
      void this.pauseViewer(session, viewerId, { kind: 'close', code: 1008, reason: 'Rate limit exceeded' });
      return;
    }

    switch (message.type) {
      case 'pointerdown': {
        const beforeMask = buttonMask(viewer.heldButtons);
        viewer.heldButtons.add(message.button);
        const afterMask = buttonMask(viewer.heldButtons);
        viewer.lastPointerX = message.x;
        viewer.lastPointerY = message.y;
        this.enqueueViewerInput(session, viewer, async (cdp) => {
          viewer.dispatchedPointerX = message.x;
          viewer.dispatchedPointerY = message.y;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: message.x,
            y: message.y,
            buttons: beforeMask,
          });
          if (!this.isActiveViewer(session, viewer.viewerId)) return;
          viewer.dispatchedButtons.add(message.button);
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: message.x,
            y: message.y,
            button: message.button,
            buttons: afterMask,
            clickCount: message.clickCount,
          });
        });
        break;
      }
      case 'pointermove': {
        const mask = buttonMask(viewer.heldButtons);
        const button = primaryHeldButton(viewer.heldButtons);
        viewer.lastPointerX = message.x;
        viewer.lastPointerY = message.y;
        this.enqueueViewerMove(session, viewer, { x: message.x, y: message.y, button, mask });
        break;
      }
      case 'pointerup': {
        viewer.heldButtons.delete(message.button);
        const afterMask = buttonMask(viewer.heldButtons);
        viewer.lastPointerX = message.x;
        viewer.lastPointerY = message.y;
        this.enqueueViewerInput(session, viewer, async (cdp) => {
          viewer.dispatchedPointerX = message.x;
          viewer.dispatchedPointerY = message.y;
          viewer.dispatchedButtons.delete(message.button);
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: message.x,
            y: message.y,
            button: message.button,
            buttons: afterMask,
            clickCount: message.clickCount,
          });
        });
        break;
      }
      case 'wheel': {
        this.enqueueViewerWheel(session, viewer, {
          x: message.x,
          y: message.y,
          deltaX: message.deltaX,
          deltaY: message.deltaY,
        });
        break;
      }
      case 'key': {
        const { descriptor, action, modifiers } = message;
        if (action === 'down') {
          viewer.heldKeys.set(descriptor.code, { descriptor, modifiers });
          this.enqueueViewerInput(session, viewer, async (cdp) => {
            viewer.dispatchedKeys.set(descriptor.code, { descriptor, modifiers });
            await dispatchKey(cdp, 'rawKeyDown', descriptor, modifiers);
          });
        } else if (action === 'up') {
          viewer.heldKeys.delete(descriptor.code);
          this.enqueueViewerInput(session, viewer, async (cdp) => {
            viewer.dispatchedKeys.delete(descriptor.code);
            await dispatchKey(cdp, 'keyUp', descriptor, modifiers);
          });
        } else {
          this.enqueueViewerInput(session, viewer, async (cdp) => {
            viewer.dispatchedKeys.set(descriptor.code, { descriptor, modifiers });
            await dispatchKey(cdp, 'rawKeyDown', descriptor, modifiers);
            if (descriptor.text !== undefined && this.isActiveViewer(session, viewer.viewerId)) {
              await dispatchKey(cdp, 'char', descriptor, modifiers);
            }
            if (viewer.dispatchedKeys.delete(descriptor.code)) {
              await dispatchKey(cdp, 'keyUp', descriptor, modifiers);
            }
          });
        }
        break;
      }
      case 'text': {
        this.enqueueViewerInput(session, viewer, async (cdp) => {
          await cdp.send('Input.insertText', { text: message.text });
        });
        break;
      }
      case 'command': {
        this.enqueueViewerInput(session, viewer, async (cdp) => {
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            commands: [message.name],
          });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp' });
        });
        break;
      }
      case 'back': {
        this.enqueueToolbar(session, async () => {
          const cdp = session.cdp;
          if (!cdp || session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
          if (this.isExpired(session)) {
            this.expireViewer(session, viewerId);
            return;
          }
          const history = await cdp.send('Page.getNavigationHistory').catch(() => undefined);
          if (!history || session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
          if (this.isExpired(session)) {
            this.expireViewer(session, viewerId);
            return;
          }
          const prev = previousNavigableEntry(history);
          if (!prev) {
            this.sendState(session, session.stream, false);
            return;
          }
          await cdp.send('Page.navigateToHistoryEntry', { entryId: prev.id }).catch(() => undefined);
          await this.refreshStateAndScreenshot(session, viewerId);
        });
        break;
      }
      case 'reload': {
        this.enqueueToolbar(session, async () => {
          const cdp = session.cdp;
          if (!cdp || session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
          if (this.isExpired(session)) {
            this.expireViewer(session, viewerId);
            return;
          }
          await cdp.send('Page.reload').catch(() => undefined);
          await this.refreshStateAndScreenshot(session, viewerId);
        });
        break;
      }
    }
  }

  private moveTask(viewer: StreamingViewer, move: PendingPointerMove): (cdp: CDPSession) => Promise<void> {
    return async (cdp) => {
      viewer.dispatchedPointerX = move.x;
      viewer.dispatchedPointerY = move.y;
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: move.x,
        y: move.y,
        button: move.button,
        buttons: move.mask,
      });
    };
  }

  private wheelTask(wheel: PendingWheel): (cdp: CDPSession) => Promise<void> {
    return async (cdp) => {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: wheel.x,
        y: wheel.y,
        deltaX: wheel.deltaX,
        deltaY: wheel.deltaY,
      });
    };
  }

  private enqueueViewerMove(session: LiveTakeoverSession, viewer: StreamingViewer, move: PendingPointerMove): void {
    viewer.pendingMove = move;
    this.pumpViewerInput(session, viewer);
  }

  private enqueueViewerWheel(session: LiveTakeoverSession, viewer: StreamingViewer, wheel: PendingWheel): void {
    if (viewer.pendingWheel) {
      viewer.pendingWheel = {
        x: wheel.x,
        y: wheel.y,
        deltaX: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, viewer.pendingWheel.deltaX + wheel.deltaX)),
        deltaY: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, viewer.pendingWheel.deltaY + wheel.deltaY)),
      };
    } else {
      viewer.pendingWheel = wheel;
    }
    this.pumpViewerInput(session, viewer);
  }

  private enqueueViewerInput(
    session: LiveTakeoverSession,
    viewer: StreamingViewer,
    task: (cdp: CDPSession) => Promise<void>,
  ): void {
    if (viewer.inputItems.length >= MAX_QUEUED_INPUT_EVENTS) {
      void this.pauseViewer(session, viewer.viewerId, {
        kind: 'close',
        code: 1008,
        reason: 'Input backlog exceeded',
      });
      return;
    }
    if (viewer.pendingMove) {
      const latestMove = viewer.pendingMove;
      viewer.pendingMove = undefined;
      viewer.inputItems.push(this.moveTask(viewer, latestMove));
    }
    if (viewer.pendingWheel) {
      const latestWheel = viewer.pendingWheel;
      viewer.pendingWheel = undefined;
      viewer.inputItems.push(this.wheelTask(latestWheel));
    }
    viewer.inputItems.push(task);
    this.pumpViewerInput(session, viewer);
  }

  private pumpViewerInput(session: LiveTakeoverSession, viewer: StreamingViewer): void {
    if (viewer.inputDraining) return;
    viewer.inputDraining = true;
    const run = async (): Promise<void> => {
      try {
        await session.cleanupQueue;
        while (
          session.stream.phase === 'streaming' &&
          session.stream.viewerId === viewer.viewerId &&
          !session.page.isClosed()
        ) {
          if (this.isExpired(session)) {
            this.expireViewer(session, viewer.viewerId);
            break;
          }
          const cdp = session.cdp;
          if (!cdp) break;
          let nextTask = viewer.inputItems.shift();
          if (!nextTask && viewer.pendingMove) {
            const latestMove = viewer.pendingMove;
            viewer.pendingMove = undefined;
            nextTask = this.moveTask(viewer, latestMove);
          } else if (!nextTask && viewer.pendingWheel) {
            const latestWheel = viewer.pendingWheel;
            viewer.pendingWheel = undefined;
            nextTask = this.wheelTask(latestWheel);
          }
          if (!nextTask) break;
          await nextTask(cdp).catch(() => undefined);
        }
      } finally {
        viewer.inputDraining = false;
        if (
          session.stream.phase === 'streaming' &&
          session.stream.viewerId === viewer.viewerId &&
          !session.page.isClosed() &&
          !this.isExpired(session) &&
          session.cdp &&
          (viewer.inputItems.length > 0 || viewer.pendingMove !== undefined || viewer.pendingWheel !== undefined)
        ) {
          this.pumpViewerInput(session, viewer);
        }
      }
    };
    viewer.inputDrainPromise = run();
  }

  private enqueueToolbar(session: LiveTakeoverSession, task: () => Promise<void>): void {
    session.toolbarQueue = session.toolbarQueue.then(task).catch(() => undefined);
  }

  private enqueueSyntheticReleases(session: LiveTakeoverSession, viewer: StreamingViewer): void {
    const previousDrain = viewer.inputDrainPromise;
    viewer.heldButtons.clear();
    viewer.heldKeys.clear();
    if (!viewer.dispatchedButtons.size && !viewer.dispatchedKeys.size && !viewer.inputDraining) return;

    session.cleanupQueue = session.cleanupQueue
      .then(async () => {
        await Promise.race([
          previousDrain.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
        ]);
        const buttons = [...viewer.dispatchedButtons];
        const keys = [...viewer.dispatchedKeys.values()];
        const x = viewer.dispatchedPointerX;
        const y = viewer.dispatchedPointerY;
        viewer.dispatchedButtons.clear();
        viewer.dispatchedKeys.clear();
        if (!buttons.length && !keys.length) return;
        const cdp = session.cdp;
        if (!cdp || session.page.isClosed()) return;
        try {
          const remaining = new Set(buttons);
          for (const button of buttons) {
            remaining.delete(button);
            await cdp
              .send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x,
                y,
                button,
                buttons: buttonMask(remaining),
                clickCount: 1,
              })
              .catch(() => undefined);
          }
        } finally {
          for (const held of keys) {
            await dispatchKey(cdp, 'keyUp', held.descriptor, held.modifiers).catch(() => undefined);
          }
        }
      })
      .catch(() => undefined);
  }

  private async pauseViewer(
    session: LiveTakeoverSession,
    viewerId: number,
    closeAction:
      | { readonly kind: 'none' }
      | { readonly kind: 'terminate' }
      | { readonly kind: 'close'; readonly code: number; readonly reason: string },
  ): Promise<void> {
    if (session.stream.phase !== 'streaming' || session.stream.viewerId !== viewerId) return;
    const viewer = session.stream;

    viewer.inputItems.length = 0;
    viewer.pendingMove = undefined;
    viewer.pendingWheel = undefined;
    clearInterval(viewer.heartbeatTimer);
    session.navEpoch += 1;
    viewer.navScope.pop();
    session.stream = { phase: 'paused' };

    this.enqueueSyntheticReleases(session, viewer);

    if (closeAction.kind === 'close') {
      closeSocketBounded(viewer.ws, closeAction.code, closeAction.reason);
    } else if (closeAction.kind === 'terminate') {
      viewer.ws.terminate();
    }

    await this.drainQueues(session, viewer);

    const cdp = session.cdp;
    if (session.stream.phase === 'paused' && cdp && !session.page.isClosed()) {
      await this.stopStreamingOnCdp(session, cdp, false);
    }
  }

  private async drainQueues(session: LiveTakeoverSession, viewer?: StreamingViewer): Promise<void> {
    await Promise.race([
      Promise.all([viewer?.inputDrainPromise, session.cleanupQueue, session.toolbarQueue]),
      new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
    ]);
  }

  private async stopStreamingOnCdp(session: LiveTakeoverSession, cdp: CDPSession, stopLoading: boolean): Promise<void> {
    if (stopLoading) {
      await cdp.send('Page.stopLoading').catch(() => undefined);
    }
    if (session.screencastActive) {
      session.screencastActive = false;
      await cdp.send('Page.stopScreencast').catch(() => undefined);
    }
    if (!session.page.isClosed() && (session.stream.phase === 'paused' || session.stream.phase === 'closed')) {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
    }
  }

  private async teardownSessionBridge(
    session: LiveTakeoverSession,
    options: {
      readonly closeCode: number;
      readonly closeReason: string;
      readonly endedStatus?: ActiveTakeoverTerminalStatus;
      readonly drainInput: boolean;
      readonly stopLoading: boolean;
      readonly disableScriptBlocking?: boolean;
    },
  ): Promise<void> {
    session.detachPageListeners();
    const previous = session.stream;
    session.navEpoch += 1;
    session.stream = { phase: 'closed' };

    if (previous.phase === 'streaming') {
      previous.inputItems.length = 0;
      previous.pendingMove = undefined;
      previous.pendingWheel = undefined;
      clearInterval(previous.heartbeatTimer);
      previous.navScope.pop();
      this.enqueueSyntheticReleases(session, previous);
      if (options.endedStatus) {
        sendJson(previous.ws, { type: 'ended', status: options.endedStatus });
      }
      closeSocketBounded(previous.ws, options.closeCode, options.closeReason);
    }

    if (options.drainInput) {
      await this.drainQueues(session, previous.phase === 'streaming' ? previous : undefined);
    }

    if (session.cdpPromise) {
      await session.cdpPromise.catch(() => undefined);
    }
    const cdp = session.cdp;
    session.cdp = undefined;
    if (cdp && !session.page.isClosed()) {
      await this.stopStreamingOnCdp(session, cdp, options.stopLoading);
    }
    await cdp?.detach().catch(() => undefined);
    if (options.disableScriptBlocking !== false) {
      session.guard.setTakeoverScriptBlocking(false);
    }
  }

  /**
   * Terminal teardown hook invoked after durable takeover settlement.
   * Aborts straddling navigations, releases held input, stops loading/screencast, pops nav policy,
   * runs fail-closed takeover-aware secret redaction while browser-level script blocking remains active,
   * and disables script blocking only once the page is scanned or confirmed closed.
   */
  async onSettle(
    stop: ChallengeStop,
    outcome: ActiveTakeoverTerminalStatus,
    options: { readonly runtime?: BrowserExecutionContext['runtime'] },
  ): Promise<TakeoverTeardownResult> {
    const session = this.sessionsByStopId.get(stop.id);
    if (!session) return { safe: true };

    this.sessionsByStopId.delete(stop.id);
    this.sessionsByTakeoverId.delete(session.takeoverId);

    await this.teardownSessionBridge(session, {
      closeCode: 4410,
      closeReason: 'Takeover ended',
      endedStatus: outcome,
      drainInput: true,
      stopLoading: true,
      disableScriptBlocking: false,
    });

    const needsScan =
      !session.page.isClosed() && ((outcome !== 'withdrawn' && outcome !== 'disconnected') || session.hadViewer);
    if (needsScan) {
      const scanSafe = await this.runFailClosedSecretScan(session, outcome, options.runtime);
      if (!scanSafe && !session.page.isClosed()) {
        return { safe: false, openPage: session.page };
      }
    }
    session.guard.setTakeoverScriptBlocking(false);
    return { safe: true };
  }

  private async runFailClosedSecretScan(
    session: LiveTakeoverSession,
    outcome: ActiveTakeoverTerminalStatus,
    runtime?: BrowserExecutionContext['runtime'],
  ): Promise<boolean> {
    closeFreeDialog(session.page);
    /* eslint-disable no-catch-all/no-catch-all -- any secret-scan error (CDP or DOM) must fail closed by retrying once and then closing the tab */
    try {
      await collectSecretFields(session.page, { takeover: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, this.settleRetryMs));
      if (session.page.isClosed()) return true;
      try {
        await collectSecretFields(session.page, { takeover: true });
      } catch (secondError) {
        log.warn('Takeover teardown secret scan failed; closing job tab', {
          stopId: session.stopId,
          jobId: session.jobId,
          outcome,
          error: String(secondError),
        });
        await clearTakeoverGrace(getDb(), session.jobId).catch(() => undefined);
        if (runtime?.closeJob) {
          await runtime.closeJob(session.jobId).catch(() => undefined);
        } else {
          await session.page.close().catch(() => undefined);
        }
        return session.page.isClosed();
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
    if (!session.page.isClosed()) {
      resetPageObservation(session.page);
    }
    return true;
  }

  /** Closes every live viewer, CDP session, and WebSocket server cleanly during host shutdown. */
  async closeAll(): Promise<void> {
    const sessions = [...this.sessionsByStopId.values()];
    this.sessionsByStopId.clear();
    this.sessionsByTakeoverId.clear();

    for (const session of sessions) {
      await this.teardownSessionBridge(session, {
        closeCode: 1001,
        closeReason: 'Host shutting down',
        drainInput: false,
        stopLoading: false,
      });
    }

    const servers = [...this.activeServers];
    this.activeServers.clear();
    await Promise.allSettled(servers.map((wss) => this.closeWebSocketServer(wss)));
  }
}

export const takeoverSessions = new TakeoverSessionManager();
