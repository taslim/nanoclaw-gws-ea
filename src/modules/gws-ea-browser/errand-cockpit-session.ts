import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import type { CDPSession, Frame, Page } from 'playwright-core';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import { getDb } from '../../db/connection.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { isPrincipalWebIdentity, type VerifiedWebIdentity } from '../gws-ea-web/access.js';
import { readWebPolicy, webPolicyDigest, type WebPolicy } from '../gws-ea-web/policy.js';
import { refuseUpgrade } from '../gws-ea-web/server.js';
import { getModalController, type PublicModalState } from './vendor/modal-state.js';
import { ErrandControlCoordinator, type BrowserDecisionRow, type BrowserErrandRow } from './errands.js';
import { registrableSite } from './navigation-guard.js';
import { pageHostnameIsPrivate, sanitizeBrowserUrl } from './page-privacy.js';
import { freezeErrandOnDisconnect } from './takeover-approval.js';
import {
  buildEditingCommandParams,
  buildKeyEventParams,
  buildMouseButtonParams,
  buildMouseMoveParams,
  buildWheelParams,
  computeButtonMask,
  isAllowedEditingCommand,
  normalizeModifierMask,
  primaryHeldButton,
  resolveKeyDescriptor,
  type AllowedEditingCommand,
  type KeyDescriptor,
  type MouseButtonName,
} from './vendor/input-model.js';
import type { ErrandTabManager, ErrandTabSummary } from './windows.js';

export const ERRAND_VIEWPORT_WIDTH = 1_280;
export const ERRAND_VIEWPORT_HEIGHT = 800;
const SCREENCAST_QUALITY = 75;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;
const DEFAULT_WATCH_MAX_FPS = 15;
const DEFAULT_CONTROL_MAX_FPS = 24;
const MAX_CLICK_FRAME_AGE_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const FORCE_TERMINATE_MS = 1_500;
const INPUT_DRAIN_MS = 1_000;
const MAX_QUEUED_INPUT_EVENTS = 64;
const MAX_TEXT_LENGTH = 512;
const MAX_WHEEL_DELTA = 2_000;
const MAX_COORDINATE_BOUND = 16_384;
const RATE_WINDOW_MS = 1_000;
const MAX_DISCRETE_EVENTS_PER_SEC = 40;
const MAX_CONTINUOUS_EVENTS_PER_SEC = 200;
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });
const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function stripControlChars(value: string): string {
  let out = '';
  for (const ch of value.replace(BIDI_MARKS, '')) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && (code < 0x7f || code > 0x9f)) out += ch;
  }
  return out;
}

function sanitizeTabUrl(page: Page, rawUrl: string): string {
  if (rawUrl === 'about:blank') return 'about:blank';
  if (!URL.canParse(rawUrl)) return '';
  const parsed = new URL(rawUrl);
  const asciiHost = stripControlChars(parsed.hostname);
  if (pageHostnameIsPrivate(page, asciiHost)) return '';
  const sanitized = sanitizeBrowserUrl(page, rawUrl);
  if (!sanitized || !URL.canParse(sanitized)) return '';
  const safeParsed = new URL(sanitized);
  if (pageHostnameIsPrivate(page, stripControlChars(safeParsed.hostname))) return '';
  return stripControlChars(sanitized);
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
    // eslint-disable-next-line no-catch-all/no-catch-all -- closed/errored sockets are cleaned up by their close handler
  } catch {
    // ignore
  }
}

function closeSocketBounded(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === WebSocket.CLOSED) return;
  try {
    ws.close(code, reason);
    // eslint-disable-next-line no-catch-all/no-catch-all -- half-dead sockets fall back to terminate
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

function decodeUtf8(data: RawData): string | undefined {
  const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  try {
    return FATAL_UTF8.decode(buffer);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function checkRateLimit(timestamps: number[], limit: number, now: number): boolean {
  const cutoff = now - RATE_WINDOW_MS;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
  if (timestamps.length >= limit) return false;
  timestamps.push(now);
  return true;
}

export interface WatchHighlightRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SelectOptionItem {
  readonly index: number;
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly selected: boolean;
  readonly group?: string;
}

interface SelectOverlaySnapshot {
  readonly selectId: string;
  readonly multiple: boolean;
  readonly options: readonly SelectOptionItem[];
}

interface LatestFrame {
  readonly seq: number;
  readonly capturedAtMs: number;
  readonly tabId: string;
  readonly width: number;
  readonly height: number;
  readonly jpeg: Buffer;
  readonly watchEligible: boolean;
}

type CockpitClientRole = 'watch' | 'control';

interface DispatchedInputTarget {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly pageGeneration: number;
}

interface DispatchedButtonRecord {
  readonly target: DispatchedInputTarget;
  x: number;
  y: number;
}

interface DispatchedKeyRecord {
  readonly target: DispatchedInputTarget;
  readonly descriptor: KeyDescriptor;
  readonly modifiers: number;
}

type CockpitSwitchState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'switching';
      readonly targetPage: Page;
      readonly targetTabId: string;
      readonly generation: number;
      readonly ready: Promise<void>;
    };

interface CockpitClient {
  readonly clientId: number;
  readonly ws: WebSocket;
  readonly identity: VerifiedWebIdentity;
  readonly policyDigest: string;
  controlEpoch: number;
  maxFps: number;
  lastSentSeq: number;
  lastSentAtMs: number;
  inFlightSend: boolean;
  pushTimer: NodeJS.Timeout | undefined;
  readonly heartbeatTimer: NodeJS.Timeout;
  awaitingPong: boolean;
  readonly discreteTimestamps: number[];
  readonly continuousTimestamps: number[];
  readonly heldButtons: Set<MouseButtonName>;
  readonly heldKeys: Map<string, { readonly descriptor: KeyDescriptor; readonly modifiers: number }>;
  readonly dispatchedButtons: Map<MouseButtonName, DispatchedButtonRecord>;
  readonly dispatchedKeys: Map<string, DispatchedKeyRecord>;
}

function clientRole(cockpit: LiveErrandCockpit, clientId: number): CockpitClientRole {
  return cockpit.activeControlClientId === clientId ? 'control' : 'watch';
}

function errandStatePayload(
  errand: BrowserErrandRow,
  role: CockpitClientRole,
  pausedForPrivacy: boolean,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'errand_state',
    errandId: errand.id,
    controller: errand.controller,
    controlEpoch: errand.control_epoch,
    privateMode: errand.private_mode === 1,
    effectState: errand.effect_state,
    role,
    pausedForPrivacy,
    ...(pausedForPrivacy ? { message: 'Paused for private control' } : {}),
    ...(errand.hold_expires_at ? { holdExpiresAt: errand.hold_expires_at } : {}),
    ...extra,
  };
}

function decisionPayload(decision: BrowserDecisionRow): Record<string, unknown> {
  let prompt: Record<string, unknown> = {};
  /* eslint-disable no-catch-all/no-catch-all -- defensive parse of stored prompt JSON */
  try {
    const parsed = JSON.parse(decision.prompt_json);
    if (isRecord(parsed)) prompt = parsed;
  } catch {
    prompt = {};
  }
  /* eslint-enable no-catch-all/no-catch-all */
  return {
    type: 'decision',
    decision: {
      id: decision.id,
      kind: decision.kind,
      controlEpoch: decision.control_epoch,
      prompt,
      expiresAt: decision.expires_at,
    },
  };
}

interface InputFence {
  readonly clientId: number;
  readonly controlEpoch: number;
  readonly page: Page;
  readonly pageGeneration: number;
  readonly targetGeneration: number;
}

interface PendingMove {
  readonly x: number;
  readonly y: number;
  readonly button: MouseButtonName | 'none';
  readonly mask: number;
  readonly fence: InputFence;
}

interface PendingWheel {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly fence: InputFence;
}

interface QueuedInputTask {
  readonly fence: InputFence;
  readonly mode: 'strict' | 'release' | 'click';
  readonly run: (cdp: CDPSession) => Promise<void>;
  readonly onDrop?: () => void;
}

interface LiveErrandCockpit {
  readonly errandId: string;
  readonly tabManager?: ErrandTabManager;
  page: Page;
  activeTabId: string;
  cdp: CDPSession | undefined;
  cdpPage: Page | undefined;
  cdpPageGeneration: number;
  cdpPromise: Promise<CDPSession | undefined> | undefined;
  cdpPromisePage: Page | undefined;
  cdpPromisePageGeneration: number;
  screencastActive: boolean;
  screencastStarting: boolean;
  privateMode: boolean;
  secretMasked: boolean;
  latestErrand: BrowserErrandRow | undefined;
  minControlEpoch: number;
  frameFenceGeneration: number;
  switchGeneration: number;
  switchState: CockpitSwitchState;
  pageGeneration: number;
  targetGeneration: number;
  frameSeq: number;
  minAcceptedClickSeq: number;
  latestFrame: LatestFrame | undefined;
  readonly clients: Map<number, CockpitClient>;
  activeControlClientId: number | undefined;
  readonly inputQueue: Array<QueuedInputTask>;
  pendingMove: PendingMove | undefined;
  pendingWheel: PendingWheel | undefined;
  inputDraining: boolean;
  inputDrainPromise: Promise<void>;
  cleanupQueue: Promise<void>;
  toolbarQueue: Promise<void>;
  activeSelectId: string | undefined;
  detachPageListeners: () => void;
  detachTabListeners: () => void;
}

type ParsedCockpitMessage =
  | {
      readonly type: 'pointerdown';
      readonly x: number;
      readonly y: number;
      readonly button: MouseButtonName;
      readonly clickCount: 1 | 2 | 3;
      readonly frameSeq?: number;
      readonly frameCapturedAtMs?: number;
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
  | { readonly type: 'command'; readonly name: AllowedEditingCommand }
  | { readonly type: 'back' }
  | { readonly type: 'reload' }
  | { readonly type: 'switch_tab'; readonly tabId: string }
  | { readonly type: 'select_choose'; readonly selectId: string; readonly indices: readonly number[] }
  | {
      readonly type: 'modal_dialog_reply';
      readonly id: string;
      readonly accept: boolean;
      readonly promptText?: string;
    }
  | { readonly type: 'modal_filechooser_cancel'; readonly id: string }
  | { readonly type: 'frame_ack'; readonly seq: number };

function parseCoordinate(raw: unknown, max: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_COORDINATE_BOUND) return undefined;
  return Math.min(raw, max);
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

function parseCockpitMessage(rawText: string): ParsedCockpitMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined;

  switch (parsed.type) {
    case 'frame_ack': {
      if (typeof parsed.seq !== 'number' || !Number.isInteger(parsed.seq) || parsed.seq < 0) return undefined;
      return { type: 'frame_ack', seq: parsed.seq };
    }
    case 'pointerdown': {
      const x = parseCoordinate(parsed.x, ERRAND_VIEWPORT_WIDTH);
      const y = parseCoordinate(parsed.y, ERRAND_VIEWPORT_HEIGHT);
      const button = parseButton(parsed.button);
      const clickCount = parseClickCount(parsed.clickCount);
      if (x === undefined || y === undefined || !button || !clickCount) return undefined;
      const frameSeq =
        typeof parsed.frameSeq === 'number' && Number.isInteger(parsed.frameSeq) ? parsed.frameSeq : undefined;
      const frameCapturedAtMs =
        typeof parsed.frameCapturedAtMs === 'number' && Number.isFinite(parsed.frameCapturedAtMs)
          ? parsed.frameCapturedAtMs
          : undefined;
      return { type: 'pointerdown', x, y, button, clickCount, frameSeq, frameCapturedAtMs };
    }
    case 'pointermove': {
      const x = parseCoordinate(parsed.x, ERRAND_VIEWPORT_WIDTH);
      const y = parseCoordinate(parsed.y, ERRAND_VIEWPORT_HEIGHT);
      if (x === undefined || y === undefined) return undefined;
      return { type: 'pointermove', x, y };
    }
    case 'pointerup': {
      const x = parseCoordinate(parsed.x, ERRAND_VIEWPORT_WIDTH);
      const y = parseCoordinate(parsed.y, ERRAND_VIEWPORT_HEIGHT);
      const button = parseButton(parsed.button);
      const clickCount = parseClickCount(parsed.clickCount);
      if (x === undefined || y === undefined || !button || !clickCount) return undefined;
      return { type: 'pointerup', x, y, button, clickCount };
    }
    case 'wheel': {
      const x = parseCoordinate(parsed.x, ERRAND_VIEWPORT_WIDTH);
      const y = parseCoordinate(parsed.y, ERRAND_VIEWPORT_HEIGHT);
      if (
        x === undefined ||
        y === undefined ||
        typeof parsed.deltaX !== 'number' ||
        typeof parsed.deltaY !== 'number' ||
        !Number.isFinite(parsed.deltaX) ||
        !Number.isFinite(parsed.deltaY)
      ) {
        return undefined;
      }
      return {
        type: 'wheel',
        x,
        y,
        deltaX: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, parsed.deltaX)),
        deltaY: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, parsed.deltaY)),
      };
    }
    case 'key': {
      const descriptor = resolveKeyDescriptor(parsed.key);
      if (!descriptor) return undefined;
      const action = parsed.action ?? 'press';
      if (action !== 'press' && action !== 'down' && action !== 'up') return undefined;
      return { type: 'key', descriptor, action, modifiers: normalizeModifierMask(parsed.modifiers) };
    }
    case 'text': {
      if (typeof parsed.text !== 'string' || parsed.text.length === 0 || parsed.text.length > MAX_TEXT_LENGTH) {
        return undefined;
      }
      return { type: 'text', text: parsed.text };
    }
    case 'command': {
      if (!isAllowedEditingCommand(parsed.name)) return undefined;
      return { type: 'command', name: parsed.name };
    }
    case 'back':
      return { type: 'back' };
    case 'reload':
      return { type: 'reload' };
    case 'switch_tab': {
      if (typeof parsed.tabId !== 'string' || parsed.tabId.length === 0 || parsed.tabId.length > 64) return undefined;
      return { type: 'switch_tab', tabId: parsed.tabId };
    }
    case 'select_choose': {
      if (typeof parsed.selectId !== 'string' || !Array.isArray(parsed.indices)) return undefined;
      const indices = parsed.indices.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0);
      return { type: 'select_choose', selectId: parsed.selectId, indices };
    }
    case 'modal_dialog_reply': {
      if (typeof parsed.id !== 'string' || typeof parsed.accept !== 'boolean') return undefined;
      const promptText =
        typeof parsed.promptText === 'string' && parsed.promptText.length <= MAX_TEXT_LENGTH
          ? parsed.promptText
          : undefined;
      return { type: 'modal_dialog_reply', id: parsed.id, accept: parsed.accept, promptText };
    }
    case 'modal_filechooser_cancel': {
      if (typeof parsed.id !== 'string') return undefined;
      return { type: 'modal_filechooser_cancel', id: parsed.id };
    }
    default:
      return undefined;
  }
}

