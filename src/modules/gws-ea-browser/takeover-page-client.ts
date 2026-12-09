/**
 * Client-side script for the live principal browser takeover view (`/browser/<id>`).
 * Runs inside the page kit's nonced script scope (`pageScript`) with zero runtime string interpolation:
 * configuration enters via escaped `data-*` attributes and dynamic updates write strictly via `.textContent`.
 */
export const TAKEOVER_PAGE_SCRIPT = String.raw`
  const root = document.getElementById('takeover-root');
  if (!root) return;

  const stage = document.getElementById('takeover-stage');
  const canvas = document.getElementById('takeover-canvas');
  const hostEl = document.getElementById('takeover-host');
  const pathEl = document.getElementById('takeover-path');
  const siteBanner = document.getElementById('takeover-site-banner');
  const siteBannerHost = document.getElementById('takeover-site-banner-host');
  const statusBanner = document.getElementById('takeover-status-banner');
  const statusBannerText = document.getElementById('takeover-status-banner-text');
  const connectingLabel = document.getElementById('takeover-connecting-label');
  const toastEl = document.getElementById('takeover-toast');
  const overlay = document.getElementById('takeover-overlay');
  const overlayTitle = document.getElementById('takeover-overlay-title');
  const overlayMessage = document.getElementById('takeover-overlay-message');
  const overlayAction = document.getElementById('takeover-overlay-action');
  const backBtn = document.getElementById('takeover-back');
  const reloadBtn = document.getElementById('takeover-reload');
  const panToggle = document.getElementById('takeover-pan-toggle');
  const handBackBtn = document.getElementById('takeover-hand-back');
  const cancelBtn = document.getElementById('takeover-cancel');
  const textForm = document.getElementById('takeover-text-form');
  const textInput = document.getElementById('takeover-text-input');
  const textSend = document.getElementById('takeover-text-send');
  const countdownEl = document.getElementById('takeover-countdown');
  const specialButtons = [...document.querySelectorAll('[data-special-key]')];
  const zoomButtons = [...document.querySelectorAll('[data-zoom]')];

  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  const wsPath = root.dataset.wsPath || '';
  const statusPath = root.dataset.statusPath || '';
  if (!wsPath || !statusPath) return;

  const MIN_CONTINUOUS_INTERVAL_MS = 16;
  const expiresLabel = root.dataset.expiresLabel || '';
  let expiresAtMs = Date.parse(root.dataset.expiresAt || '');
  let countdownTimer;

  const frameBuffer = document.createElement('canvas');
  frameBuffer.width = 1280;
  frameBuffer.height = 720;
  const frameBufferCtx = frameBuffer.getContext('2d', { alpha: false });

  let disposed = false;
  let currentWs;
  let connectionGeneration = 0;
  let wsConnected = false;
  let controlsLocked = false;
  let terminalReason = 'none';
  let hasFrame = false;
  let frameW = 1280;
  let frameH = 720;
  let zoomMode = 'fit';
  let panMode = false;
  let panX = 0;
  let panY = 0;
  let canGoBack = false;
  let lastSiteChanged = false;
  let decodeGeneration = 0;
  let decoding = false;
  let pendingBlob;
  let reconnectTimer;
  let reconnectAttempt = 0;
  let toastTimer;
  let connectionState = 'connecting';
  let overlayActionKind = 'none';

  const activePointers = new Map();
  let primaryPointerId;
  let primaryButton = 'left';
  let panningPointerId;
  let lastPanClientX = 0;
  let lastPanClientY = 0;
  let pinchMidX = 0;
  let pinchMidY = 0;
  let twoFingerActive = false;
  let pendingMove;
  let moveRafId;
  let moveTimer;
  let lastMoveSentAt = 0;
  let pendingWheel;
  let wheelRafId;
  let wheelTimer;
  let lastWheelSentAt = 0;
  let renderRafId;

  function updateCountdown() {
    if (!countdownEl || !Number.isFinite(expiresAtMs)) return;
    const remainingSec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
    if (remainingSec <= 0) {
      countdownEl.textContent = 'Expired';
      if (countdownTimer !== undefined) {
        clearInterval(countdownTimer);
        countdownTimer = undefined;
      }
      return;
    }
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    const left = mins > 0 ? mins + 'm ' + String(secs).padStart(2, '0') + 's left' : secs + 's left';
    countdownEl.textContent = expiresLabel ? left + ' · until ' + expiresLabel : left;
  }

  function startCountdown() {
    if (!countdownEl || !Number.isFinite(expiresAtMs)) return;
    updateCountdown();
    if (countdownTimer === undefined && Date.now() < expiresAtMs) {
      countdownTimer = setInterval(updateCountdown, 1000);
    }
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function viewMetrics() {
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 0 ? rect.width : frameW;
    let viewW = frameW;
    if (zoomMode === '1') {
      viewW = Math.min(frameW, Math.max(120, cssW));
    } else if (zoomMode === '2') {
      viewW = Math.min(frameW, Math.max(120, cssW / 2));
    }
    const viewH = Math.min(frameH, viewW * (frameH / frameW));
    const maxPanX = Math.max(0, frameW - viewW);
    const maxPanY = Math.max(0, frameH - viewH);
    panX = clamp(panX, 0, maxPanX);
    panY = clamp(panY, 0, maxPanY);
    canvas.dataset.panX = String(Math.round(panX));
    canvas.dataset.panY = String(Math.round(panY));
    canvas.dataset.viewW = String(Math.round(viewW));
    canvas.dataset.viewH = String(Math.round(viewH));
    return { rect, viewW, viewH, maxPanX, maxPanY };
  }

  function renderFrame() {
    if (!hasFrame || !frameBufferCtx) return;
    const { viewW, viewH } = viewMetrics();
    const sx = (panX / frameW) * frameBuffer.width;
    const sy = (panY / frameH) * frameBuffer.height;
    const sw = (viewW / frameW) * frameBuffer.width;
    const sh = (viewH / frameH) * frameBuffer.height;
    ctx.drawImage(frameBuffer, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  }

  function scheduleRenderFrame() {
    if (renderRafId !== undefined || disposed) return;
    renderRafId = requestAnimationFrame(() => {
      renderRafId = undefined;
      if (!disposed) renderFrame();
    });
  }

  function panByCssDelta(dxCss, dyCss) {
    const { rect, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
    if (rect.width <= 0 || rect.height <= 0) return;
    panX = clamp(panX - (dxCss / rect.width) * viewW, 0, maxPanX);
    panY = clamp(panY - (dyCss / rect.height) * viewH, 0, maxPanY);
    canvas.dataset.panX = String(Math.round(panX));
    canvas.dataset.panY = String(Math.round(panY));
    scheduleRenderFrame();
  }

  function mapClientToChrome(clientX, clientY) {
    const { rect, viewW, viewH } = viewMetrics();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    const normX = clamp((clientX - rect.left) / rect.width, 0, 1);
    const normY = clamp((clientY - rect.top) / rect.height, 0, 1);
    return {
      x: clamp(Math.round(panX + normX * viewW), 0, frameW),
      y: clamp(Math.round(panY + normY * viewH), 0, frameH),
    };
  }

  function sendWs(payload) {
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return false;
    try {
      currentWs.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function flushPendingMove() {
    if (moveRafId !== undefined) {
      cancelAnimationFrame(moveRafId);
      moveRafId = undefined;
    }
    if (moveTimer !== undefined) {
      clearTimeout(moveTimer);
      moveTimer = undefined;
    }
    if (pendingMove) {
      const coords = pendingMove;
      pendingMove = undefined;
      lastMoveSentAt = performance.now();
      sendWs({ type: 'pointermove', x: coords.x, y: coords.y });
    }
  }

  function scheduleMoveFlush() {
    if (moveRafId !== undefined || moveTimer !== undefined || disposed) return;
    const elapsed = performance.now() - lastMoveSentAt;
    if (elapsed < MIN_CONTINUOUS_INTERVAL_MS) {
      moveTimer = setTimeout(() => {
        moveTimer = undefined;
        scheduleMoveFlush();
      }, Math.ceil(MIN_CONTINUOUS_INTERVAL_MS - elapsed));
      return;
    }
    moveRafId = requestAnimationFrame(() => {
      moveRafId = undefined;
      if (disposed || !pendingMove) return;
      if (performance.now() - lastMoveSentAt < MIN_CONTINUOUS_INTERVAL_MS) {
        scheduleMoveFlush();
        return;
      }
      flushPendingMove();
    });
  }

  function flushPendingWheel() {
    if (wheelRafId !== undefined) {
      cancelAnimationFrame(wheelRafId);
      wheelRafId = undefined;
    }
    if (wheelTimer !== undefined) {
      clearTimeout(wheelTimer);
      wheelTimer = undefined;
    }
    if (pendingWheel) {
      const wheel = pendingWheel;
      pendingWheel = undefined;
      lastWheelSentAt = performance.now();
      const pt = mapClientToChrome(wheel.clientX, wheel.clientY);
      sendWs({ type: 'wheel', x: pt.x, y: pt.y, deltaX: wheel.deltaX, deltaY: wheel.deltaY });
    }
  }

  function scheduleWheelFlush() {
    if (wheelRafId !== undefined || wheelTimer !== undefined || disposed) return;
    const elapsed = performance.now() - lastWheelSentAt;
    if (elapsed < MIN_CONTINUOUS_INTERVAL_MS) {
      wheelTimer = setTimeout(() => {
        wheelTimer = undefined;
        scheduleWheelFlush();
      }, Math.ceil(MIN_CONTINUOUS_INTERVAL_MS - elapsed));
      return;
    }
    wheelRafId = requestAnimationFrame(() => {
      wheelRafId = undefined;
      if (disposed || !pendingWheel) return;
      if (performance.now() - lastWheelSentAt < MIN_CONTINUOUS_INTERVAL_MS) {
        scheduleWheelFlush();
        return;
      }
      flushPendingWheel();
    });
  }

  function queueWheel(clientX, clientY, deltaX, deltaY) {
    if (pendingWheel) {
      pendingWheel.clientX = clientX;
      pendingWheel.clientY = clientY;
      pendingWheel.deltaX += deltaX;
      pendingWheel.deltaY += deltaY;
    } else {
      pendingWheel = { clientX, clientY, deltaX, deltaY };
    }
    scheduleWheelFlush();
  }

  function isHttpSubmissionLocked() {
    if (typeof kit !== 'undefined' && typeof kit.busy === 'function' && kit.busy()) return true;
    const outcome = document.getElementById('outcome');
    return Boolean(outcome && outcome.dataset.error === 'true' && outcome.querySelector('a'));
  }

  function setInteractiveDisabled(disabled, lockHttpActions = false) {
    const httpLocked = isHttpSubmissionLocked();
    const uiDisabled = disabled || httpLocked;
    controlsLocked = uiDisabled;
    if (backBtn) backBtn.disabled = uiDisabled || !canGoBack;
    if (reloadBtn) reloadBtn.disabled = uiDisabled;
    if (textInput) textInput.disabled = uiDisabled;
    if (textSend) textSend.disabled = uiDisabled;
    for (const btn of specialButtons) btn.disabled = uiDisabled;
    if (handBackBtn) handBackBtn.disabled = lockHttpActions || httpLocked;
    if (cancelBtn) cancelBtn.disabled = httpLocked || (lockHttpActions && connectionState === 'ended');
  }

  function setConnectionState(mode, bannerText = '') {
    connectionState = mode;
    if (stage) stage.dataset.connection = mode;
    if (connectingLabel) connectingLabel.hidden = mode !== 'connecting';
    if (statusBanner && statusBannerText) {
      statusBannerText.textContent = bannerText;
      statusBanner.hidden = !bannerText;
    }
  }

  function hideOverlay() {
    overlayActionKind = 'none';
    if (overlay) overlay.hidden = true;
  }

  function showOverlay(title, body, actionLabel, kind, lockHttpActions) {
    overlayActionKind = kind;
    if (overlayTitle) overlayTitle.textContent = title;
    if (overlayMessage) overlayMessage.textContent = body;
    if (overlayAction) {
      overlayAction.textContent = actionLabel;
      overlayAction.hidden = !actionLabel;
    }
    if (overlay) overlay.hidden = false;
    setInteractiveDisabled(true, lockHttpActions);
    kit.announce(title + ' ' + body);
  }

  function showToast(text) {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.hidden = false;
    kit.announce(text);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastEl.textContent = '';
    }, 5000);
  }

  function setZoom(nextMode) {
    zoomMode = nextMode;
    if (stage) stage.dataset.zoom = nextMode;
    for (const btn of zoomButtons) {
      btn.setAttribute('aria-pressed', btn.dataset.zoom === nextMode ? 'true' : 'false');
    }
    if (nextMode === 'fit') {
      panMode = false;
      panX = 0;
      panY = 0;
      if (panToggle) {
        panToggle.hidden = true;
        panToggle.setAttribute('aria-pressed', 'false');
      }
      canvas.dataset.panMode = 'false';
    } else if (panToggle) {
      panToggle.hidden = false;
      panToggle.setAttribute('aria-pressed', panMode ? 'true' : 'false');
    }
    viewMetrics();
    renderFrame();
  }

  async function drainDecodeQueue() {
    if (decoding || disposed) return;
    decoding = true;
    try {
      while (pendingBlob && !disposed) {
        const blob = pendingBlob;
        pendingBlob = undefined;
        const generation = decodeGeneration;
        let bitmap;
        try {
          bitmap = await createImageBitmap(blob);
          if (disposed || generation !== decodeGeneration) continue;
          if (frameBuffer.width !== bitmap.width || frameBuffer.height !== bitmap.height) {
            frameBuffer.width = bitmap.width;
            frameBuffer.height = bitmap.height;
          }
          frameBufferCtx?.drawImage(bitmap, 0, 0);
          hasFrame = true;
          renderFrame();
        } catch {
          // Drop corrupt or aborted frames without stalling the live stream.
        } finally {
          bitmap?.close();
        }
      }
    } finally {
      decoding = false;
    }
  }

  function applyStateMessage(msg) {
    const nextW = typeof msg.viewportWidth === 'number' && msg.viewportWidth > 0 ? Math.round(msg.viewportWidth) : frameW;
    const nextH = typeof msg.viewportHeight === 'number' && msg.viewportHeight > 0 ? Math.round(msg.viewportHeight) : frameH;
    if (nextW !== frameW || nextH !== frameH || canvas.width !== nextW || canvas.height !== nextH) {
      frameW = nextW;
      frameH = nextH;
      canvas.width = nextW;
      canvas.height = nextH;
    }
    if (hostEl) hostEl.textContent = msg.isErrorPage ? 'Page failed to load' : (msg.host || root.dataset.initialHost || '');
    if (pathEl) pathEl.textContent = msg.isErrorPage ? '' : (msg.path || '');
    const siteChanged = msg.siteChanged === true;
    if (siteBanner) siteBanner.hidden = !siteChanged;
    if (siteBannerHost) siteBannerHost.textContent = msg.host || '';
    if (siteChanged && !lastSiteChanged) {
      kit.announce('This tab moved to ' + (msg.host || 'another site') + '.');
    }
    if (typeof msg.expiresAt === 'string') {
      const parsedExpiry = Date.parse(msg.expiresAt);
      if (Number.isFinite(parsedExpiry)) {
        expiresAtMs = parsedExpiry;
        updateCountdown();
      }
    }
    lastSiteChanged = siteChanged;
    canGoBack = msg.canGoBack === true;
    setConnectionState('live', '');
    hideOverlay();
    setInteractiveDisabled(false, false);
    viewMetrics();
    renderFrame();
  }

  function scheduleReconnect() {
    if (disposed || terminalReason !== 'none') return;
    clearTimeout(reconnectTimer);
    const base = Math.min(10000, 500 * Math.pow(2, Math.min(reconnectAttempt, 5)));
    const jitter = Math.floor(Math.random() * 250);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      if (!disposed && terminalReason === 'none') connectWs();
    }, base + jitter);
  }

  function showReplacedOverlay() {
    terminalReason = 'replaced';
    clearTimeout(reconnectTimer);
    setConnectionState('replaced', '');
    showOverlay(
      'Opened in another window',
      'Another window or device took over this browser view.',
      'Take over here',
      'takeover',
      true,
    );
  }

  function showEndedOverlay(body) {
    terminalReason = 'ended';
    clearTimeout(reconnectTimer);
    setConnectionState('ended', '');
    showOverlay('Handoff ended', body, 'Refresh view', 'reload', true);
  }

  function showSessionExpiredOverlay() {
    setConnectionState('paused', '');
    showOverlay(
      'Sign in again to continue',
      'Your web session expired. The handoff is still waiting — reload to sign back in.',
      'Reload to sign in',
      'reload',
      false,
    );
  }

  async function probeStatusAfterDrop(gen) {
    if (disposed || gen !== connectionGeneration || wsConnected || overlayActionKind !== 'none' || terminalReason !== 'none') return;
    try {
      const response = await fetch(statusPath, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'manual',
      });
      if (disposed || gen !== connectionGeneration || wsConnected || overlayActionKind !== 'none' || terminalReason !== 'none') return;
      if (response.type === 'opaqueredirect' || response.status === 0 || response.status === 401 || response.status === 403) {
        showSessionExpiredOverlay();
        return;
      }
      if (response.ok) {
        const data = await response.json();
        if (disposed || gen !== connectionGeneration || wsConnected || overlayActionKind !== 'none' || terminalReason !== 'none') return;
        if (data && data.state === 'ended') {
          showEndedOverlay('This security check handoff is no longer active.');
          return;
        }
        if (data && data.state === 'active') {
          scheduleReconnect();
          return;
        }
      }
      scheduleReconnect();
    } catch {
      if (!disposed && gen === connectionGeneration && !wsConnected && overlayActionKind === 'none' && terminalReason === 'none') {
        scheduleReconnect();
      }
    }
  }

  function connectWs() {
    if (disposed) return;
    clearTimeout(reconnectTimer);
    connectionGeneration += 1;
    const gen = connectionGeneration;
    if (currentWs && (currentWs.readyState === WebSocket.OPEN || currentWs.readyState === WebSocket.CONNECTING)) {
      try { currentWs.close(1000, 'Reconnecting'); } catch { /* ignore */ }
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(protocol + '//' + location.host + wsPath);
    ws.binaryType = 'arraybuffer';
    currentWs = ws;
    wsConnected = false;

    if (!hasFrame) setConnectionState('connecting', '');
    else setConnectionState('reconnecting', 'Reconnecting to browser tab…');

    ws.addEventListener('open', () => {
      if (disposed || currentWs !== ws) return;
      wsConnected = true;
      reconnectAttempt = 0;
    });

    ws.addEventListener('message', (event) => {
      if (disposed || currentWs !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        pendingBlob = new Blob([event.data], { type: 'image/jpeg' });
        void drainDecodeQueue();
        return;
      }
      if (typeof event.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'state') {
        applyStateMessage(msg);
      } else if (msg.type === 'toast' && typeof msg.message === 'string') {
        showToast(msg.message);
      } else if (msg.type === 'replaced') {
        showReplacedOverlay();
      } else if (msg.type === 'ended') {
        showEndedOverlay('This security check handoff has finished.');
      }
    });

    ws.addEventListener('close', (event) => {
      if (disposed || currentWs !== ws) return;
      wsConnected = false;
      flushPendingMove();
      if (wheelRafId !== undefined) {
        cancelAnimationFrame(wheelRafId);
        wheelRafId = undefined;
      }
      if (wheelTimer !== undefined) {
        clearTimeout(wheelTimer);
        wheelTimer = undefined;
      }
      pendingWheel = undefined;
      activePointers.clear();
      primaryPointerId = undefined;
      panningPointerId = undefined;
      twoFingerActive = false;

      if (terminalReason === 'replaced' || event.code === 4009) {
        showReplacedOverlay();
        return;
      }
      if (event.code === 4401) {
        showSessionExpiredOverlay();
        return;
      }
      if (terminalReason === 'ended' || event.code === 4410) {
        showEndedOverlay('This security check handoff has finished.');
        return;
      }
      setConnectionState('reconnecting', 'Connection lost. Reconnecting…');
      setInteractiveDisabled(true, false);
      kit.announce('Connection lost. Reconnecting.');
      void probeStatusAfterDrop(gen);
    });
  }

  // Non-passive touchstart prevents iOS long-press callout and native scroll bounce on the canvas.
  canvas.addEventListener('touchstart', (event) => {
    event.preventDefault();
  }, { passive: false });

  canvas.addEventListener('contextmenu', (event) => {
    event.preventDefault();
  });

  function pointerButtonName(buttonCode) {
    if (buttonCode === 2) return 'right';
    if (buttonCode === 1) return 'middle';
    return 'left';
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (controlsLocked || !wsConnected) return;
    event.preventDefault();
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointers.size === 2) {
      if (primaryPointerId !== undefined) {
        flushPendingMove();
        const primary = activePointers.get(primaryPointerId);
        const pt = mapClientToChrome(primary ? primary.x : event.clientX, primary ? primary.y : event.clientY);
        sendWs({ type: 'pointerup', x: pt.x, y: pt.y, button: primaryButton, clickCount: 1 });
        primaryPointerId = undefined;
      }
      const pts = [...activePointers.values()];
      pinchMidX = (pts[0].x + pts[1].x) / 2;
      pinchMidY = (pts[0].y + pts[1].y) / 2;
      twoFingerActive = true;
      return;
    }
    if (activePointers.size > 2) return;

    if (panMode && zoomMode !== 'fit') {
      panningPointerId = event.pointerId;
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      return;
    }

    primaryPointerId = event.pointerId;
    primaryButton = pointerButtonName(event.button);
    try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    canvas.focus({ preventScroll: true });
    const pt = mapClientToChrome(event.clientX, event.clientY);
    const clickCount = event.detail >= 3 ? 3 : event.detail === 2 ? 2 : 1;
    sendWs({ type: 'pointerdown', x: pt.x, y: pt.y, button: primaryButton, clickCount });
  });

  canvas.addEventListener('pointermove', (event) => {
    if (controlsLocked || !wsConnected) return;
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (twoFingerActive && activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      const nextMidX = (pts[0].x + pts[1].x) / 2;
      const nextMidY = (pts[0].y + pts[1].y) / 2;
      const dx = nextMidX - pinchMidX;
      const dy = nextMidY - pinchMidY;
      pinchMidX = nextMidX;
      pinchMidY = nextMidY;
      if (zoomMode !== 'fit') {
        panByCssDelta(dx, dy);
      } else {
        queueWheel(nextMidX, nextMidY, -dx * 2, -dy * 2);
      }
      return;
    }
    if (panningPointerId === event.pointerId) {
      const dx = event.clientX - lastPanClientX;
      const dy = event.clientY - lastPanClientY;
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      panByCssDelta(dx, dy);
      return;
    }
    if (primaryPointerId !== undefined && event.pointerId !== primaryPointerId) return;
    if (primaryPointerId === undefined && event.pointerType === 'touch') return;
    pendingMove = mapClientToChrome(event.clientX, event.clientY);
    scheduleMoveFlush();
  });

  function finishPointer(event) {
    activePointers.delete(event.pointerId);
    if (twoFingerActive && activePointers.size < 2) {
      twoFingerActive = false;
      if (panningPointerId !== undefined) {
        const remaining = activePointers.get(panningPointerId);
        if (remaining) {
          lastPanClientX = remaining.x;
          lastPanClientY = remaining.y;
        }
      }
    }
    if (panningPointerId === event.pointerId) {
      panningPointerId = undefined;
      return;
    }
    if (primaryPointerId !== event.pointerId) return;
    primaryPointerId = undefined;
    flushPendingMove();
    const pt = mapClientToChrome(event.clientX, event.clientY);
    sendWs({ type: 'pointerup', x: pt.x, y: pt.y, button: primaryButton, clickCount: 1 });
  }

  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);

  canvas.addEventListener('wheel', (event) => {
    if (controlsLocked || !wsConnected) return;
    event.preventDefault();
    queueWheel(event.clientX, event.clientY, event.deltaX, event.deltaY);
  }, { passive: false });

  const FORWARDED_KEYS = new Set([
    'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', ' ',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Home', 'End', 'PageUp', 'PageDown',
  ]);

  canvas.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && event.shiftKey) {
      event.preventDefault();
      handBackBtn?.focus();
      kit.announce('Moved focus to Hand back.');
      return;
    }
    if (controlsLocked || !wsConnected) return;
    const mod = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
    if ((event.metaKey || event.ctrlKey) && !event.altKey) {
      const lower = event.key.toLowerCase();
      if (lower === 'a') { event.preventDefault(); sendWs({ type: 'command', name: 'selectAll' }); return; }
      if (lower === 'z' && !event.shiftKey) { event.preventDefault(); sendWs({ type: 'command', name: 'undo' }); return; }
      if ((lower === 'z' && event.shiftKey) || lower === 'y') { event.preventDefault(); sendWs({ type: 'command', name: 'redo' }); return; }
      return;
    }
    if (FORWARDED_KEYS.has(event.key)) {
      event.preventDefault();
      sendWs({ type: 'key', key: event.key === ' ' ? 'Space' : event.key, modifiers: mod });
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      sendWs({ type: 'text', text: event.key });
    }
  });

  backBtn?.addEventListener('click', () => {
    if (!controlsLocked && wsConnected) sendWs({ type: 'back' });
  });
  reloadBtn?.addEventListener('click', () => {
    if (!controlsLocked && wsConnected) sendWs({ type: 'reload' });
  });

  for (const btn of zoomButtons) {
    btn.addEventListener('click', () => {
      if (btn.dataset.zoom) setZoom(btn.dataset.zoom);
    });
  }

  panToggle?.addEventListener('click', () => {
    panMode = !panMode;
    panToggle.setAttribute('aria-pressed', panMode ? 'true' : 'false');
    canvas.dataset.panMode = panMode ? 'true' : 'false';
    kit.announce(panMode ? 'Pan mode on. Drag to move the zoomed view.' : 'Pan mode off. Drag interacts with the page.');
  });

  textForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (controlsLocked || !wsConnected || !(textInput instanceof HTMLInputElement)) return;
    const value = textInput.value;
    if (!value) return;
    if (sendWs({ type: 'text', text: value })) {
      textInput.value = '';
    }
  });

  for (const btn of specialButtons) {
    btn.addEventListener('click', () => {
      if (controlsLocked || !wsConnected) return;
      const key = btn.dataset.specialKey;
      if (key) sendWs({ type: 'key', key });
    });
  }

  overlayAction?.addEventListener('click', () => {
    if (overlayActionKind === 'takeover') {
      terminalReason = 'none';
      hideOverlay();
      reconnectAttempt = 0;
      connectWs();
    } else if (overlayActionKind === 'reload') {
      location.reload();
    }
  });

  function onActionSubmit(event) {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.hasAttribute('data-send')) {
      setInteractiveDisabled(true, true);
    }
  }

  function reconnectIfIdle() {
    if (
      disposed ||
      wsConnected ||
      currentWs?.readyState === WebSocket.CONNECTING ||
      overlayActionKind !== 'none' ||
      terminalReason !== 'none'
    ) {
      return;
    }
    reconnectAttempt = 0;
    connectWs();
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') reconnectIfIdle();
  }

  function onOnline() {
    reconnectIfIdle();
  }

  function onResize() {
    if (disposed) return;
    viewMetrics();
    renderFrame();
  }

  function teardown() {
    if (disposed) return;
    disposed = true;
    connectionGeneration += 1;
    decodeGeneration += 1;
    pendingBlob = undefined;
    pendingMove = undefined;
    pendingWheel = undefined;
    clearTimeout(reconnectTimer);
    clearTimeout(toastTimer);
    clearTimeout(moveTimer);
    clearTimeout(wheelTimer);
    if (countdownTimer !== undefined) {
      clearInterval(countdownTimer);
      countdownTimer = undefined;
    }
    if (moveRafId !== undefined) cancelAnimationFrame(moveRafId);
    if (wheelRafId !== undefined) cancelAnimationFrame(wheelRafId);
    if (renderRafId !== undefined) cancelAnimationFrame(renderRafId);
    root.removeEventListener('submit', onActionSubmit);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pagehide', teardown);
    document.removeEventListener('kit:swap', teardown);
    if (currentWs) {
      try { currentWs.close(1000, 'Leaving view'); } catch { /* ignore */ }
      currentWs = undefined;
    }
  }

  root.addEventListener('submit', onActionSubmit);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  window.addEventListener('resize', onResize);
  window.addEventListener('pagehide', teardown);
  document.addEventListener('kit:swap', teardown);

  startCountdown();
  setZoom('fit');
  setInteractiveDisabled(true, false);
  connectWs();
`;
