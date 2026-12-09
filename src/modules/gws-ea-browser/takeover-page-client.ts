/**
 * Client-side script for the live principal browser takeover view (`/browser/<id>`).
 * Runs inside the page kit's nonced script scope (`pageScript`) with zero runtime string interpolation:
 * configuration enters via escaped `data-*` attributes and dynamic updates write strictly via `.textContent`.
 */
export const TAKEOVER_PAGE_SCRIPT = String.raw`
  const root = document.getElementById('takeover-root');
  if (!root) return;

  const frame = document.getElementById('takeover-frame');
  const stage = document.getElementById('takeover-stage');
  const canvas = document.getElementById('takeover-canvas');
  const omnibox = document.getElementById('takeover-omnibox');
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
  const guardToggleBtn = document.getElementById('takeover-guard-toggle');
  const guardLabelEl = document.getElementById('takeover-guard-label');
  const guardBanner = document.getElementById('takeover-guard-banner');
  const lockGuardBtn = document.getElementById('takeover-lock-guard');
  const blockedBanner = document.getElementById('takeover-blocked-banner');
  const blockedMessageEl = document.getElementById('takeover-blocked-message');
  const blockedTargetEl = document.getElementById('takeover-blocked-target');
  const allowBlockedBtn = document.getElementById('takeover-allow-blocked');
  const unlockFromBlockedBtn = document.getElementById('takeover-unlock-from-blocked');
  const dismissBlockedBtn = document.getElementById('takeover-dismiss-blocked');
  const guardConfirm = document.getElementById('takeover-guard-confirm');
  const guardConfirmCancel = document.getElementById('takeover-guard-confirm-cancel');
  const guardConfirmAccept = document.getElementById('takeover-guard-confirm-accept');
  const mobileBackBtn = document.querySelector('[data-mobile-back]');
  const mobileReloadBtn = document.querySelector('[data-mobile-reload]');
  const mobileGuardBtn = document.querySelector('[data-mobile-guard]');
  const mobileFullscreenBtn = document.querySelector('[data-mobile-fullscreen]');
  const panToggle = document.getElementById('takeover-pan-toggle');
  const zoomPill = document.getElementById('takeover-zoom-pill');
  const handBackBtn = document.getElementById('takeover-hand-back');
  const cancelButtons = [...document.querySelectorAll('[data-takeover-cancel]')];
  const keysToggles = [...document.querySelectorAll('[data-keys-toggle]')];
  const fullscreenToggles = [...document.querySelectorAll('[data-fullscreen-toggle]')];
  const inputDock = document.getElementById('takeover-input-dock');
  const keysCloseBtn = document.getElementById('takeover-keys-close');
  const textForm = document.getElementById('takeover-text-form');
  const textInput = document.getElementById('takeover-text-input');
  const textSend = document.getElementById('takeover-text-send');
  const countdownEls = [...document.querySelectorAll('[data-countdown]')];
  const specialButtons = [...document.querySelectorAll('[data-special-key]')];
  const zoomButtons = [...document.querySelectorAll('[data-zoom]')];

  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  const wsPath = root.dataset.wsPath || '';
  const statusPath = root.dataset.statusPath || '';
  if (!wsPath || !statusPath) return;

  const displaySiteName = root.dataset.initialDisplaySite || root.dataset.initialSite || 'this site';
  const expiresLabel = root.dataset.expiresLabel || '';
  const MIN_CONTINUOUS_INTERVAL_MS = 16;
  const TAP_RING_MS = 220;
  const phoneMedia = matchMedia('(max-width: 719px)');
  const calmMedia = matchMedia('(prefers-reduced-motion: reduce)');
  let expiresAtMs = Date.parse(root.dataset.expiresAt || '');
  let countdownTimer;

  const frameBuffer = document.createElement('canvas');
  frameBuffer.width = 1280;
  frameBuffer.height = 800;
  const frameBufferCtx = frameBuffer.getContext('2d', { alpha: false });

  let disposed = false;
  let currentWs;
  let connectionGeneration = 0;
  let wsConnected = false;
  let controlsLocked = false;
  let terminalReason = 'none';
  let hasFrame = false;
  let frameW = 1280;
  let frameH = 800;
  let zoomMode = 'fit';
  let customScale = 1;
  let panMode = false;
  let panX = 0;
  let panY = 0;
  let canGoBack = false;
  let guardMode = 'guarded';
  let activeBlockedId = '';
  let pressedAllowBlockedId = '';
  const blockedQueue = [];
  let guardConfirmOpenedFromBanner = false;
  let pendingFullControlFocus = false;
  let lastSiteChanged = false;
  let decodeGeneration = 0;
  let decoding = false;
  let pendingBlob;
  let reconnectTimer;
  let reconnectAttempt = 0;
  let toastTimer;
  let connectionState = 'connecting';
  let overlayActionKind = 'none';
  let viewportFullscreen = false;
  let tapEffect;

  const activePointers = new Map();
  let primaryPointerId;
  let primaryButton = 'left';
  let panningPointerId;
  let lastPanClientX = 0;
  let lastPanClientY = 0;
  let pinchMidX = 0;
  let pinchMidY = 0;
  let pinchStartDist = 0;
  let lastPinchDist = 0;
  let twoFingerActive = false;
  let pinchDidZoom = false;
  let pendingMove;
  let moveRafId;
  let moveTimer;
  let lastMoveSentAt = 0;
  let pendingWheel;
  let wheelRafId;
  let wheelTimer;
  let lastWheelSentAt = 0;
  let renderRafId;

  function isZoomed() {
    return zoomMode === '1' || zoomMode === '2' || (zoomMode === 'custom' && customScale > 1.02);
  }

  function updateCountdown() {
    if (!countdownEls.length || !Number.isFinite(expiresAtMs)) return;
    const remainingSec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
    if (remainingSec <= 0) {
      for (const el of countdownEls) {
        el.textContent = 'Time’s up';
        el.setAttribute('aria-label', 'Time is up');
      }
      if (countdownTimer !== undefined) {
        clearInterval(countdownTimer);
        countdownTimer = undefined;
      }
      return;
    }
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    const shortText = mins > 0 ? mins + ':' + String(secs).padStart(2, '0') + ' left' : secs + 's left';
    const mobileText = mins > 0 ? mins + ':' + String(secs).padStart(2, '0') : secs + 's';
    const spoken =
      (mins > 0 ? mins + 'm ' + secs + 's remaining' : secs + ' seconds remaining') +
      (expiresLabel ? ', until ' + expiresLabel : '');
    for (const el of countdownEls) {
      el.textContent = el.id === 'takeover-countdown-mobile' ? mobileText : shortText;
      el.setAttribute('aria-label', spoken);
    }
  }

  function startCountdown() {
    if (!countdownEls.length || !Number.isFinite(expiresAtMs)) return;
    updateCountdown();
    if (countdownTimer === undefined && Date.now() < expiresAtMs) {
      countdownTimer = setInterval(updateCountdown, 1000);
    }
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function updateZoomPill(viewW) {
    if (!zoomPill) return;
    if (!isZoomed()) {
      zoomPill.hidden = true;
      return;
    }
    const ratio = frameW / Math.max(1, viewW);
    const label =
      zoomMode === '1'
        ? '100% · Reset'
        : zoomMode === '2'
          ? '200% · Reset'
          : (Math.round(ratio * 10) / 10).toFixed(1) + '× · Reset';
    zoomPill.textContent = label;
    zoomPill.hidden = false;
  }

  function viewMetrics() {
    const portraitExpanded = phoneMedia.matches && isZoomed();
    if (stage) stage.dataset.zoomed = portraitExpanded ? 'true' : 'false';
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 0 ? rect.width : frameW;
    const cssH = rect.height > 0 ? rect.height : frameH;

    let viewW = frameW;
    if (zoomMode === '1') {
      viewW = Math.min(frameW, Math.max(120, cssW));
    } else if (zoomMode === '2') {
      viewW = Math.min(frameW, Math.max(120, cssW / 2));
    } else if (zoomMode === 'custom') {
      viewW = Math.min(frameW, Math.max(120, frameW / clamp(customScale, 1, 3.5)));
    }

    let viewH;
    let drawX = 0;
    let drawY = 0;
    let drawW = cssW;
    let drawH = cssH;

    if (portraitExpanded && cssW > 0 && cssH > 0) {
      const idealViewH = viewW * (cssH / cssW);
      if (idealViewH <= frameH) {
        viewH = idealViewH;
      } else {
        viewH = frameH;
        drawH = cssW * (frameH / viewW);
        drawY = (cssH - drawH) / 2;
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetCanvasW = Math.max(1, Math.round(cssW * dpr));
      const targetCanvasH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetCanvasW || canvas.height !== targetCanvasH) {
        canvas.width = targetCanvasW;
        canvas.height = targetCanvasH;
      }
    } else {
      viewH = Math.min(frameH, viewW * (frameH / frameW));
      if (canvas.width !== frameW || canvas.height !== frameH) {
        canvas.width = frameW;
        canvas.height = frameH;
      }
    }

    const maxPanX = Math.max(0, frameW - viewW);
    const maxPanY = Math.max(0, frameH - viewH);
    panX = clamp(panX, 0, maxPanX);
    panY = clamp(panY, 0, maxPanY);
    canvas.dataset.panX = String(Math.round(panX));
    canvas.dataset.panY = String(Math.round(panY));
    canvas.dataset.viewW = String(Math.round(viewW));
    canvas.dataset.viewH = String(Math.round(viewH));
    updateZoomPill(viewW);
    return { rect, cssW, cssH, viewW, viewH, maxPanX, maxPanY, drawX, drawY, drawW, drawH };
  }

  function renderFrame() {
    if (!hasFrame || !frameBufferCtx) return;
    const { cssW, cssH, viewW, viewH, drawX, drawY, drawW, drawH } = viewMetrics();
    const scaleX = cssW > 0 ? canvas.width / cssW : 1;
    const scaleY = cssH > 0 ? canvas.height / cssH : 1;
    const dx = Math.round(drawX * scaleX);
    const dy = Math.round(drawY * scaleY);
    const dw = Math.round(drawW * scaleX);
    const dh = Math.round(drawH * scaleY);

    if (dx > 0 || dy > 0 || dw < canvas.width || dh < canvas.height) {
      ctx.fillStyle = '#0e0e10';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    const sx = (panX / frameW) * frameBuffer.width;
    const sy = (panY / frameH) * frameBuffer.height;
    const sw = (viewW / frameW) * frameBuffer.width;
    const sh = (viewH / frameH) * frameBuffer.height;
    ctx.drawImage(frameBuffer, sx, sy, sw, sh, dx, dy, dw, dh);

    if (tapEffect && !calmMedia.matches) {
      const elapsed = performance.now() - tapEffect.startedAt;
      if (elapsed >= TAP_RING_MS) {
        tapEffect = undefined;
      } else {
        const progress = elapsed / TAP_RING_MS;
        const eased = 1 - Math.pow(1 - progress, 3);
        const rx = dx + ((tapEffect.x - panX) / viewW) * dw;
        const ry = dy + ((tapEffect.y - panY) / viewH) * dh;
        const radius = (8 + 18 * eased) * scaleX;
        ctx.save();
        ctx.beginPath();
        ctx.arc(rx, ry, radius, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(96, 165, 250, ' + (0.85 * (1 - progress)).toFixed(3) + ')';
        ctx.lineWidth = Math.max(2, 2.5 * scaleX);
        ctx.stroke();
        ctx.restore();
        scheduleRenderFrame();
      }
    }
  }

  function scheduleRenderFrame() {
    if (renderRafId !== undefined || disposed) return;
    renderRafId = requestAnimationFrame(() => {
      renderRafId = undefined;
      if (!disposed) renderFrame();
    });
  }

  function panByCssDelta(dxCss, dyCss) {
    const { drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
    if (drawW <= 0 || drawH <= 0) return;
    panX = clamp(panX - (dxCss / drawW) * viewW, 0, maxPanX);
    panY = clamp(panY - (dyCss / drawH) * viewH, 0, maxPanY);
    canvas.dataset.panX = String(Math.round(panX));
    canvas.dataset.panY = String(Math.round(panY));
    scheduleRenderFrame();
  }

  function mapClientToChrome(clientX, clientY) {
    const { rect, drawX, drawY, drawW, drawH, viewW, viewH } = viewMetrics();
    if (drawW <= 0 || drawH <= 0) return { x: 0, y: 0 };
    const normX = clamp((clientX - rect.left - drawX) / drawW, 0, 1);
    const normY = clamp((clientY - rect.top - drawY) / drawH, 0, 1);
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

  function isInputLocked() {
    return controlsLocked || isHttpSubmissionLocked();
  }

  function setInteractiveDisabled(disabled, lockHttpActions = false) {
    const httpLocked = isHttpSubmissionLocked();
    const uiDisabled = disabled || httpLocked;
    controlsLocked = uiDisabled;
    if (backBtn) backBtn.disabled = uiDisabled || !canGoBack;
    if (mobileBackBtn) mobileBackBtn.disabled = uiDisabled || !canGoBack;
    if (reloadBtn) reloadBtn.disabled = uiDisabled;
    if (mobileReloadBtn) mobileReloadBtn.disabled = uiDisabled;
    if (guardToggleBtn) guardToggleBtn.disabled = uiDisabled;
    if (mobileGuardBtn) mobileGuardBtn.disabled = uiDisabled;
    if (lockGuardBtn) lockGuardBtn.disabled = uiDisabled;
    if (allowBlockedBtn) allowBlockedBtn.disabled = uiDisabled;
    if (unlockFromBlockedBtn) unlockFromBlockedBtn.disabled = uiDisabled;
    if (textInput) textInput.disabled = uiDisabled;
    if (textSend) textSend.disabled = uiDisabled;
    for (const btn of specialButtons) btn.disabled = uiDisabled;
    if (handBackBtn) handBackBtn.disabled = lockHttpActions || httpLocked;
    for (const btn of cancelButtons) {
      btn.disabled = httpLocked || (lockHttpActions && connectionState === 'ended');
    }
  }

  function setConnectionState(mode, bannerText = '') {
    connectionState = mode;
    if (frame) frame.dataset.connection = mode;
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

  function showToast(text, code) {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    const infoCodes = new Set(['endpoint_allowed', 'full_control_enabled', 'guard_reenabled']);
    toastEl.dataset.tone = code && infoCodes.has(code) ? 'info' : 'danger';
    toastEl.textContent = text;
    toastEl.hidden = false;
    kit.announce(text);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastEl.textContent = '';
    }, 5000);
  }

  function hideGuardConfirm() {
    if (guardConfirm instanceof HTMLDialogElement && guardConfirm.open) {
      kit.closeDialog(guardConfirm);
    }
  }

  function showGuardConfirm(opener) {
    if (!(guardConfirm instanceof HTMLDialogElement) || isInputLocked() || !wsConnected) return;
    guardConfirmOpenedFromBanner = Boolean(opener instanceof Element && blockedBanner?.contains(opener));
    kit.openDialog(guardConfirm, opener instanceof Element ? opener : undefined, guardConfirmCancel);
    kit.announce('Confirm switching to full control.');
  }

  function hideBlockedBanner() {
    activeBlockedId = '';
    pressedAllowBlockedId = '';
    if (blockedBanner) blockedBanner.hidden = true;
    if (blockedMessageEl) blockedMessageEl.textContent = '';
    if (blockedTargetEl) {
      blockedTargetEl.textContent = '';
      blockedTargetEl.hidden = true;
    }
    if (allowBlockedBtn) allowBlockedBtn.hidden = true;
    scheduleRenderFrame();
  }

  function showBlockedBanner(msg) {
    if (!blockedBanner || !blockedMessageEl) return;
    activeBlockedId = typeof msg.id === 'string' ? msg.id : '';
    pressedAllowBlockedId = '';
    const message = typeof msg.message === 'string' ? msg.message : 'A protected request was blocked.';
    blockedMessageEl.textContent = message;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const origin = typeof msg.origin === 'string' ? msg.origin : '';
    const host = typeof msg.host === 'string' ? msg.host : '';
    const targetPath = typeof msg.path === 'string' ? msg.path : '';
    const authority = origin || host;
    const targetText = authority ? (method ? method + ' ' + authority + targetPath : authority + targetPath) : '';
    if (blockedTargetEl) {
      blockedTargetEl.textContent = targetText;
      blockedTargetEl.hidden = !targetText;
    }
    if (allowBlockedBtn) {
      allowBlockedBtn.hidden = !(msg.allowEligible === true && activeBlockedId);
    }
    blockedBanner.hidden = false;
    kit.announce(targetText ? message + ' ' + targetText : message);
    scheduleRenderFrame();
  }

  // Keep the displayed blocked notice fixed until the principal acts or the server clears it,
  // so a late blocked event cannot swap the endpoint beneath an in-progress Allow click.
  function enqueueBlockedNotice(msg) {
    if (blockedBanner && !blockedBanner.hidden && activeBlockedId) {
      blockedQueue.push(msg);
      if (blockedQueue.length > 20) blockedQueue.shift();
      return;
    }
    showBlockedBanner(msg);
  }

  function clearBlockedNotices(id) {
    if (!id) {
      blockedQueue.length = 0;
      hideBlockedBanner();
      return;
    }
    for (let i = blockedQueue.length - 1; i >= 0; i -= 1) {
      if (blockedQueue[i]?.id === id) blockedQueue.splice(i, 1);
    }
    if (id === activeBlockedId) {
      const next = blockedQueue.shift();
      if (next) showBlockedBanner(next);
      else hideBlockedBanner();
    }
  }

  function applyGuardMode(nextMode, allowedCount) {
    const normalized = nextMode === 'full_control' ? 'full_control' : 'guarded';
    guardMode = normalized;
    if (frame) frame.dataset.guardMode = normalized;
    const isFull = normalized === 'full_control';
    if (guardToggleBtn) {
      guardToggleBtn.setAttribute('aria-pressed', isFull ? 'true' : 'false');
    }
    if (guardLabelEl) {
      guardLabelEl.textContent = isFull
        ? 'Full control'
        : allowedCount > 0
          ? 'Guarded (' + allowedCount + ')'
          : 'Guarded';
    }
    if (mobileGuardBtn) {
      mobileGuardBtn.textContent = isFull ? 'Re-enable protection' : 'Full control…';
    }
    if (guardBanner) guardBanner.hidden = !isFull;
    if (isFull) {
      const focusInBanner = Boolean(blockedBanner && document.activeElement && blockedBanner.contains(document.activeElement));
      hideGuardConfirm();
      clearBlockedNotices('');
      if (focusInBanner || pendingFullControlFocus) {
        pendingFullControlFocus = false;
        if (lockGuardBtn && !lockGuardBtn.hidden && !lockGuardBtn.disabled) {
          lockGuardBtn.focus();
        } else if (guardToggleBtn && !guardToggleBtn.disabled) {
          guardToggleBtn.focus();
        }
      }
    } else {
      pendingFullControlFocus = false;
    }
    scheduleRenderFrame();
  }

  function setZoom(nextMode, nextCustomScale) {
    zoomMode = nextMode;
    if (nextMode === 'fit') {
      customScale = 1;
    } else if (nextMode === 'custom' && typeof nextCustomScale === 'number') {
      customScale = clamp(nextCustomScale, 1, 3.5);
    }
    if (stage) stage.dataset.zoom = nextMode;
    for (const btn of zoomButtons) {
      btn.setAttribute('aria-pressed', btn.dataset.zoom === nextMode ? 'true' : 'false');
    }
    if (!isZoomed()) {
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

  function setKeysDrawerOpen(open) {
    if (!inputDock) return;
    inputDock.hidden = !open;
    for (const btn of keysToggles) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (open && textInput instanceof HTMLInputElement && !textInput.disabled) {
      textInput.focus({ preventScroll: true });
    }
    scheduleRenderFrame();
  }

  function isFullscreenActive() {
    if (!frame) return false;
    return document.fullscreenElement === frame || viewportFullscreen;
  }

  function syncFullscreenUi() {
    const active = isFullscreenActive();
    if (frame) frame.dataset.fullscreen = active ? 'true' : 'false';
    const label = active ? 'Exit full screen' : 'Full screen';
    for (const btn of fullscreenToggles) {
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    }
    if (mobileFullscreenBtn) mobileFullscreenBtn.textContent = label;
    scheduleRenderFrame();
  }

  function exitFullscreenIfActive() {
    if (!frame) return;
    viewportFullscreen = false;
    if (document.fullscreenElement === frame && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().then(syncFullscreenUi, syncFullscreenUi);
      return;
    }
    syncFullscreenUi();
  }

  function toggleFullscreen() {
    if (!frame) return;
    if (isFullscreenActive()) {
      exitFullscreenIfActive();
      return;
    }
    if (!phoneMedia.matches && document.fullscreenEnabled && typeof frame.requestFullscreen === 'function') {
      frame
        .requestFullscreen()
        .then(syncFullscreenUi)
        .catch(() => {
          viewportFullscreen = true;
          syncFullscreenUi();
        });
      return;
    }
    viewportFullscreen = true;
    syncFullscreenUi();
  }

  function syncVisualViewport() {
    if (disposed) return;
    if (phoneMedia.matches && window.visualViewport) {
      document.documentElement.style.setProperty('--vv-height', Math.round(window.visualViewport.height) + 'px');
    } else {
      document.documentElement.style.removeProperty('--vv-height');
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
    if (nextW !== frameW || nextH !== frameH) {
      frameW = nextW;
      frameH = nextH;
    }
    if (hostEl) hostEl.textContent = msg.isErrorPage ? 'Page failed to load' : (msg.host || root.dataset.initialHost || '');
    if (pathEl) pathEl.textContent = msg.isErrorPage ? '' : (msg.path || '');
    const siteChanged = msg.siteChanged === true;
    if (omnibox) omnibox.dataset.siteChanged = siteChanged ? 'true' : 'false';
    if (siteBanner) siteBanner.hidden = !siteChanged;
    if (siteBannerHost) siteBannerHost.textContent = msg.host || '';
    if (siteChanged && !lastSiteChanged) {
      kit.announce('Now on ' + (msg.host || 'another site') + '.');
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
    applyGuardMode(
      msg.guardMode,
      typeof msg.allowedEndpointCount === 'number' && msg.allowedEndpointCount > 0 ? Math.round(msg.allowedEndpointCount) : 0,
    );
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
      'Open somewhere else',
      'You opened this check in another window or device.',
      'Use this window',
      'takeover',
      true,
    );
  }

  function showEndedOverlay(body) {
    terminalReason = 'ended';
    clearTimeout(reconnectTimer);
    setConnectionState('ended', '');
    showOverlay('Check ended', body, 'Refresh', 'reload', true);
  }

  function showSessionExpiredOverlay() {
    setConnectionState('paused', '');
    showOverlay(
      'Sign in again',
      'Your session timed out, but ' + displaySiteName + ' is still waiting.',
      'Sign in',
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
          showEndedOverlay('This security check is no longer active.');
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
    else setConnectionState('reconnecting', 'Reconnecting…');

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
      } else if (msg.type === 'blocked') {
        enqueueBlockedNotice(msg);
      } else if (msg.type === 'blocked_cleared') {
        clearBlockedNotices(typeof msg.id === 'string' ? msg.id : '');
      } else if (msg.type === 'toast' && typeof msg.message === 'string') {
        showToast(msg.message, typeof msg.code === 'string' ? msg.code : '');
      } else if (msg.type === 'replaced') {
        hideGuardConfirm();
        clearBlockedNotices('');
        applyGuardMode('guarded', 0);
        showReplacedOverlay();
      } else if (msg.type === 'ended') {
        hideGuardConfirm();
        clearBlockedNotices('');
        applyGuardMode('guarded', 0);
        showEndedOverlay('This security check has finished.');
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
      pinchDidZoom = false;
      hideGuardConfirm();
      clearBlockedNotices('');
      applyGuardMode('guarded', 0);

      if (terminalReason === 'replaced' || event.code === 4009) {
        showReplacedOverlay();
        return;
      }
      if (event.code === 4401) {
        showSessionExpiredOverlay();
        return;
      }
      if (terminalReason === 'ended' || event.code === 4410) {
        showEndedOverlay('This security check has finished.');
        return;
      }
      setConnectionState('reconnecting', 'Reconnecting…');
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
    if (isInputLocked() || !wsConnected) return;
    event.preventDefault();
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointers.size === 2) {
      tapEffect = undefined;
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
      pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      lastPinchDist = pinchStartDist;
      pinchDidZoom = false;
      twoFingerActive = true;
      scheduleRenderFrame();
      return;
    }
    if (activePointers.size > 2) return;

    if (panMode && isZoomed()) {
      panningPointerId = event.pointerId;
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      return;
    }

    primaryPointerId = event.pointerId;
    primaryButton = pointerButtonName(event.button);
    try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    if (event.pointerType !== 'touch') canvas.focus({ preventScroll: true });
    const pt = mapClientToChrome(event.clientX, event.clientY);
    if (event.pointerType === 'touch' || event.pointerType === 'pen') {
      tapEffect = { x: pt.x, y: pt.y, startedAt: performance.now() };
      scheduleRenderFrame();
    }
    const clickCount = event.detail >= 3 ? 3 : event.detail === 2 ? 2 : 1;
    sendWs({ type: 'pointerdown', x: pt.x, y: pt.y, button: primaryButton, clickCount });
  });

  canvas.addEventListener('pointermove', (event) => {
    if (isInputLocked() || !wsConnected) return;
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (twoFingerActive && activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      const nextMidX = (pts[0].x + pts[1].x) / 2;
      const nextMidY = (pts[0].y + pts[1].y) / 2;
      const nextDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const dx = nextMidX - pinchMidX;
      const dy = nextMidY - pinchMidY;

      if (pinchStartDist > 12 && (pinchDidZoom || Math.abs(nextDist - pinchStartDist) > 12)) {
        pinchDidZoom = true;
        const beforeMetrics = viewMetrics();
        const anchor = mapClientToChrome(pinchMidX, pinchMidY);
        const currentScale = frameW / Math.max(1, beforeMetrics.viewW);
        const scaleRatio = nextDist / Math.max(1, lastPinchDist);
        const nextScale = clamp(currentScale * scaleRatio, 1, 3.5);
        if (nextScale <= 1.03) {
          setZoom('fit');
        } else {
          zoomMode = 'custom';
          customScale = nextScale;
          if (stage) stage.dataset.zoom = 'custom';
          for (const btn of zoomButtons) btn.setAttribute('aria-pressed', 'false');
          const afterMetrics = viewMetrics();
          const normX = afterMetrics.drawW > 0 ? clamp((nextMidX - afterMetrics.rect.left - afterMetrics.drawX) / afterMetrics.drawW, 0, 1) : 0.5;
          const normY = afterMetrics.drawH > 0 ? clamp((nextMidY - afterMetrics.rect.top - afterMetrics.drawY) / afterMetrics.drawH, 0, 1) : 0.5;
          panX = clamp(anchor.x - normX * afterMetrics.viewW, 0, afterMetrics.maxPanX);
          panY = clamp(anchor.y - normY * afterMetrics.viewH, 0, afterMetrics.maxPanY);
          scheduleRenderFrame();
        }
      } else if (isZoomed()) {
        panByCssDelta(dx, dy);
      } else {
        queueWheel(nextMidX, nextMidY, -dx * 2, -dy * 2);
      }

      pinchMidX = nextMidX;
      pinchMidY = nextMidY;
      lastPinchDist = nextDist;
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
      pinchDidZoom = false;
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
    if (isInputLocked() || !wsConnected) return;
    const pt = mapClientToChrome(event.clientX, event.clientY);
    sendWs({ type: 'pointerup', x: pt.x, y: pt.y, button: primaryButton, clickCount: 1 });
  }

  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);

  canvas.addEventListener('wheel', (event) => {
    if (isInputLocked() || !wsConnected) return;
    event.preventDefault();
    queueWheel(event.clientX, event.clientY, event.deltaX, event.deltaY);
  }, { passive: false });

  const FORWARDED_KEYS = new Set([
    'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', ' ',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Home', 'End', 'PageUp', 'PageDown',
  ]);

  canvas.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && event.shiftKey) {
      event.preventDefault();
      handBackBtn?.focus();
      kit.announce('Moved focus to Hand back.');
      return;
    }
    if (event.key === 'Escape' && !event.shiftKey && viewportFullscreen && document.fullscreenElement !== frame) {
      event.preventDefault();
      exitFullscreenIfActive();
      return;
    }
    if (isInputLocked() || !wsConnected) return;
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

  function sendBack() {
    if (!isInputLocked() && wsConnected) sendWs({ type: 'back' });
  }
  function sendReload() {
    if (!isInputLocked() && wsConnected) sendWs({ type: 'reload' });
  }
  function toggleGuardControl(event) {
    if (isInputLocked() || !wsConnected) return;
    if (guardMode === 'full_control') {
      sendWs({ type: 'set_guard_mode', mode: 'guarded' });
    } else {
      showGuardConfirm(event?.currentTarget);
    }
  }

  backBtn?.addEventListener('click', sendBack);
  mobileBackBtn?.addEventListener('click', sendBack);
  reloadBtn?.addEventListener('click', sendReload);
  mobileReloadBtn?.addEventListener('click', sendReload);
  guardToggleBtn?.addEventListener('click', toggleGuardControl);
  mobileGuardBtn?.addEventListener('click', toggleGuardControl);
  lockGuardBtn?.addEventListener('click', () => {
    if (!isInputLocked() && wsConnected) sendWs({ type: 'set_guard_mode', mode: 'guarded' });
  });
  allowBlockedBtn?.addEventListener('pointerdown', () => {
    pressedAllowBlockedId = activeBlockedId;
  });
  allowBlockedBtn?.addEventListener('pointercancel', () => {
    pressedAllowBlockedId = '';
  });
  allowBlockedBtn?.addEventListener('click', () => {
    const targetId = activeBlockedId;
    const pressedId = pressedAllowBlockedId;
    pressedAllowBlockedId = '';
    if (isInputLocked() || !wsConnected || !targetId) return;
    if (pressedId && pressedId !== targetId) return;
    sendWs({ type: 'allow_blocked', id: targetId });
  });
  unlockFromBlockedBtn?.addEventListener('click', (event) => {
    showGuardConfirm(event.currentTarget);
  });
  dismissBlockedBtn?.addEventListener('click', () => {
    const id = activeBlockedId;
    clearBlockedNotices(id);
    if (id && wsConnected) sendWs({ type: 'dismiss_blocked', id });
  });
  guardConfirmAccept?.addEventListener('click', () => {
    const fromBanner = guardConfirmOpenedFromBanner;
    guardConfirmOpenedFromBanner = false;
    hideGuardConfirm();
    if (!isInputLocked() && wsConnected) {
      pendingFullControlFocus = fromBanner;
      sendWs({ type: 'set_guard_mode', mode: 'full_control' });
    }
  });
  mobileFullscreenBtn?.addEventListener('click', toggleFullscreen);

  for (const btn of fullscreenToggles) {
    btn.addEventListener('click', toggleFullscreen);
  }

  for (const btn of keysToggles) {
    btn.addEventListener('click', () => {
      if (!inputDock) return;
      setKeysDrawerOpen(inputDock.hidden);
    });
  }
  keysCloseBtn?.addEventListener('click', () => setKeysDrawerOpen(false));
  inputDock?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      setKeysDrawerOpen(false);
    }
  });

  for (const btn of zoomButtons) {
    btn.addEventListener('click', () => {
      if (btn.dataset.zoom) setZoom(btn.dataset.zoom);
    });
  }
  zoomPill?.addEventListener('click', () => setZoom('fit'));

  panToggle?.addEventListener('click', () => {
    panMode = !panMode;
    panToggle.setAttribute('aria-pressed', panMode ? 'true' : 'false');
    canvas.dataset.panMode = panMode ? 'true' : 'false';
    kit.announce(panMode ? 'Pan mode on. Drag to move the zoomed view.' : 'Pan mode off. Drag interacts with the page.');
  });

  textForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (isInputLocked() || !wsConnected || !(textInput instanceof HTMLInputElement)) return;
    const value = textInput.value;
    if (!value) return;
    if (sendWs({ type: 'text', text: value })) {
      textInput.value = '';
    }
  });

  for (const btn of specialButtons) {
    btn.addEventListener('click', () => {
      if (isInputLocked() || !wsConnected) return;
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
    if (form instanceof HTMLFormElement && form.hasAttribute('data-send') && !form.hasAttribute('data-confirm-message')) {
      setInteractiveDisabled(true, true);
    }
  }

  function onDocumentKeydown(event) {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
      if (guardConfirm instanceof HTMLDialogElement && guardConfirm.open) {
        return;
      }
      if (document.activeElement !== canvas && viewportFullscreen && document.fullscreenElement !== frame) {
        event.preventDefault();
        exitFullscreenIfActive();
      }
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
    syncVisualViewport();
  }

  function teardown() {
    if (disposed) return;
    disposed = true;
    connectionGeneration += 1;
    decodeGeneration += 1;
    pendingBlob = undefined;
    pendingMove = undefined;
    pendingWheel = undefined;
    tapEffect = undefined;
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
    document.documentElement.style.removeProperty('--vv-height');
    exitFullscreenIfActive();
    root.removeEventListener('submit', onActionSubmit);
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('fullscreenchange', syncFullscreenUi);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('resize', onResize);
    window.visualViewport?.removeEventListener('resize', syncVisualViewport);
    window.removeEventListener('pagehide', teardown);
    document.removeEventListener('kit:swap', teardown);
    if (currentWs) {
      try { currentWs.close(1000, 'Leaving view'); } catch { /* ignore */ }
      currentWs = undefined;
    }
  }

  root.addEventListener('submit', onActionSubmit);
  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('fullscreenchange', syncFullscreenUi);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  window.addEventListener('resize', onResize);
  window.visualViewport?.addEventListener('resize', syncVisualViewport);
  window.addEventListener('pagehide', teardown);
  document.addEventListener('kit:swap', teardown);

  startCountdown();
  syncVisualViewport();
  setZoom('fit');
  setInteractiveDisabled(true, false);
  connectWs();
`;