export interface ErrandCockpitManagerOptions {
  readonly heartbeatIntervalMs?: number;
  readonly watchMaxFps?: number;
  readonly controlMaxFps?: number;
  readonly maxClickFrameAgeMs?: number;
  readonly readPolicy?: () => Promise<WebPolicy>;
  readonly isPrincipal?: (email: string | undefined) => Promise<boolean>;
  readonly onControlDisconnect?: (errandId: string, expectedEpoch: number) => Promise<void> | void;
  readonly onPrincipalInteracted?: (
    errandId: string,
    expectedEpoch: number,
    possibleSubmission: boolean,
  ) => Promise<boolean | void> | boolean | void;
}

/**
 * Multi-viewer Watch + single-writer Control live browser bridge backed by a latest-frame-only
 * screencast buffer, per-client ack/push pacing, seq + frame-age click fencing, and a dedicated
 * input task decoupled from frame delivery.
 */
export class ErrandCockpitManager {
  private readonly cockpits = new Map<string, LiveErrandCockpit>();
  private nextClientId = 0;
  private readonly heartbeatIntervalMs: number;
  private readonly watchMaxFps: number;
  private readonly controlMaxFps: number;
  private readonly maxClickFrameAgeMs: number;
  private readonly readPolicy: () => Promise<WebPolicy>;
  private readonly isPrincipal: (email: string | undefined) => Promise<boolean>;
  private readonly onControlDisconnect: (errandId: string, expectedEpoch: number) => Promise<void> | void;
  private readonly onPrincipalInteracted: (
    errandId: string,
    expectedEpoch: number,
    possibleSubmission: boolean,
  ) => Promise<boolean | void> | boolean | void;

  constructor(options: ErrandCockpitManagerOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.watchMaxFps = options.watchMaxFps ?? DEFAULT_WATCH_MAX_FPS;
    this.controlMaxFps = options.controlMaxFps ?? DEFAULT_CONTROL_MAX_FPS;
    this.maxClickFrameAgeMs = options.maxClickFrameAgeMs ?? MAX_CLICK_FRAME_AGE_MS;
    this.readPolicy = options.readPolicy ?? readWebPolicy;
    this.isPrincipal = options.isPrincipal ?? isPrincipalWebIdentity;
    this.onControlDisconnect =
      options.onControlDisconnect ??
      (async (errandId, expectedEpoch) => {
        await freezeErrandOnDisconnect({ errandId, expectedEpoch });
      });
    this.onPrincipalInteracted =
      options.onPrincipalInteracted ??
      (async (errandId, expectedEpoch, possibleSubmission) => {
        /* eslint-disable no-catch-all/no-catch-all -- best-effort interaction tracking must not leak unhandled rejections */
        try {
          const db = getDb();
          if (!(await db.hasTable('gws_ea_browser_errands'))) return false;
          const result = await new ErrandControlCoordinator(db).recordPrincipalInteraction(errandId, expectedEpoch, {
            possibleSubmission,
          });
          return result.ok;
        } catch (error) {
          log.warn('Failed to record principal cockpit interaction', { errandId, error: String(error) });
          return false;
        }
        /* eslint-enable no-catch-all/no-catch-all */
      });
  }

  hasLiveErrand(errandId: string): boolean {
    const cockpit = this.cockpits.get(errandId);
    return cockpit !== undefined && !cockpit.page.isClosed();
  }

  getActivePage(errandId: string): Page | undefined {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit || cockpit.page.isClosed()) return undefined;
    return cockpit.page;
  }

  getTabs(errandId: string): readonly ErrandTabSummary[] {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return [];
    if (cockpit.tabManager) {
      const manager = cockpit.tabManager as ErrandTabManager & {
        readonly pageForTab?: (id: string, tabId: string) => Page | undefined;
      };
      return manager.tabsForErrand(errandId).map((tab) => {
        const tabPage = manager.pageForTab?.(errandId, tab.tabId) ?? cockpit.page;
        return {
          ...tab,
          url: sanitizeTabUrl(tabPage, tab.url),
        };
      });
    }
    if (cockpit.page.isClosed()) return [];
    return [
      {
        tabId: cockpit.activeTabId,
        url: sanitizeTabUrl(cockpit.page, cockpit.page.url()),
        openerTabId: null,
        activeForAgent: true,
        activeForViewer: true,
      },
    ];
  }

  /** Attaches a live errand page (and optional multi-tab manager) so principals can Watch or Take Control anytime. */
  attachErrand(
    errandId: string,
    page: Page,
    options?: { readonly tabManager?: ErrandTabManager; readonly tabId?: string },
  ): void {
    const existing = this.cockpits.get(errandId);
    if (existing) {
      const effectivePage =
        existing.switchState.status === 'switching' ? existing.switchState.targetPage : existing.page;
      const effectiveTabId =
        existing.switchState.status === 'switching' ? existing.switchState.targetTabId : existing.activeTabId;
      const nextTabId = options?.tabId ?? (effectivePage === page ? effectiveTabId : 'tab-1');
      if (effectivePage === page && effectiveTabId === nextTabId) return;
      void this.switchCockpitPage(existing, page, nextTabId);
      return;
    }

    const viewerSummary = options?.tabManager?.tabsForErrand(errandId).find((tab) => tab.activeForViewer);
    const tabId = options?.tabId ?? viewerSummary?.tabId ?? 'tab-1';
    const cockpit: LiveErrandCockpit = {
      errandId,
      tabManager: options?.tabManager,
      page,
      activeTabId: tabId,
      cdp: undefined,
      cdpPage: undefined,
      cdpPageGeneration: 0,
      cdpPromise: undefined,
      cdpPromisePage: undefined,
      cdpPromisePageGeneration: 0,
      screencastActive: false,
      screencastStarting: false,
      privateMode: false,
      secretMasked: false,
      latestErrand: undefined,
      minControlEpoch: 0,
      frameFenceGeneration: 0,
      switchGeneration: 0,
      switchState: { status: 'idle' },
      pageGeneration: 0,
      targetGeneration: 0,
      frameSeq: 0,
      minAcceptedClickSeq: 0,
      latestFrame: undefined,
      clients: new Map(),
      activeControlClientId: undefined,
      inputQueue: [],
      pendingMove: undefined,
      pendingWheel: undefined,
      inputDraining: false,
      inputDrainPromise: Promise.resolve(),
      cleanupQueue: Promise.resolve(),
      toolbarQueue: Promise.resolve(),
      activeSelectId: undefined,
      detachPageListeners: () => undefined,
      detachTabListeners: () => undefined,
    };

    this.bindPageListeners(cockpit, page);
    if (options?.tabManager) {
      const tabManager = options.tabManager;
      cockpit.detachTabListeners = tabManager.onTabChange((changedErrandId, tabs) => {
        if (changedErrandId !== errandId) return;
        const activeViewer = tabs.find((tab) => tab.activeForViewer);
        const viewerPage = tabManager.activeTabForViewer(errandId);
        const effectivePage =
          cockpit.switchState.status === 'switching' ? cockpit.switchState.targetPage : cockpit.page;
        const effectiveTabId =
          cockpit.switchState.status === 'switching' ? cockpit.switchState.targetTabId : cockpit.activeTabId;
        if (activeViewer && viewerPage && (viewerPage !== effectivePage || activeViewer.tabId !== effectiveTabId)) {
          void this.switchCockpitPage(cockpit, viewerPage, activeViewer.tabId);
        } else if (cockpit.switchState.status === 'idle') {
          void this.broadcastPageMeta(cockpit);
        }
      });
    }

    this.cockpits.set(errandId, cockpit);
  }

  detachErrand(errandId: string, closeReason = 'Errand ended'): Promise<void> {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return Promise.resolve();
    this.cockpits.delete(errandId);
    return this.teardownCockpit(cockpit, closeReason);
  }

  /** Suppresses outgoing Watch frames during host secret fills and shows an opaque shield until cleared. */
  setSecretFillMask(errandId: string, masked: boolean): void {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return;
    cockpit.secretMasked = masked;
    cockpit.frameFenceGeneration += 1;
    cockpit.latestFrame = undefined;
    for (const client of cockpit.clients.values()) {
      if (clientRole(cockpit, client.clientId) === 'watch') {
        if (masked && client.pushTimer) {
          clearTimeout(client.pushTimer);
          client.pushTimer = undefined;
        }
        sendJson(client.ws, { type: 'mask', masked, ...(masked ? { reason: 'secret_fill' } : {}) });
      }
    }
    if (!masked) {
      void this.captureBootstrapScreenshot(cockpit);
    }
  }

  /** Highlights an active element rectangle in Watch mode; always cleared before `private_mode` control. */
  async highlightWatchRect(errandId: string, rect: WatchHighlightRect | null): Promise<void> {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit || cockpit.page.isClosed()) return;
    const cdp = cockpit.cdp;
    if (!cdp) return;
    /* eslint-disable no-catch-all/no-catch-all -- best-effort visual highlight must never fail errand execution */
    try {
      if (!rect || cockpit.activeControlClientId !== undefined) {
        await cdp.send('Overlay.hideHighlight');
        return;
      }
      await cdp.send('Overlay.enable');
      await cdp.send('Overlay.highlightRect', {
        x: Math.max(0, Math.round(rect.x)),
        y: Math.max(0, Math.round(rect.y)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        color: { r: 59, g: 130, b: 246, a: 0.22 },
        outlineColor: { r: 37, g: 99, b: 235, a: 0.9 },
      });
    } catch {
      // ignore CDP overlay error
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  /** Clears Watch overlays immediately on Take Control. */
  async clearWatchOverlay(errandId: string): Promise<void> {
    await this.highlightWatchRect(errandId, null);
  }

  /** Drains any queued human CDP input and releases held buttons/keys cleanly before state handoff. */
  async drainInput(errandId: string): Promise<void> {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return;
    cockpit.inputQueue.length = 0;
    cockpit.pendingMove = undefined;
    cockpit.pendingWheel = undefined;
    const active =
      cockpit.activeControlClientId !== undefined ? cockpit.clients.get(cockpit.activeControlClientId) : undefined;
    if (active) {
      this.enqueueSyntheticReleases(cockpit, active);
    }
    await Promise.race([
      Promise.all([cockpit.inputDrainPromise, cockpit.cleanupQueue, cockpit.toolbarQueue]),
      new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
    ]);
    await this.cancelPendingFileChoosers(cockpit);
  }

  /** Evicts any previous device's control socket when another principal device claims control. */
  async evictPriorController(errandId: string, newEpoch: number): Promise<void> {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return;
    cockpit.minControlEpoch = Math.max(cockpit.minControlEpoch, newEpoch);
    await this.drainInput(errandId);
    const activeId = cockpit.activeControlClientId;
    if (activeId === undefined) return;
    const active = cockpit.clients.get(activeId);
    if (active && active.controlEpoch < newEpoch) {
      cockpit.activeControlClientId = undefined;
      active.maxFps = this.watchMaxFps;
      sendJson(active.ws, { type: 'replaced', message: 'Control moved to another device.' });
      closeSocketBounded(active.ws, 4409, 'Replaced by another device');
    }
  }

  /** Broadcasts updated durable errand state to all connected Watch/Control sockets and enforces `private_mode`. */
  broadcastErrandState(errand: BrowserErrandRow): void {
    const cockpit = this.cockpits.get(errand.id);
    if (!cockpit) return;

    if (
      errand.control_epoch < cockpit.minControlEpoch ||
      (cockpit.latestErrand !== undefined &&
        (errand.control_epoch < cockpit.latestErrand.control_epoch ||
          (errand.control_epoch === cockpit.latestErrand.control_epoch &&
            errand.updated_at < cockpit.latestErrand.updated_at)))
    ) {
      return;
    }
    cockpit.latestErrand = errand;
    cockpit.minControlEpoch = Math.max(cockpit.minControlEpoch, errand.control_epoch);

    const wasPrivateMode = cockpit.privateMode;
    cockpit.privateMode = errand.private_mode === 1;

    if (errand.controller !== 'principal') {
      cockpit.activeControlClientId = undefined;
      for (const client of cockpit.clients.values()) {
        client.controlEpoch = errand.control_epoch;
        client.maxFps = this.watchMaxFps;
      }
    } else if (cockpit.activeControlClientId !== undefined) {
      const controller = cockpit.clients.get(cockpit.activeControlClientId);
      if (controller && controller.controlEpoch !== errand.control_epoch) {
        cockpit.activeControlClientId = undefined;
        controller.maxFps = this.watchMaxFps;
      }
    }

    if (cockpit.privateMode) {
      for (const client of cockpit.clients.values()) {
        if (client.clientId !== cockpit.activeControlClientId && client.pushTimer) {
          clearTimeout(client.pushTimer);
          client.pushTimer = undefined;
        }
      }
    }

    for (const client of cockpit.clients.values()) {
      const role = clientRole(cockpit, client.clientId);
      const pausedForPrivacy = errand.private_mode === 1 && role !== 'control';
      sendJson(client.ws, errandStatePayload(errand, role, pausedForPrivacy));
    }

    if (wasPrivateMode && !cockpit.privateMode) {
      cockpit.frameFenceGeneration += 1;
      cockpit.latestFrame = undefined;
      void this.captureBootstrapScreenshot(cockpit);
    }
    this.schedulePushForAllClients(cockpit);
  }

  /** Broadcasts synchronized decision updates (opened or cleared from web/chat) to every connected socket. */
  broadcastErrandDecision(errandId: string, decision: BrowserDecisionRow | null): void {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit) return;
    const payload = decision ? decisionPayload(decision) : { type: 'decision_cleared' };
    for (const client of cockpit.clients.values()) {
      sendJson(client.ws, payload);
    }
  }

  /** Resolves a pending native filechooser on the live errand page with host-staged files. */
  async resolveFileChooser(input: {
    readonly errandId: string;
    readonly modalId: string;
    readonly expectedEpoch: number;
    readonly filePaths: readonly string[];
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    const cockpit = this.cockpits.get(input.errandId);
    if (!cockpit || cockpit.page.isClosed()) return { ok: false, reason: 'not_live' };
    const errand = await new ErrandControlCoordinator(getDb()).getErrand(input.errandId);
    if (!errand || errand.controller !== 'principal' || errand.control_epoch !== input.expectedEpoch) {
      return { ok: false, reason: 'stale_epoch' };
    }
    const controller = getModalController(cockpit.page);
    if (!controller) return { ok: false, reason: 'no_modal' };
    const resolved = await controller.resolveFileChooser(input.modalId, input.filePaths);
    if (!resolved) return { ok: false, reason: 'modal_not_found' };
    this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
    return { ok: true };
  }

  /** Returns the currently active filechooser modal metadata if open on the errand's active tab. */
  getPendingFileChooser(errandId: string, modalId: string): { readonly isMultiple: boolean } | undefined {
    const cockpit = this.cockpits.get(errandId);
    if (!cockpit || cockpit.page.isClosed()) return undefined;
    const modal = getModalController(cockpit.page)
      ?.publicStates()
      .find((entry) => entry.kind === 'filechooser' && entry.id === modalId);
    if (!modal || modal.kind !== 'filechooser') return undefined;
    return { isMultiple: modal.isMultiple };
  }

  /** Handles an authenticated `/browser/<errandId>/ws` WebSocket upgrade. */
  async handleErrandUpgrade(
    wss: WebSocketServer,
    errandId: string,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    identity: VerifiedWebIdentity,
    policyDigest: string,
  ): Promise<void> {
    const ignoreErr = (): void => undefined;
    socket.on('error', ignoreErr);
    /* eslint-disable no-catch-all/no-catch-all -- upgrade errors fail closed with 404 */
    try {
      const db = getDb();
      const coordinator = new ErrandControlCoordinator(db);
      const errand = (await db.hasTable('gws_ea_browser_errands')) ? await coordinator.getErrand(errandId) : undefined;
      if (socket.destroyed) return;
      if (!errand) {
        socket.off('error', ignoreErr);
        refuseUpgrade(socket);
        return;
      }
      const closeNonLiveWs = (ws: WebSocket, currentErrand: BrowserErrandRow): void => {
        ws.on('error', () => undefined);
        sendJson(ws, errandStatePayload(currentErrand, 'watch', false, { live: false }));
        if (currentErrand.controller === 'completed' || currentErrand.controller === 'cancelled') {
          sendJson(ws, { type: 'ended', status: currentErrand.controller });
          closeSocketBounded(ws, 4410, 'Errand ended');
        } else {
          closeSocketBounded(ws, 4404, 'Errand tab not live');
        }
      };

      const initialCockpit = this.cockpits.get(errandId);
      if (!initialCockpit || initialCockpit.page.isClosed()) {
        socket.off('error', ignoreErr);
        wss.handleUpgrade(request, socket, head, (ws) => closeNonLiveWs(ws, errand));
        return;
      }

      const openDecision = await coordinator.getOpenDecision(errandId);
      if (socket.destroyed) return;
      const freshErrand = await coordinator.getErrand(errandId);
      if (socket.destroyed) return;
      if (!freshErrand) {
        socket.off('error', ignoreErr);
        refuseUpgrade(socket);
        return;
      }
      const currentCockpit = this.cockpits.get(errandId);
      if (!currentCockpit || currentCockpit.page.isClosed()) {
        socket.off('error', ignoreErr);
        wss.handleUpgrade(request, socket, head, (ws) => closeNonLiveWs(ws, freshErrand));
        return;
      }

      const rawQuery = (request.url ?? '').split('?', 2)[1] ?? '';
      const params = new URLSearchParams(rawQuery);
      const requestedMode = params.get('mode');

      socket.off('error', ignoreErr);
      wss.handleUpgrade(request, socket, head, (ws) => {
        const liveCockpit = this.cockpits.get(errandId);
        if (!liveCockpit || liveCockpit.page.isClosed()) {
          closeNonLiveWs(ws, freshErrand);
          return;
        }
        const known = liveCockpit.latestErrand;
        const authoritative =
          known &&
          (known.control_epoch > freshErrand.control_epoch ||
            (known.control_epoch === freshErrand.control_epoch && known.updated_at > freshErrand.updated_at))
            ? known
            : freshErrand;
        const grantControl =
          requestedMode === 'control' &&
          authoritative.controller === 'principal' &&
          authoritative.control_epoch >= liveCockpit.minControlEpoch &&
          liveCockpit.activeControlClientId === undefined;
        this.attachClient(liveCockpit, authoritative, openDecision, ws, identity, policyDigest, grantControl);
      });
    } catch {
      socket.off('error', ignoreErr);
      refuseUpgrade(socket);
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  async closeAll(closeReason = 'Host shutting down'): Promise<void> {
    const entries = [...this.cockpits.values()];
    this.cockpits.clear();
    await Promise.allSettled(entries.map((cockpit) => this.teardownCockpit(cockpit, closeReason)));
  }

  private bindPageListeners(cockpit: LiveErrandCockpit, page: Page): void {
    const onClose = (): void => {
      if (cockpit.page !== page) return;
      void this.detachErrand(cockpit.errandId, 'Tab closed');
    };
    const onFrameNavigated = (frame: Frame): void => {
      if (cockpit.page !== page || frame !== page.mainFrame()) return;
      cockpit.targetGeneration += 1;
      cockpit.minAcceptedClickSeq = cockpit.frameSeq + 1;
      cockpit.activeSelectId = undefined;
      cockpit.pendingMove = undefined;
      cockpit.pendingWheel = undefined;
      void this.broadcastPageMeta(cockpit);
      void this.captureBootstrapScreenshot(cockpit);
    };
    page.on('close', onClose);
    page.on('framenavigated', onFrameNavigated);

    const modalController = getModalController(page);
    const detachModal = modalController
      ? modalController.onChange((modals) => {
          if (cockpit.page !== page) return;
          this.broadcastModalState(cockpit, modals[0] ?? null);
        })
      : () => undefined;

    cockpit.detachPageListeners = () => {
      page.off('close', onClose);
      page.off('framenavigated', onFrameNavigated);
      detachModal();
    };
  }

  private async switchCockpitPage(cockpit: LiveErrandCockpit, nextPage: Page, nextTabId: string): Promise<void> {
    if (
      cockpit.switchState.status === 'idle' &&
      (nextPage.isClosed() || (cockpit.page === nextPage && cockpit.activeTabId === nextTabId))
    ) {
      return;
    }

    const switchGen = ++cockpit.switchGeneration;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    cockpit.switchState = {
      status: 'switching',
      targetPage: nextPage,
      targetTabId: nextTabId,
      generation: switchGen,
      ready,
    };

    try {
      cockpit.detachPageListeners();
      const oldPage = cockpit.page;
      const oldCdp = cockpit.cdp;
      cockpit.cdp = undefined;
      cockpit.cdpPage = undefined;
      cockpit.cdpPromise = undefined;
      cockpit.cdpPromisePage = undefined;
      cockpit.screencastActive = false;
      cockpit.screencastStarting = false;
      cockpit.activeSelectId = undefined;
      cockpit.frameFenceGeneration += 1;
      cockpit.latestFrame = undefined;
      cockpit.pageGeneration += 1;
      cockpit.targetGeneration += 1;
      cockpit.minAcceptedClickSeq = cockpit.frameSeq + 1;

      const droppedTasks = cockpit.inputQueue.splice(0, cockpit.inputQueue.length);
      for (const task of droppedTasks) task.onDrop?.();
      cockpit.pendingMove = undefined;
      cockpit.pendingWheel = undefined;
      for (const client of cockpit.clients.values()) {
        client.heldButtons.clear();
        client.heldKeys.clear();
      }

      if (oldCdp) {
        const previousDrain = cockpit.inputDrainPromise;
        const previousCleanup = cockpit.cleanupQueue;
        const hasInputToRelease =
          cockpit.inputDraining ||
          [...cockpit.clients.values()].some(
            (client) =>
              [...client.dispatchedButtons.values()].some((record) => record.target.cdp === oldCdp) ||
              [...client.dispatchedKeys.values()].some((record) => record.target.cdp === oldCdp),
          );
        if (hasInputToRelease) {
          await Promise.race([
            Promise.all([previousDrain.catch(() => undefined), previousCleanup.catch(() => undefined)]),
            new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
          ]);
          for (const client of cockpit.clients.values()) {
            await this.releaseDispatchedInputs(client, oldCdp);
          }
        }
        await oldCdp.send('Page.stopScreencast').catch(() => undefined);
        await oldCdp.send('Overlay.hideHighlight').catch(() => undefined);
        await oldCdp.detach().catch(() => undefined);
      }

      if (this.cockpits.get(cockpit.errandId) !== cockpit || cockpit.switchGeneration !== switchGen) {
        return;
      }

      let targetPage = nextPage;
      let targetTabId = nextTabId;
      if (targetPage.isClosed()) {
        const fallbackSummary = cockpit.tabManager?.tabsForErrand(cockpit.errandId).find((tab) => tab.activeForViewer);
        const fallbackPage = cockpit.tabManager?.activeTabForViewer(cockpit.errandId);
        if (fallbackPage && !fallbackPage.isClosed()) {
          targetPage = fallbackPage;
          targetTabId = fallbackSummary?.tabId ?? cockpit.activeTabId;
        } else if (!cockpit.tabManager && !oldPage.isClosed()) {
          targetPage = oldPage;
          targetTabId = cockpit.activeTabId;
        } else {
          cockpit.switchState = { status: 'idle' };
          void this.detachErrand(cockpit.errandId, 'Tab closed');
          return;
        }
      }

      cockpit.page = targetPage;
      cockpit.activeTabId = targetTabId;
      cockpit.pageGeneration += 1;
      cockpit.switchState = { status: 'idle' };
      this.bindPageListeners(cockpit, targetPage);
      resolveReady();

      const nextModal = getModalController(targetPage)?.publicStates()[0] ?? null;
      this.broadcastModalState(cockpit, nextModal);

      if (cockpit.clients.size > 0) {
        await this.ensureScreencast(cockpit);
        if (
          this.cockpits.get(cockpit.errandId) !== cockpit ||
          cockpit.switchGeneration !== switchGen ||
          cockpit.page !== targetPage ||
          targetPage.isClosed()
        ) {
          return;
        }
        await this.broadcastPageMeta(cockpit);
        await this.captureBootstrapScreenshot(cockpit);
      }
    } finally {
      if (cockpit.switchState.status === 'switching' && cockpit.switchState.generation === switchGen) {
        cockpit.switchState = { status: 'idle' };
      }
      resolveReady();
    }
  }

  private attachClient(
    cockpit: LiveErrandCockpit,
    errand: BrowserErrandRow,
    openDecision: BrowserDecisionRow | undefined,
    ws: WebSocket,
    identity: VerifiedWebIdentity,
    policyDigest: string,
    grantControl: boolean,
  ): void {
    const clientId = ++this.nextClientId;
    const role: CockpitClientRole = grantControl ? 'control' : 'watch';
    const heartbeatTimer = setInterval(() => {
      void this.runClientHeartbeat(cockpit, clientId);
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref();

    const client: CockpitClient = {
      clientId,
      ws,
      identity,
      policyDigest,
      controlEpoch: errand.control_epoch,
      maxFps: role === 'control' ? this.controlMaxFps : this.watchMaxFps,
      lastSentSeq: 0,
      lastSentAtMs: 0,
      inFlightSend: false,
      pushTimer: undefined,
      heartbeatTimer,
      awaitingPong: false,
      discreteTimestamps: [],
      continuousTimestamps: [],
      heldButtons: new Set(),
      heldKeys: new Map(),
      dispatchedButtons: new Map(),
      dispatchedKeys: new Map(),
    };

    cockpit.clients.set(clientId, client);
    if (role === 'control') {
      cockpit.activeControlClientId = clientId;
      cockpit.privateMode = true;
      void this.clearWatchOverlay(cockpit.errandId);
      const pausedPayload = errandStatePayload({ ...errand, private_mode: 1 }, 'watch', true);
      for (const other of cockpit.clients.values()) {
        if (other.clientId !== clientId) {
          if (other.pushTimer) {
            clearTimeout(other.pushTimer);
            other.pushTimer = undefined;
          }
          sendJson(other.ws, pausedPayload);
        }
      }
    } else if (errand.private_mode === 1) {
      cockpit.privateMode = true;
      for (const other of cockpit.clients.values()) {
        if (other.clientId !== cockpit.activeControlClientId && other.pushTimer) {
          clearTimeout(other.pushTimer);
          other.pushTimer = undefined;
        }
      }
    }

    const pausedForPrivacy =
      (cockpit.privateMode || errand.private_mode === 1) && clientId !== cockpit.activeControlClientId;
    sendJson(ws, errandStatePayload(errand, role, pausedForPrivacy));

    if (openDecision) {
      sendJson(ws, decisionPayload(openDecision));
    }
    if (cockpit.secretMasked && role === 'watch') {
      sendJson(ws, { type: 'mask', masked: true, reason: 'secret_fill' });
    }
    const activeModal =
      cockpit.switchState.status === 'idle' ? (getModalController(cockpit.page)?.publicStates()[0] ?? null) : null;
    if (activeModal) {
      sendJson(ws, { type: 'modal', modal: activeModal });
    }

    ws.on('pong', () => {
      client.awaitingPong = false;
    });
    ws.on('message', (data, isBinary) => {
      this.handleClientMessage(cockpit, client, data, isBinary);
    });
    ws.on('close', () => {
      void this.detachClient(cockpit, clientId, false);
    });
    ws.on('error', () => {
      void this.detachClient(cockpit, clientId, true);
    });

    void (async () => {
      await this.ensureScreencast(cockpit);
      await this.broadcastPageMeta(cockpit);
      if (cockpit.latestFrame) {
        this.schedulePushForClient(cockpit, client);
      } else {
        await this.captureBootstrapScreenshot(cockpit);
      }
    })();
  }

  private async detachClient(cockpit: LiveErrandCockpit, clientId: number, terminate: boolean): Promise<void> {
    const client = cockpit.clients.get(clientId);
    if (!client) return;
    cockpit.clients.delete(clientId);
    clearInterval(client.heartbeatTimer);
    if (client.pushTimer) {
      clearTimeout(client.pushTimer);
      client.pushTimer = undefined;
    }
    if (terminate) client.ws.terminate();

    const wasController = cockpit.activeControlClientId === clientId;
    if (wasController) {
      cockpit.activeControlClientId = undefined;
      cockpit.inputQueue.length = 0;
      cockpit.pendingMove = undefined;
      cockpit.pendingWheel = undefined;
      this.enqueueSyntheticReleases(cockpit, client);
      await Promise.race([
        Promise.all([cockpit.inputDrainPromise, cockpit.cleanupQueue]),
        new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
      ]);
      // Freeze active principal control on disconnect without ever waking agent.
      await this.onControlDisconnect(cockpit.errandId, client.controlEpoch);
    }

    if (cockpit.clients.size === 0 && cockpit.cdp && !cockpit.page.isClosed()) {
      await this.stopScreencast(cockpit);
    }
  }

  private async runClientHeartbeat(cockpit: LiveErrandCockpit, clientId: number): Promise<void> {
    const client = cockpit.clients.get(clientId);
    if (!client) return;
    const now = Date.now();
    let authValid = now < client.identity.expiresAtMs;
    if (authValid) {
      /* eslint-disable no-catch-all/no-catch-all -- policy or principal verification errors fail closed */
      try {
        const policy = await this.readPolicy();
        const policyOk = policy.status === 'enabled' && webPolicyDigest(policy.config) === client.policyDigest;
        authValid = policyOk && (await this.isPrincipal(client.identity.email));
      } catch {
        authValid = false;
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }
    if (!cockpit.clients.has(clientId)) return;
    if (!authValid) {
      closeSocketBounded(client.ws, 4401, 'Session expired');
      await this.detachClient(cockpit, clientId, false);
      return;
    }
    if (client.awaitingPong) {
      await this.detachClient(cockpit, clientId, true);
      return;
    }
    client.awaitingPong = true;
    try {
      client.ws.ping();
      // eslint-disable-next-line no-catch-all/no-catch-all -- ping failure indicates dead socket
    } catch {
      await this.detachClient(cockpit, clientId, true);
    }
  }

  private async ensureCdp(cockpit: LiveErrandCockpit): Promise<CDPSession | undefined> {
    while (cockpit.switchState.status === 'switching') {
      await cockpit.switchState.ready;
      if (this.cockpits.get(cockpit.errandId) !== cockpit) return undefined;
    }
    const allocatedPage = cockpit.page;
    const allocatedPageGen = cockpit.pageGeneration;
    if (allocatedPage.isClosed()) return undefined;
    if (cockpit.cdp && cockpit.cdpPage === allocatedPage && cockpit.cdpPageGeneration === allocatedPageGen) {
      return cockpit.cdp;
    }
    if (
      cockpit.cdpPromise &&
      cockpit.cdpPromisePage === allocatedPage &&
      cockpit.cdpPromisePageGeneration === allocatedPageGen
    ) {
      return cockpit.cdpPromise;
    }
    const pending = (async (): Promise<CDPSession | undefined> => {
      const cdp = await allocatedPage.context().newCDPSession(allocatedPage);
      if (
        this.cockpits.get(cockpit.errandId) !== cockpit ||
        cockpit.switchState.status === 'switching' ||
        cockpit.page !== allocatedPage ||
        cockpit.pageGeneration !== allocatedPageGen ||
        allocatedPage.isClosed()
      ) {
        await cdp.detach().catch(() => undefined);
        return undefined;
      }
      cdp.on('Page.screencastFrame', (event) => {
        this.handleScreencastFrame(cockpit, cdp, event);
      });
      cockpit.cdp = cdp;
      cockpit.cdpPage = allocatedPage;
      cockpit.cdpPageGeneration = allocatedPageGen;
      const activeController =
        cockpit.activeControlClientId !== undefined ? cockpit.clients.get(cockpit.activeControlClientId) : undefined;
      if (
        activeController &&
        this.isActiveController(cockpit, activeController) &&
        (cockpit.inputQueue.length > 0 || cockpit.pendingMove !== undefined || cockpit.pendingWheel !== undefined)
      ) {
        this.pumpInput(cockpit, activeController);
      }
      return cdp;
    })();
    cockpit.cdpPromise = pending;
    cockpit.cdpPromisePage = allocatedPage;
    cockpit.cdpPromisePageGeneration = allocatedPageGen;
    try {
      return await pending;
    } finally {
      if (cockpit.cdpPromise === pending) {
        cockpit.cdpPromise = undefined;
        cockpit.cdpPromisePage = undefined;
      }
    }
  }

  private async ensureScreencast(cockpit: LiveErrandCockpit): Promise<void> {
    /* eslint-disable no-catch-all/no-catch-all -- screencast start failures must not crash the host */
    try {
      const cdp = await this.ensureCdp(cockpit);
      if (
        !cdp ||
        this.cockpits.get(cockpit.errandId) !== cockpit ||
        cockpit.cdp !== cdp ||
        cockpit.clients.size === 0 ||
        cockpit.page.isClosed()
      ) {
        return;
      }
      if (cockpit.screencastActive || cockpit.screencastStarting) return;
      cockpit.screencastStarting = true;
      try {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: SCREENCAST_QUALITY,
          maxWidth: ERRAND_VIEWPORT_WIDTH,
          maxHeight: ERRAND_VIEWPORT_HEIGHT,
          everyNthFrame: 1,
        });
        if (this.cockpits.get(cockpit.errandId) === cockpit && cockpit.cdp === cdp && !cockpit.page.isClosed()) {
          cockpit.screencastActive = true;
        }
      } finally {
        if (cockpit.cdp === cdp) cockpit.screencastStarting = false;
      }
    } catch (error) {
      log.warn('Failed to start errand cockpit screencast', { errandId: cockpit.errandId, error: String(error) });
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private async stopScreencast(cockpit: LiveErrandCockpit): Promise<void> {
    const cdp = cockpit.cdp;
    if (!cdp) return;
    if (cockpit.screencastActive) {
      cockpit.screencastActive = false;
      await cdp.send('Page.stopScreencast').catch(() => undefined);
    }
    await cdp.send('Overlay.hideHighlight').catch(() => undefined);
  }

  /** Captures a bootstrap screenshot so newly connected viewers see the page immediately before the next paint. */
  private async captureBootstrapScreenshot(cockpit: LiveErrandCockpit): Promise<void> {
    const capturedCdp = cockpit.cdp;
    const capturedPage = cockpit.page;
    const capturedTabId = cockpit.activeTabId;
    const capturedGen = cockpit.targetGeneration;
    const capturedFenceGen = cockpit.frameFenceGeneration;
    if (
      !capturedCdp ||
      capturedPage.isClosed() ||
      cockpit.clients.size === 0 ||
      (cockpit.secretMasked && cockpit.activeControlClientId === undefined)
    ) {
      return;
    }
    /* eslint-disable no-catch-all/no-catch-all -- transient screenshot failures are superseded by screencast frames */
    try {
      const shot = await capturedCdp.send('Page.captureScreenshot', { format: 'jpeg', quality: SCREENCAST_QUALITY });
      if (
        !shot?.data ||
        this.cockpits.get(cockpit.errandId) !== cockpit ||
        cockpit.page !== capturedPage ||
        cockpit.cdp !== capturedCdp ||
        cockpit.activeTabId !== capturedTabId ||
        cockpit.targetGeneration !== capturedGen ||
        cockpit.frameFenceGeneration !== capturedFenceGen ||
        (cockpit.secretMasked && cockpit.activeControlClientId === undefined) ||
        capturedPage.isClosed() ||
        cockpit.clients.size === 0
      ) {
        return;
      }
      const jpeg = Buffer.from(shot.data, 'base64');
      cockpit.frameSeq += 1;
      cockpit.latestFrame = {
        seq: cockpit.frameSeq,
        capturedAtMs: Date.now(),
        tabId: capturedTabId,
        width: ERRAND_VIEWPORT_WIDTH,
        height: ERRAND_VIEWPORT_HEIGHT,
        jpeg,
        watchEligible: !cockpit.secretMasked,
      };
      this.schedulePushForAllClients(cockpit);
    } catch {
      // ignore
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  /**
   * Immediately acknowledges Chrome's screencast frame and overwrites the single latest-frame buffer.
   * Per-client push pacing runs independently so a stalled viewer never delays Chrome or healthy viewers.
   */
  private handleScreencastFrame(
    cockpit: LiveErrandCockpit,
    cdp: CDPSession,
    event: {
      readonly data: string;
      readonly metadata: { readonly deviceWidth: number; readonly deviceHeight: number };
      readonly sessionId: number;
    },
  ): void {
    void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    if (
      this.cockpits.get(cockpit.errandId) !== cockpit ||
      cockpit.cdp !== cdp ||
      cockpit.page.isClosed() ||
      cockpit.clients.size === 0 ||
      (cockpit.secretMasked && cockpit.activeControlClientId === undefined)
    ) {
      return;
    }

    const width =
      Number.isFinite(event.metadata.deviceWidth) && event.metadata.deviceWidth > 0
        ? Math.round(event.metadata.deviceWidth)
        : ERRAND_VIEWPORT_WIDTH;
    const height =
      Number.isFinite(event.metadata.deviceHeight) && event.metadata.deviceHeight > 0
        ? Math.round(event.metadata.deviceHeight)
        : ERRAND_VIEWPORT_HEIGHT;

    cockpit.frameSeq += 1;
    cockpit.latestFrame = {
      seq: cockpit.frameSeq,
      capturedAtMs: Date.now(),
      tabId: cockpit.activeTabId,
      width,
      height,
      jpeg: Buffer.from(event.data, 'base64'),
      watchEligible: !cockpit.secretMasked,
    };
    this.schedulePushForAllClients(cockpit);
  }

  private schedulePushForAllClients(cockpit: LiveErrandCockpit): void {
    for (const client of cockpit.clients.values()) {
      this.schedulePushForClient(cockpit, client);
    }
  }

  private canReceiveFrames(cockpit: LiveErrandCockpit, client: CockpitClient, frame: LatestFrame): boolean {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const isController =
      cockpit.activeControlClientId !== undefined && client.clientId === cockpit.activeControlClientId;
    if (
      !isController &&
      (cockpit.privateMode ||
        cockpit.activeControlClientId !== undefined ||
        cockpit.secretMasked ||
        !frame.watchEligible)
    ) {
      return false;
    }
    return true;
  }

  private schedulePushForClient(cockpit: LiveErrandCockpit, client: CockpitClient): void {
    const frame = cockpit.latestFrame;
    if (!frame || frame.seq <= client.lastSentSeq) return;
    if (!this.canReceiveFrames(cockpit, client, frame)) return;
    if (client.inFlightSend || client.pushTimer !== undefined) return;

    const minIntervalMs = Math.max(16, Math.floor(1_000 / Math.max(1, client.maxFps)));
    const elapsed = Date.now() - client.lastSentAtMs;
    const delayMs = elapsed >= minIntervalMs ? 0 : minIntervalMs - elapsed;

    const flush = (): void => {
      client.pushTimer = undefined;
      const latest = cockpit.latestFrame;
      if (!latest || latest.seq <= client.lastSentSeq) return;
      if (!this.canReceiveFrames(cockpit, client, latest)) return;
      if (client.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        // Skip intermediate frames while this slow client drains without blocking Chrome or other viewers.
        client.pushTimer = setTimeout(flush, 100);
        client.pushTimer.unref();
        return;
      }

      client.inFlightSend = true;
      client.lastSentSeq = latest.seq;
      client.lastSentAtMs = Date.now();
      sendJson(client.ws, {
        type: 'frame_meta',
        seq: latest.seq,
        capturedAtMs: latest.capturedAtMs,
        tabId: latest.tabId,
        width: latest.width,
        height: latest.height,
      });
      try {
        client.ws.send(latest.jpeg, { binary: true }, () => {
          client.inFlightSend = false;
          if (cockpit.latestFrame && cockpit.latestFrame.seq > client.lastSentSeq) {
            this.schedulePushForClient(cockpit, client);
          }
        });
        // eslint-disable-next-line no-catch-all/no-catch-all -- send failure clears inFlightSend so disconnect handler cleans up
      } catch {
        client.inFlightSend = false;
      }
    };

    if (delayMs === 0) {
      flush();
    } else {
      client.pushTimer = setTimeout(flush, delayMs);
      client.pushTimer.unref();
    }
  }

  private async broadcastPageMeta(cockpit: LiveErrandCockpit): Promise<void> {
    if (cockpit.page.isClosed() || cockpit.clients.size === 0) return;
    const capturedPage = cockpit.page;
    const capturedCdp = cockpit.cdp;
    const capturedTabId = cockpit.activeTabId;
    const capturedGen = cockpit.targetGeneration;
    const history = capturedCdp
      ? await capturedCdp.send('Page.getNavigationHistory').catch(() => undefined)
      : undefined;
    if (
      this.cockpits.get(cockpit.errandId) !== cockpit ||
      cockpit.page !== capturedPage ||
      cockpit.cdp !== capturedCdp ||
      cockpit.activeTabId !== capturedTabId ||
      cockpit.targetGeneration !== capturedGen ||
      capturedPage.isClosed() ||
      cockpit.clients.size === 0
    ) {
      return;
    }
    const canGoBack = Boolean(
      history &&
      history.currentIndex > 0 &&
      history.entries[history.currentIndex - 1]?.url &&
      history.entries[history.currentIndex - 1].url !== 'about:blank',
    );
    const rawUrl = capturedPage.url();
    const isErrorPage = rawUrl.startsWith('chrome-error://');
    let safeUrl = '';
    let host = '';
    let urlPath = '';
    let site = '';
    if (rawUrl === 'about:blank') {
      safeUrl = 'about:blank';
    } else if (URL.canParse(rawUrl)) {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const asciiHost = stripControlChars(parsed.hostname);
        const sanitized = sanitizeBrowserUrl(capturedPage, rawUrl);
        if (
          pageHostnameIsPrivate(capturedPage, asciiHost) ||
          !sanitized ||
          !URL.canParse(sanitized) ||
          pageHostnameIsPrivate(capturedPage, stripControlChars(new URL(sanitized).hostname))
        ) {
          safeUrl = '[redacted]';
          host = '[redacted]';
          urlPath = '[redacted]';
          site = '';
        } else {
          const safeParsed = new URL(sanitized);
          safeUrl = stripControlChars(sanitized);
          host = stripControlChars(safeParsed.hostname);
          urlPath = stripControlChars(`${safeParsed.pathname}${safeParsed.search}`);
          site = stripControlChars(registrableSite(sanitized) ?? '');
        }
      }
    }
    const tabs = this.getTabs(cockpit.errandId);
    const payload = {
      type: 'state',
      url: safeUrl,
      host,
      path: urlPath,
      site,
      isErrorPage,
      canGoBack,
      viewportWidth: ERRAND_VIEWPORT_WIDTH,
      viewportHeight: ERRAND_VIEWPORT_HEIGHT,
      activeTabId: capturedTabId,
      tabs,
    };
    for (const client of cockpit.clients.values()) {
      sendJson(client.ws, payload);
    }
  }

  private broadcastModalState(cockpit: LiveErrandCockpit, modal: PublicModalState | null): void {
    for (const client of cockpit.clients.values()) {
      sendJson(client.ws, { type: 'modal', modal });
    }
  }

  private handleClientMessage(
    cockpit: LiveErrandCockpit,
    client: CockpitClient,
    data: RawData,
    isBinary: boolean,
  ): void {
    if (isBinary) {
      closeSocketBounded(client.ws, 1003, 'Binary messages are not accepted');
      return;
    }
    const decoded = decodeUtf8(data);
    if (decoded === undefined) {
      closeSocketBounded(client.ws, 1008, 'Invalid UTF-8 frame');
      return;
    }
    const msg = parseCockpitMessage(decoded);
    if (!msg) {
      closeSocketBounded(client.ws, 1008, 'Invalid message');
      return;
    }
    if (msg.type === 'frame_ack') {
      if (cockpit.latestFrame && cockpit.latestFrame.seq > client.lastSentSeq) {
        this.schedulePushForClient(cockpit, client);
      }
      return;
    }
    if (msg.type === 'switch_tab') {
      if (
        (cockpit.privateMode || cockpit.activeControlClientId !== undefined) &&
        !this.isActiveController(cockpit, client)
      ) {
        if (cockpit.activeControlClientId !== client.clientId) {
          sendJson(client.ws, {
            type: 'toast',
            code: 'watch_only',
            message: 'Tap Take control to interact with this page.',
          });
        }
        return;
      }
      if (!checkRateLimit(client.discreteTimestamps, MAX_DISCRETE_EVENTS_PER_SEC, Date.now())) {
        closeSocketBounded(client.ws, 1008, 'Rate limit exceeded');
        return;
      }
      if (cockpit.tabManager) {
        cockpit.tabManager.selectViewerTab(cockpit.errandId, msg.tabId);
      }
      return;
    }

    if (!this.isActiveController(cockpit, client)) {
      if (cockpit.activeControlClientId !== client.clientId) {
        sendJson(client.ws, {
          type: 'toast',
          code: 'watch_only',
          message: 'Tap Take control to interact with this page.',
        });
      }
      return;
    }

    const now = Date.now();
    if (msg.type === 'pointermove' || msg.type === 'wheel') {
      if (!checkRateLimit(client.continuousTimestamps, MAX_CONTINUOUS_EVENTS_PER_SEC, now)) return;
    } else if (!checkRateLimit(client.discreteTimestamps, MAX_DISCRETE_EVENTS_PER_SEC, now)) {
      closeSocketBounded(client.ws, 1008, 'Rate limit exceeded');
      return;
    }

    switch (msg.type) {
      case 'pointerdown': {
        // Seq + frame-age fencing: drop clicks aimed at an outdated tab/navigation or stale frame.
        if (msg.frameSeq !== undefined && msg.frameSeq < cockpit.minAcceptedClickSeq) {
          sendJson(client.ws, {
            type: 'toast',
            code: 'stale_frame',
            message: 'Page changed before that tap — try again on the current view.',
          });
          return;
        }
        if (msg.frameCapturedAtMs !== undefined && now - msg.frameCapturedAtMs > this.maxClickFrameAgeMs) {
          sendJson(client.ws, {
            type: 'toast',
            code: 'stale_frame',
            message: 'View was out of date — refreshed before tapping.',
          });
          void this.captureBootstrapScreenshot(cockpit);
          return;
        }
        const beforeMask = computeButtonMask(client.heldButtons);
        client.heldButtons.add(msg.button);
        const afterMask = computeButtonMask(client.heldButtons);
        const expectedPageGen = cockpit.pageGeneration;
        const expectedGen = cockpit.targetGeneration;
        const expectedEpoch = client.controlEpoch;
        const expectedPage = cockpit.page;
        this.enqueueInput(
          cockpit,
          client,
          async (cdp) => {
            const recheckClick = (): boolean => {
              if (
                this.cockpits.get(cockpit.errandId) !== cockpit ||
                cockpit.switchState.status !== 'idle' ||
                cockpit.activeControlClientId !== client.clientId ||
                client.controlEpoch !== expectedEpoch ||
                client.controlEpoch < cockpit.minControlEpoch ||
                cockpit.cdp !== cdp ||
                cockpit.cdpPage !== expectedPage ||
                cockpit.page.isClosed()
              ) {
                client.heldButtons.delete(msg.button);
                return false;
              }
              const stale =
                cockpit.page !== expectedPage ||
                cockpit.pageGeneration !== expectedPageGen ||
                cockpit.targetGeneration !== expectedGen ||
                (msg.frameSeq !== undefined && msg.frameSeq < cockpit.minAcceptedClickSeq) ||
                (msg.frameCapturedAtMs !== undefined && Date.now() - msg.frameCapturedAtMs > this.maxClickFrameAgeMs);
              if (stale) {
                client.heldButtons.delete(msg.button);
                sendJson(client.ws, {
                  type: 'toast',
                  code: 'stale_frame',
                  message: 'Page changed before that tap — try again on the current view.',
                });
                return false;
              }
              return true;
            };
            if (!recheckClick()) return;
            const interceptedSelect = await this.inspectNativeSelectAt(cockpit, msg.x, msg.y);
            if (!recheckClick()) return;
            if (interceptedSelect) {
              client.heldButtons.delete(msg.button);
              cockpit.activeSelectId = interceptedSelect.selectId;
              sendJson(client.ws, { type: 'select_overlay', ...interceptedSelect });
              return;
            }
            await cdp.send(
              'Input.dispatchMouseEvent',
              buildMouseMoveParams({ x: msg.x, y: msg.y, button: 'none', buttons: beforeMask }),
            );
            if (!recheckClick()) return;
            const recorded = await this.onPrincipalInteracted(cockpit.errandId, expectedEpoch, true);
            if (recorded === false) {
              client.heldButtons.delete(msg.button);
              return;
            }
            if (!recheckClick()) return;
            client.dispatchedButtons.set(msg.button, {
              target: { page: expectedPage, cdp, pageGeneration: expectedPageGen },
              x: msg.x,
              y: msg.y,
            });
            await cdp.send(
              'Input.dispatchMouseEvent',
              buildMouseButtonParams({
                type: 'mousePressed',
                x: msg.x,
                y: msg.y,
                button: msg.button,
                buttons: afterMask,
                clickCount: msg.clickCount,
              }),
            );
          },
          { mode: 'click', onDrop: () => client.heldButtons.delete(msg.button) },
        );
        break;
      }
      case 'pointermove': {
        const mask = computeButtonMask(client.heldButtons);
        const button = primaryHeldButton(client.heldButtons);
        cockpit.pendingMove = { x: msg.x, y: msg.y, button, mask, fence: this.captureInputFence(cockpit, client) };
        this.pumpInput(cockpit, client);
        break;
      }
      case 'pointerup': {
        client.heldButtons.delete(msg.button);
        const fence = this.captureInputFence(cockpit, client);
        this.enqueueInput(
          cockpit,
          client,
          async (cdp) => {
            const dispatched = client.dispatchedButtons.get(msg.button);
            if (!dispatched || !this.isDispatchedTargetActive(cockpit, dispatched.target, cdp)) return;
            client.dispatchedButtons.delete(msg.button);
            const remainingMask = computeButtonMask(
              new Set(
                [...client.dispatchedButtons.entries()]
                  .filter(([, record]) => record.target.cdp === cdp)
                  .map(([button]) => button),
              ),
            );
            await cdp.send(
              'Input.dispatchMouseEvent',
              buildMouseButtonParams({
                type: 'mouseReleased',
                x: msg.x,
                y: msg.y,
                button: msg.button,
                buttons: remainingMask,
                clickCount: msg.clickCount,
              }),
            );
          },
          { mode: 'release', fence },
        );
        break;
      }
      case 'wheel': {
        const fence = this.captureInputFence(cockpit, client);
        if (cockpit.pendingWheel && this.fencesEqual(cockpit.pendingWheel.fence, fence)) {
          cockpit.pendingWheel = {
            x: msg.x,
            y: msg.y,
            deltaX: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, cockpit.pendingWheel.deltaX + msg.deltaX)),
            deltaY: Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, cockpit.pendingWheel.deltaY + msg.deltaY)),
            fence,
          };
        } else {
          cockpit.pendingWheel = { x: msg.x, y: msg.y, deltaX: msg.deltaX, deltaY: msg.deltaY, fence };
        }
        this.pumpInput(cockpit, client);
        break;
      }
      case 'key': {
        const { descriptor, action, modifiers } = msg;
        const possibleSubmit = descriptor.key === 'Enter' || descriptor.key === ' ';
        const fence = this.captureInputFence(cockpit, client);
        if (action === 'down') {
          client.heldKeys.set(descriptor.code, { descriptor, modifiers });
          this.enqueueInput(
            cockpit,
            client,
            async (cdp) => {
              if (possibleSubmit) {
                const recorded = await this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, true);
                if (recorded === false || !this.isInputFenceValid(cockpit, client, fence, cdp)) {
                  client.heldKeys.delete(descriptor.code);
                  return;
                }
              } else {
                void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
              }
              client.dispatchedKeys.set(descriptor.code, {
                target: { page: fence.page, cdp, pageGeneration: fence.pageGeneration },
                descriptor,
                modifiers,
              });
              await cdp.send('Input.dispatchKeyEvent', buildKeyEventParams('rawKeyDown', descriptor, modifiers));
            },
            { mode: 'strict', fence, onDrop: () => client.heldKeys.delete(descriptor.code) },
          );
        } else if (action === 'up') {
          client.heldKeys.delete(descriptor.code);
          this.enqueueInput(
            cockpit,
            client,
            async (cdp) => {
              const dispatched = client.dispatchedKeys.get(descriptor.code);
              if (!dispatched || !this.isDispatchedTargetActive(cockpit, dispatched.target, cdp)) return;
              const sameDocument = this.isInputFenceValid(cockpit, client, fence, cdp);
              if (sameDocument && possibleSubmit) {
                const recorded = await this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, true);
                if (
                  recorded === false ||
                  client.dispatchedKeys.get(descriptor.code) !== dispatched ||
                  !this.isReleaseAllowed(cockpit, client, fence, cdp) ||
                  !this.isDispatchedTargetActive(cockpit, dispatched.target, cdp)
                ) {
                  if (dispatched.target.page.isClosed() && client.dispatchedKeys.get(descriptor.code) === dispatched) {
                    client.dispatchedKeys.delete(descriptor.code);
                  }
                  return;
                }
              } else {
                void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
              }
              client.dispatchedKeys.delete(descriptor.code);
              await cdp.send('Input.dispatchKeyEvent', buildKeyEventParams('keyUp', descriptor, modifiers));
            },
            { mode: 'release', fence },
          );
        } else {
          this.enqueueInput(
            cockpit,
            client,
            async (cdp) => {
              if (possibleSubmit) {
                const recorded = await this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, true);
                if (recorded === false || !this.isInputFenceValid(cockpit, client, fence, cdp)) return;
              } else {
                void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
              }
              const target: DispatchedInputTarget = {
                page: fence.page,
                cdp,
                pageGeneration: fence.pageGeneration,
              };
              client.dispatchedKeys.set(descriptor.code, { target, descriptor, modifiers });
              await cdp.send('Input.dispatchKeyEvent', buildKeyEventParams('rawKeyDown', descriptor, modifiers));
              if (descriptor.text !== undefined && this.isInputFenceValid(cockpit, client, fence, cdp)) {
                await cdp.send('Input.dispatchKeyEvent', buildKeyEventParams('char', descriptor, modifiers));
              }
              const dispatched = client.dispatchedKeys.get(descriptor.code);
              if (
                dispatched &&
                this.isReleaseAllowed(cockpit, client, fence, cdp) &&
                this.isDispatchedTargetActive(cockpit, dispatched.target, cdp)
              ) {
                client.dispatchedKeys.delete(descriptor.code);
                await cdp.send('Input.dispatchKeyEvent', buildKeyEventParams('keyUp', descriptor, modifiers));
              }
            },
            { mode: 'strict', fence },
          );
        }
        break;
      }
      case 'text': {
        const fence = this.captureInputFence(cockpit, client);
        this.enqueueInput(
          cockpit,
          client,
          async (cdp) => {
            void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
            await cdp.send('Input.insertText', { text: msg.text });
          },
          { mode: 'strict', fence },
        );
        break;
      }
      case 'command': {
        const fence = this.captureInputFence(cockpit, client);
        this.enqueueInput(
          cockpit,
          client,
          async (cdp) => {
            void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
            await cdp.send('Input.dispatchKeyEvent', buildEditingCommandParams(msg.name));
            if (this.isReleaseAllowed(cockpit, client, fence, cdp)) {
              await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp' });
            }
          },
          { mode: 'strict', fence },
        );
        break;
      }
      case 'select_choose': {
        if (cockpit.activeSelectId !== msg.selectId) return;
        cockpit.activeSelectId = undefined;
        const fence = this.captureInputFence(cockpit, client);
        this.enqueueInput(
          cockpit,
          client,
          async (cdp) => {
            void this.onPrincipalInteracted(cockpit.errandId, fence.controlEpoch, false);
            await this.applyNativeSelectChoice(cockpit, msg.selectId, msg.indices);
            if (this.isInputFenceValid(cockpit, client, fence, cdp)) {
              await this.captureBootstrapScreenshot(cockpit);
            }
          },
          { mode: 'strict', fence },
        );
        break;
      }
      case 'modal_dialog_reply': {
        const expectedEpoch = client.controlEpoch;
        this.enqueueToolbar(cockpit, client, async (isStillOwner) => {
          const page = cockpit.page;
          const controller = getModalController(page);
          if (!controller || !isStillOwner()) return;
          const hasPendingDialog = controller
            .publicStates()
            .some((entry) => entry.kind === 'dialog' && entry.id === msg.id);
          if (!hasPendingDialog) {
            sendJson(client.ws, { type: 'modal', modal: controller.publicStates()[0] ?? null });
            return;
          }
          if (msg.accept) {
            const recorded = await this.onPrincipalInteracted(cockpit.errandId, expectedEpoch, true);
            if (!isStillOwner()) return;
            if (recorded === false) {
              sendJson(client.ws, {
                type: 'toast',
                code: 'dialog_record_failed',
                message: 'Could not record dialog response — please try again.',
              });
              this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
              return;
            }
            const stillPending = controller
              .publicStates()
              .some((entry) => entry.kind === 'dialog' && entry.id === msg.id);
            if (!stillPending) {
              this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
              return;
            }
          } else {
            void this.onPrincipalInteracted(cockpit.errandId, expectedEpoch, false);
          }
          await controller.resolveDialog(msg.id, { accept: msg.accept, promptText: msg.promptText });
          if (isStillOwner()) this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
        });
        break;
      }
      case 'modal_filechooser_cancel': {
        this.enqueueToolbar(cockpit, client, async (isStillOwner) => {
          const page = cockpit.page;
          const controller = getModalController(page);
          if (!controller || !isStillOwner()) return;
          const handled = await controller.resolveFileChooser(msg.id, []);
          if (handled && isStillOwner()) this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
        });
        break;
      }
      case 'back': {
        this.enqueueToolbar(cockpit, client, async (isStillOwner) => {
          const cdp = cockpit.cdp;
          const page = cockpit.page;
          const epoch = client.controlEpoch;
          if (!cdp || page.isClosed() || !isStillOwner()) return;
          const history = await cdp.send('Page.getNavigationHistory').catch(() => undefined);
          if (!isStillOwner()) return;
          if (!history || history.currentIndex <= 0) return;
          const prev = history.entries[history.currentIndex - 1];
          if (!prev || prev.url === 'about:blank') return;
          await cdp.send('Page.navigateToHistoryEntry', { entryId: prev.id }).catch(() => undefined);
          if (
            this.cockpits.get(cockpit.errandId) !== cockpit ||
            cockpit.activeControlClientId !== client.clientId ||
            client.controlEpoch !== epoch ||
            client.controlEpoch < cockpit.minControlEpoch ||
            cockpit.page !== page ||
            cockpit.cdp !== cdp ||
            page.isClosed()
          ) {
            return;
          }
          await this.broadcastPageMeta(cockpit);
          await this.captureBootstrapScreenshot(cockpit);
        });
        break;
      }
      case 'reload': {
        this.enqueueToolbar(cockpit, client, async (isStillOwner) => {
          const cdp = cockpit.cdp;
          const page = cockpit.page;
          const epoch = client.controlEpoch;
          if (!cdp || page.isClosed() || !isStillOwner()) return;
          await cdp.send('Page.reload').catch(() => undefined);
          if (
            this.cockpits.get(cockpit.errandId) !== cockpit ||
            cockpit.activeControlClientId !== client.clientId ||
            client.controlEpoch !== epoch ||
            client.controlEpoch < cockpit.minControlEpoch ||
            cockpit.page !== page ||
            cockpit.cdp !== cdp ||
            page.isClosed()
          ) {
            return;
          }
          await this.broadcastPageMeta(cockpit);
          await this.captureBootstrapScreenshot(cockpit);
        });
        break;
      }
    }
  }

  /** Inspects whether `(x, y)` hits a native `<select>` so mobile clients get a real touch-friendly picker overlay. */
  private async inspectNativeSelectAt(
    cockpit: LiveErrandCockpit,
    x: number,
    y: number,
  ): Promise<SelectOverlaySnapshot | undefined> {
    /* eslint-disable no-catch-all/no-catch-all -- best-effort select inspection falls back to normal click */
    try {
      const selectId = `sel-${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
      const result = await cockpit.page.evaluate<SelectOverlaySnapshot | null>(
        `(() => {
          const hit = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
          const select = hit && hit.closest ? hit.closest('select') : null;
          if (!select || select.tagName !== 'SELECT' || select.disabled) return null;
          select.dataset.gwsSelectOverlayId = ${JSON.stringify(selectId)};
          const options = [];
          for (let i = 0; i < select.options.length; i += 1) {
            const opt = select.options[i];
            const group = opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' ? opt.parentElement.label : undefined;
            options.push({
              index: i,
              label: opt.text || opt.label || '',
              value: opt.value || '',
              disabled: Boolean(opt.disabled || (opt.parentElement && opt.parentElement.disabled)),
              selected: Boolean(opt.selected),
              ...(group ? { group } : {}),
            });
          }
          return { selectId: ${JSON.stringify(selectId)}, multiple: Boolean(select.multiple), options };
        })()`,
      );
      return result ?? undefined;
    } catch {
      return undefined;
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private async applyNativeSelectChoice(
    cockpit: LiveErrandCockpit,
    selectId: string,
    indices: readonly number[],
  ): Promise<void> {
    /* eslint-disable no-catch-all/no-catch-all -- detached select during navigation is ignored safely */
    try {
      await cockpit.page.evaluate(
        `(() => {
          const select = document.querySelector('select[data-gws-select-overlay-id=' + ${JSON.stringify(selectId)} + ']');
          if (!select) return;
          delete select.dataset.gwsSelectOverlayId;
          const chosen = new Set(${JSON.stringify(indices)});
          if (select.multiple) {
            for (let i = 0; i < select.options.length; i += 1) {
              select.options[i].selected = chosen.has(i) && !select.options[i].disabled;
            }
          } else {
            const first = ${JSON.stringify(indices)}[0];
            if (typeof first === 'number' && select.options[first] && !select.options[first].disabled) {
              select.selectedIndex = first;
            }
          }
          select.dispatchEvent(new Event('input', { bubbles: true }));
          select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`,
      );
    } catch {
      // ignore
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  private isActiveController(cockpit: LiveErrandCockpit, client: CockpitClient): boolean {
    return cockpit.activeControlClientId === client.clientId && client.controlEpoch >= cockpit.minControlEpoch;
  }

  private captureInputFence(cockpit: LiveErrandCockpit, client: CockpitClient): InputFence {
    return {
      clientId: client.clientId,
      controlEpoch: client.controlEpoch,
      page: cockpit.page,
      pageGeneration: cockpit.pageGeneration,
      targetGeneration: cockpit.targetGeneration,
    };
  }

  private fencesEqual(a: InputFence, b: InputFence): boolean {
    return (
      a.clientId === b.clientId &&
      a.controlEpoch === b.controlEpoch &&
      a.page === b.page &&
      a.pageGeneration === b.pageGeneration &&
      a.targetGeneration === b.targetGeneration
    );
  }

  private isDispatchedTargetActive(
    cockpit: LiveErrandCockpit,
    target: DispatchedInputTarget,
    cdp: CDPSession,
  ): boolean {
    return (
      this.cockpits.get(cockpit.errandId) === cockpit &&
      cockpit.switchState.status === 'idle' &&
      cockpit.cdp === cdp &&
      cockpit.cdpPage === target.page &&
      cockpit.page === target.page &&
      cockpit.pageGeneration === target.pageGeneration &&
      target.cdp === cdp &&
      !target.page.isClosed()
    );
  }

  private isReleaseAllowed(
    cockpit: LiveErrandCockpit,
    client: CockpitClient,
    fence: InputFence,
    cdp: CDPSession,
  ): boolean {
    return (
      this.cockpits.get(cockpit.errandId) === cockpit &&
      cockpit.switchState.status === 'idle' &&
      cockpit.activeControlClientId === fence.clientId &&
      client.clientId === fence.clientId &&
      client.controlEpoch === fence.controlEpoch &&
      client.controlEpoch >= cockpit.minControlEpoch &&
      cockpit.page === fence.page &&
      cockpit.pageGeneration === fence.pageGeneration &&
      cockpit.cdp === cdp &&
      cockpit.cdpPage === fence.page &&
      !cockpit.page.isClosed()
    );
  }

  private isInputFenceValid(
    cockpit: LiveErrandCockpit,
    client: CockpitClient,
    fence: InputFence,
    cdp: CDPSession,
  ): boolean {
    return this.isReleaseAllowed(cockpit, client, fence, cdp) && cockpit.targetGeneration === fence.targetGeneration;
  }

  private enqueueInput(
    cockpit: LiveErrandCockpit,
    client: CockpitClient,
    task: (cdp: CDPSession) => Promise<void>,
    options?: {
      readonly mode?: 'strict' | 'release' | 'click';
      readonly fence?: InputFence;
      readonly onDrop?: () => void;
    },
  ): void {
    if (cockpit.inputQueue.length >= MAX_QUEUED_INPUT_EVENTS) {
      closeSocketBounded(client.ws, 1008, 'Input backlog exceeded');
      return;
    }
    if (cockpit.pendingMove) {
      const move = cockpit.pendingMove;
      cockpit.pendingMove = undefined;
      cockpit.inputQueue.push({
        fence: move.fence,
        mode: 'strict',
        run: async (cdp) => {
          for (const record of client.dispatchedButtons.values()) {
            if (record.target.cdp === cdp && record.target.page === cockpit.page) {
              record.x = move.x;
              record.y = move.y;
            }
          }
          await cdp.send(
            'Input.dispatchMouseEvent',
            buildMouseMoveParams({ x: move.x, y: move.y, button: move.button, buttons: move.mask }),
          );
        },
      });
    }
    if (cockpit.pendingWheel) {
      const wheel = cockpit.pendingWheel;
      cockpit.pendingWheel = undefined;
      cockpit.inputQueue.push({
        fence: wheel.fence,
        mode: 'strict',
        run: async (cdp) => {
          await cdp.send('Input.dispatchMouseEvent', buildWheelParams(wheel));
        },
      });
    }
    cockpit.inputQueue.push({
      fence: options?.fence ?? this.captureInputFence(cockpit, client),
      mode: options?.mode ?? 'strict',
      run: task,
      ...(options?.onDrop ? { onDrop: options.onDrop } : {}),
    });
    this.pumpInput(cockpit, client);
  }

  private pumpInput(cockpit: LiveErrandCockpit, client: CockpitClient): void {
    if (cockpit.inputDraining) return;
    cockpit.inputDraining = true;
    const run = async (): Promise<void> => {
      try {
        await cockpit.cleanupQueue;
        while (this.isActiveController(cockpit, client) && !cockpit.page.isClosed()) {
          const cdp = cockpit.cdp;
          if (!cdp) break;
          let nextTask = cockpit.inputQueue.shift();
          if (!nextTask && cockpit.pendingMove) {
            const move = cockpit.pendingMove;
            cockpit.pendingMove = undefined;
            nextTask = {
              fence: move.fence,
              mode: 'strict',
              run: async (session) => {
                for (const record of client.dispatchedButtons.values()) {
                  if (record.target.cdp === session && record.target.page === cockpit.page) {
                    record.x = move.x;
                    record.y = move.y;
                  }
                }
                await session.send(
                  'Input.dispatchMouseEvent',
                  buildMouseMoveParams({ x: move.x, y: move.y, button: move.button, buttons: move.mask }),
                );
              },
            };
          } else if (!nextTask && cockpit.pendingWheel) {
            const wheel = cockpit.pendingWheel;
            cockpit.pendingWheel = undefined;
            nextTask = {
              fence: wheel.fence,
              mode: 'strict',
              run: async (session) => {
                await session.send('Input.dispatchMouseEvent', buildWheelParams(wheel));
              },
            };
          }
          if (!nextTask) break;
          if (nextTask.mode === 'strict' && !this.isInputFenceValid(cockpit, client, nextTask.fence, cdp)) {
            nextTask.onDrop?.();
            continue;
          }
          if (nextTask.mode === 'release' && !this.isReleaseAllowed(cockpit, client, nextTask.fence, cdp)) {
            nextTask.onDrop?.();
            continue;
          }
          await nextTask.run(cdp).catch(() => undefined);
        }
      } finally {
        cockpit.inputDraining = false;
        if (
          this.isActiveController(cockpit, client) &&
          !cockpit.page.isClosed() &&
          cockpit.cdp &&
          (cockpit.inputQueue.length > 0 || cockpit.pendingMove !== undefined || cockpit.pendingWheel !== undefined)
        ) {
          this.pumpInput(cockpit, client);
        }
      }
    };
    cockpit.inputDrainPromise = run();
  }

  private enqueueToolbar(
    cockpit: LiveErrandCockpit,
    client: CockpitClient,
    task: (isStillOwner: () => boolean) => Promise<void>,
  ): void {
    const expectedClientId = client.clientId;
    const expectedEpoch = client.controlEpoch;
    const expectedPage = cockpit.page;
    const expectedTabId = cockpit.activeTabId;
    const expectedPageGen = cockpit.pageGeneration;
    const expectedGen = cockpit.targetGeneration;
    const expectedCdp = cockpit.cdp;
    const isStillOwner = (): boolean =>
      this.cockpits.get(cockpit.errandId) === cockpit &&
      cockpit.switchState.status === 'idle' &&
      cockpit.activeControlClientId === expectedClientId &&
      client.controlEpoch === expectedEpoch &&
      client.controlEpoch >= cockpit.minControlEpoch &&
      cockpit.page === expectedPage &&
      cockpit.activeTabId === expectedTabId &&
      cockpit.pageGeneration === expectedPageGen &&
      cockpit.targetGeneration === expectedGen &&
      (expectedCdp === undefined || cockpit.cdp === expectedCdp) &&
      !cockpit.page.isClosed();

    cockpit.toolbarQueue = cockpit.toolbarQueue
      .then(async () => {
        if (!isStillOwner()) return;
        await task(isStillOwner);
      })
      .catch(() => undefined);
  }

  private async releaseDispatchedInputs(client: CockpitClient, onlyCdp?: CDPSession): Promise<void> {
    const buttonEntries: Array<readonly [MouseButtonName, DispatchedButtonRecord]> = [];
    for (const [button, record] of client.dispatchedButtons.entries()) {
      if (onlyCdp === undefined || record.target.cdp === onlyCdp) {
        buttonEntries.push([button, record]);
        client.dispatchedButtons.delete(button);
      }
    }
    const keyEntries: DispatchedKeyRecord[] = [];
    for (const [code, record] of client.dispatchedKeys.entries()) {
      if (onlyCdp === undefined || record.target.cdp === onlyCdp) {
        keyEntries.push(record);
        client.dispatchedKeys.delete(code);
      }
    }

    const buttonsByCdp = new Map<CDPSession, Array<readonly [MouseButtonName, DispatchedButtonRecord]>>();
    for (const entry of buttonEntries) {
      const list = buttonsByCdp.get(entry[1].target.cdp) ?? [];
      list.push(entry);
      buttonsByCdp.set(entry[1].target.cdp, list);
    }
    for (const [targetCdp, entries] of buttonsByCdp.entries()) {
      const remaining = new Set(entries.map(([button]) => button));
      for (const [button, record] of entries) {
        remaining.delete(button);
        if (record.target.page.isClosed()) continue;
        await targetCdp
          .send(
            'Input.dispatchMouseEvent',
            buildMouseButtonParams({
              type: 'mouseReleased',
              x: record.x,
              y: record.y,
              button,
              buttons: computeButtonMask(remaining),
              clickCount: 1,
            }),
          )
          .catch(() => undefined);
      }
    }
    for (const held of keyEntries) {
      if (held.target.page.isClosed()) continue;
      await held.target.cdp
        .send('Input.dispatchKeyEvent', buildKeyEventParams('keyUp', held.descriptor, held.modifiers))
        .catch(() => undefined);
    }
  }

  private enqueueSyntheticReleases(cockpit: LiveErrandCockpit, client: CockpitClient): void {
    const previousDrain = cockpit.inputDrainPromise;
    client.heldButtons.clear();
    client.heldKeys.clear();
    if (!client.dispatchedButtons.size && !client.dispatchedKeys.size && !cockpit.inputDraining) return;

    cockpit.cleanupQueue = cockpit.cleanupQueue
      .then(async () => {
        await Promise.race([
          previousDrain.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, INPUT_DRAIN_MS).unref()),
        ]);
        await this.releaseDispatchedInputs(client);
      })
      .catch(() => undefined);
  }

  private async cancelPendingFileChoosers(cockpit: LiveErrandCockpit): Promise<void> {
    if (cockpit.page.isClosed()) return;
    const controller = getModalController(cockpit.page);
    const modal = controller?.publicStates().find((entry) => entry.kind === 'filechooser');
    if (modal && controller) {
      await controller.resolveFileChooser(modal.id, []).catch(() => undefined);
      this.broadcastModalState(cockpit, controller.publicStates()[0] ?? null);
    }
  }

  private async teardownCockpit(cockpit: LiveErrandCockpit, closeReason: string): Promise<void> {
    cockpit.switchGeneration += 1;
    cockpit.pageGeneration += 1;
    cockpit.frameFenceGeneration += 1;
    cockpit.detachPageListeners();
    cockpit.detachTabListeners();
    cockpit.activeControlClientId = undefined;
    cockpit.inputQueue.length = 0;
    cockpit.pendingMove = undefined;
    cockpit.pendingWheel = undefined;
    const existingClients = [...cockpit.clients.values()];
    for (const client of existingClients) {
      clearInterval(client.heartbeatTimer);
      if (client.pushTimer) clearTimeout(client.pushTimer);
      client.heldButtons.clear();
      client.heldKeys.clear();
      closeSocketBounded(client.ws, 4410, closeReason);
    }
    cockpit.clients.clear();
    await this.cancelPendingFileChoosers(cockpit);
    if (cockpit.cdpPromise) await cockpit.cdpPromise.catch(() => undefined);
    const cdp = cockpit.cdp;
    cockpit.cdp = undefined;
    cockpit.cdpPage = undefined;
    if (cdp) {
      for (const client of existingClients) {
        await this.releaseDispatchedInputs(client, cdp);
      }
      if (!cockpit.page.isClosed()) {
        if (cockpit.screencastActive) {
          cockpit.screencastActive = false;
          await cdp.send('Page.stopScreencast').catch(() => undefined);
        }
        await cdp.send('Overlay.hideHighlight').catch(() => undefined);
      }
      await cdp.detach().catch(() => undefined);
    }
  }
}

export const errandCockpit = new ErrandCockpitManager();
