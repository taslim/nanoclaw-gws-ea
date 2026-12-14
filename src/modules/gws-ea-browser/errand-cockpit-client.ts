/**
 * Client-side script for the principal browser errand cockpit (`/browser/<errandId>`).
 * Runs inside the page kit's nonced script scope (`pageScript`) with zero runtime string interpolation:
 * configuration enters via escaped `data-*` attributes and dynamic updates write strictly via `.textContent`.
 */
export const ERRAND_COCKPIT_SCRIPT = String.raw`
  const root = document.getElementById('cockpit-root');
  if (!root) return;

  const frame = document.getElementById('takeover-frame');
  const stage = document.getElementById('takeover-stage');
  const canvas = document.getElementById('takeover-canvas');
  const hostEl = document.getElementById('takeover-host');
  const pathEl = document.getElementById('takeover-path');
  const statusBanner = document.getElementById('takeover-status-banner');
  const statusBannerText = document.getElementById('takeover-status-banner-text');
  const connectingLabel = document.getElementById('takeover-connecting-label');
  const toastEl = document.getElementById('takeover-toast');
  const overlay = document.getElementById('takeover-overlay');
  const overlayTitle = document.getElementById('takeover-overlay-title');
  const overlayMessage = document.getElementById('takeover-overlay-message');
  const overlayAction = document.getElementById('takeover-overlay-action');
  const backBtns = [...document.querySelectorAll('#takeover-back, [data-mobile-back]')];
  const reloadBtns = [...document.querySelectorAll('#takeover-reload, [data-mobile-reload]')];
  const panToggle = document.getElementById('takeover-pan-toggle');
  const zoomPill = document.getElementById('takeover-zoom-pill');
  const keysToggles = [...document.querySelectorAll('[data-keys-toggle]')];
  const fullscreenToggles = [...document.querySelectorAll('[data-fullscreen-toggle]')];
  const inputDock = document.getElementById('takeover-input-dock');
  const keysCloseBtn = document.getElementById('takeover-keys-close');
  const textForm = document.getElementById('takeover-text-form');
  const textInput = document.getElementById('takeover-text-input');
  const specialButtons = [...document.querySelectorAll('[data-special-key]')];
  const commandButtons = [...document.querySelectorAll('[data-edit-command]')];
  const zoomButtons = [...document.querySelectorAll('[data-zoom]')];

  const primaryActionBtn = document.getElementById('cockpit-primary-action');
  const actionsToggleBtns = [...document.querySelectorAll('[data-actions-toggle]')];
  const actionsSheet = document.getElementById('cockpit-actions-sheet');
  const actionsCloseBtn = document.getElementById('cockpit-actions-close');
  const finishedBtn = document.getElementById('cockpit-finished-btn');
  const keepPausedBtn = document.getElementById('cockpit-keep-paused-btn');
  const cancelBtn = document.getElementById('cockpit-cancel-btn');
  const openPrincipalBtn = document.getElementById('cockpit-open-principal-btn');
  const modeBadge = document.getElementById('cockpit-mode-badge');
  const tabStrip = document.getElementById('cockpit-tab-strip');

  const decisionBanner = document.getElementById('cockpit-decision-banner');
  const decisionTitle = document.getElementById('cockpit-decision-title');
  const decisionSummary = document.getElementById('cockpit-decision-summary');
  const decisionOptionsEl = document.getElementById('cockpit-decision-options');
  const decisionForm = document.getElementById('cockpit-decision-form');
  const decisionCustomInput = document.getElementById('cockpit-decision-custom');

  const paymentModal = document.getElementById('cockpit-payment-modal');
  const paymentMessage = document.getElementById('cockpit-payment-message');
  const paymentCancelConfirmBtn = document.getElementById('cockpit-payment-cancel-confirm');
  const paymentKeepBtn = document.getElementById('cockpit-payment-keep');

  const dialogModal = document.getElementById('cockpit-dialog-modal');
  const dialogTitle = document.getElementById('cockpit-dialog-title');
  const dialogMessage = document.getElementById('cockpit-dialog-message');
  const dialogPromptWrap = document.getElementById('cockpit-dialog-prompt-wrap');
  const dialogPromptInput = document.getElementById('cockpit-dialog-prompt-input');
  const dialogAcceptBtn = document.getElementById('cockpit-dialog-accept');
  const dialogDismissBtn = document.getElementById('cockpit-dialog-dismiss');

  const fileModal = document.getElementById('cockpit-file-modal');
  const fileForm = document.getElementById('cockpit-file-form');
  const fileInput = document.getElementById('cockpit-file-input');
  const fileCancelBtn = document.getElementById('cockpit-file-cancel');

  const selectModal = document.getElementById('cockpit-select-modal');
  const selectList = document.getElementById('cockpit-select-list');
  const selectConfirmBtn = document.getElementById('cockpit-select-confirm');
  const selectCancelBtn = document.getElementById('cockpit-select-cancel');

  const finishConfirmModal = document.getElementById('cockpit-finish-modal');
  const finishConfirmBtn = document.getElementById('cockpit-finish-confirm');
  const finishBackBtn = document.getElementById('cockpit-finish-back');

  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  const errandId = root.dataset.errandId || '';
  const wsBase = root.dataset.wsPath || '';
  const basePath = '/browser/' + encodeURIComponent(errandId);
  if (!errandId || !wsBase) return;

  const phoneMedia = matchMedia('(max-width: 719px)');
  let controller = root.dataset.controller || 'agent';
  let controlEpoch = Number(root.dataset.controlEpoch || '1') || 1;
  let role = root.dataset.initialRole === 'control' ? 'control' : 'watch';
  let pausedForPrivacy = false;
  let secretMasked = false;
  let noLiveTab = false;
  let unavailableStatus = 0;
  let pendingPaymentAmount = root.dataset.pendingPaymentAmount || '';
  let activeDecisionId = root.dataset.openDecisionId || '';
  let currentUrl = root.dataset.currentUrl || '';
  let disposed = false;
  let currentWs;
  let wsGeneration = 0;
  let reconnectTimer;
  let reconnectAttempt = 0;
  let statusPollTimer;
  let statusPollGeneration = 0;
  let statusPollActive = false;
  let recoveryStopped = false;
  let statusGeneration = 0;
  let statusPollDelayMs = 2000;
  let toastTimer;

  let hasFrame = false;
  let frameW = 1280;
  let frameH = 800;
  let incomingFrameMeta = null;
  let pendingFrame = null;
  let bufferedFrameMeta = null;
  let displayedFrameMeta = null;
  let displayedView = null;
  let zoomMode = 'fit';
  let customScale = 1;
  let panMode = false;
  let panX = 0;
  let panY = 0;
  let decoding = false;
  let renderRafId;
  let overlayActionKind = 'none';
  let activeSelectId = '';
  let activeSelectMultiple = false;
  let activeFocusTrapEl = null;
  const modalOpeners = new WeakMap();

  const frameBuffer = document.createElement('canvas');
  frameBuffer.width = 1280;
  frameBuffer.height = 800;
  const frameBufferCtx = frameBuffer.getContext('2d', { alpha: false });

  const TOUCH_DRAG_THRESHOLD_PX = 10;
  const activePointers = new Map();
  let primaryPointerId;
  let panningPointerId;
  let pendingTouch = null;
  let pinchSuppressUntilZero = false;
  let lastPanClientX = 0;
  let lastPanClientY = 0;
  let pinchMidX = 0;
  let pinchMidY = 0;
  let lastPinchDist = 0;
  let twoFingerActive = false;

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function isZoomed() {
    return zoomMode === '1' || zoomMode === '2' || (zoomMode === 'custom' && customScale > 1.02);
  }

  function showToast(message) {
    if (!toastEl || !message) return;
    toastEl.textContent = message;
    toastEl.hidden = false;
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 3600);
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

  function isTerminalController() {
    return controller === 'completed' || controller === 'cancelled';
  }

  function hasWorkingSocket() {
    return Boolean(
      currentWs &&
        (currentWs.readyState === 0 || currentWs.readyState === WebSocket.OPEN) &&
        !noLiveTab,
    );
  }

  function hasPendingRecoveryOrSocket() {
    return hasWorkingSocket() || reconnectTimer !== undefined;
  }

  function stopStatusPoll() {
    statusPollActive = false;
    statusPollGeneration += 1;
    if (statusPollTimer !== undefined) {
      clearTimeout(statusPollTimer);
      statusPollTimer = undefined;
    }
  }

  function invalidateStatusReads() {
    statusGeneration += 1;
  }

  async function postJson(subpath, body) {
    try {
      const res = await fetch(basePath + subpath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = {};
      }
      return { ok: res.ok, status: res.status, networkError: false, data: parsed };
    } catch {
      return { ok: false, status: 0, networkError: true, data: {} };
    }
  }

  async function refreshStatusFromServer() {
    const gen = ++statusGeneration;
    try {
      const res = await fetch(basePath + '/status', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (disposed || gen !== statusGeneration) return { stale: true, data: null, status: 0 };
      if (!res.ok) return { stale: false, data: null, status: res.status };
      const data = await res.json();
      if (disposed || gen !== statusGeneration) return { stale: true, data: null, status: res.status };
      if (!data || typeof data !== 'object') return { stale: false, data: null, status: res.status };
      if (typeof data.controlEpoch === 'number' && data.controlEpoch < controlEpoch) {
        return { stale: true, data: null, status: res.status };
      }
      if (typeof data.controller === 'string') controller = data.controller;
      if (typeof data.controlEpoch === 'number') controlEpoch = data.controlEpoch;
      if (controller !== 'principal') role = 'watch';
      pausedForPrivacy = Boolean(data.privateMode) && role !== 'control';
      pendingPaymentAmount = typeof data.pendingPaymentAmount === 'string' ? data.pendingPaymentAmount : '';
      if (data.openDecision === null) {
        renderDecision(null);
      } else if (data.openDecision && typeof data.openDecision === 'object' && data.openDecision.id) {
        renderDecision(data.openDecision);
      }
      if (data.live === false) noLiveTab = true;
      else if (data.live === true) noLiveTab = false;
      updateModeChrome();
      syncPendingPaymentModal();
      if (isTerminalController()) {
        recoveryStopped = true;
        stopStatusPoll();
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      } else if (data.live === true && !recoveryStopped && (statusPollActive || !hasPendingRecoveryOrSocket())) {
        statusPollDelayMs = 2000;
        connect(role);
      } else if (data.live === false && !recoveryStopped && !statusPollActive && !hasPendingRecoveryOrSocket()) {
        scheduleStatusPoll(statusPollDelayMs);
      }
      return { stale: false, data, status: res.status };
    } catch {
      return { stale: disposed || gen !== statusGeneration, data: null, status: 0 };
    }
  }

  function openPendingPaymentModal(amountLabel) {
    pendingPaymentAmount = amountLabel || pendingPaymentAmount || 'pending';
    if (paymentMessage) {
      paymentMessage.textContent =
        'A Link payment (' + pendingPaymentAmount + ') is waiting on this checkout. Cancel it before taking manual control?';
    }
    openModal(paymentModal);
  }

  function syncPendingPaymentModal() {
    if (!paymentModal) return;
    if (controller === 'principal_claiming' && pendingPaymentAmount) {
      if (paymentModal.hidden) {
        openPendingPaymentModal(pendingPaymentAmount);
      } else if (paymentMessage) {
        paymentMessage.textContent =
          'A Link payment (' + pendingPaymentAmount + ') is waiting on this checkout. Cancel it before taking manual control?';
      }
    } else {
      pendingPaymentAmount = '';
      if (!paymentModal.hidden) {
        closeModal(paymentModal);
      }
    }
  }

  function focusableInside(container) {
    if (!container) return [];
    return [...container.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
      (el) => !el.hidden && el.offsetParent !== null,
    );
  }

  function isVisibleFocusable(el) {
    if (!(el instanceof HTMLElement) || !el.isConnected || el.hidden) return false;
    if (el === document.body || el === document.documentElement || el.tabIndex < 0) return false;
    if ('disabled' in el && el.disabled) return false;
    if (el.closest('[hidden]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  }

  function localFocusFallback() {
    for (const btn of actionsToggleBtns) {
      if (isVisibleFocusable(btn)) return btn;
    }
    if (isVisibleFocusable(primaryActionBtn)) return primaryActionBtn;
    return null;
  }

  function openModal(el, opener) {
    if (!el) return;
    const trigger =
      opener instanceof HTMLElement
        ? opener
        : document.activeElement instanceof HTMLElement && !el.contains(document.activeElement)
          ? document.activeElement
          : null;
    if (trigger) modalOpeners.set(el, trigger);
    el.hidden = false;
    activeFocusTrapEl = el;
    const focusables = focusableInside(el);
    if (focusables.length > 0 && focusables[0] instanceof HTMLElement) {
      focusables[0].focus();
    }
  }

  function closeModal(el, restoreFocus = true) {
    if (!el) return;
    const opener = modalOpeners.get(el);
    modalOpeners.delete(el);
    el.hidden = true;
    if (activeFocusTrapEl === el) {
      activeFocusTrapEl = null;
      if (!restoreFocus) return;
      if (isVisibleFocusable(opener)) {
        opener.focus();
      } else if (el === actionsSheet || el === finishConfirmModal || el === paymentModal) {
        const fallback = localFocusFallback();
        if (fallback) fallback.focus();
        else canvas.focus();
      } else {
        canvas.focus();
      }
    }
  }

  document.addEventListener('keydown', (event) => {
    if (!activeFocusTrapEl || activeFocusTrapEl.hidden) return;
    if (event.key === 'Tab') {
      const focusables = focusableInside(activeFocusTrapEl);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        if (last instanceof HTMLElement) last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        if (first instanceof HTMLElement) first.focus();
      }
    }
  });

  function updateModeChrome() {
    const isControl = role === 'control' && controller === 'principal';
    canvas.setAttribute('role', isControl ? 'application' : 'img');
    canvas.setAttribute(
      'aria-label',
      isControl
        ? 'Interactive browser session in your control. Press Shift+Escape to leave the browser canvas.'
        : 'Live read-only view of the browser session. Select Take control to interact. Press Shift+Escape to leave the browser canvas.',
    );
    if (frame) frame.dataset.role = isControl ? 'control' : 'watch';
    if (modeBadge) {
      modeBadge.textContent = isControl
        ? 'In your control'
        : controller === 'principal_claiming'
          ? 'Preparing takeover'
          : controller === 'principal_frozen'
            ? 'Control paused'
            : controller === 'principal_paused'
              ? 'Paused'
              : controller === 'awaiting_decision'
                ? 'Needs decision'
                : controller === 'reconciling'
                  ? 'Checking changes'
                  : 'Watching live';
    }
    if (primaryActionBtn) {
      if (isControl) {
        primaryActionBtn.textContent = 'Continue from here';
        primaryActionBtn.dataset.action = 'continue';
        primaryActionBtn.disabled = false;
      } else if (controller === 'principal_claiming') {
        if (pendingPaymentAmount) {
          primaryActionBtn.textContent = 'Review pending payment';
          primaryActionBtn.dataset.action = 'review-payment';
        } else {
          primaryActionBtn.textContent = 'Cancel pending takeover';
          primaryActionBtn.dataset.action = 'abort-claim';
        }
        primaryActionBtn.disabled = false;
      } else if (controller === 'principal_frozen' || controller === 'principal_paused') {
        primaryActionBtn.textContent = 'Resume control';
        primaryActionBtn.dataset.action = 'resume';
        primaryActionBtn.disabled = false;
      } else if (pausedForPrivacy) {
        primaryActionBtn.textContent = 'Take control on this device';
        primaryActionBtn.dataset.action = 'claim-device';
        primaryActionBtn.disabled = false;
      } else {
        primaryActionBtn.textContent = 'Take control';
        primaryActionBtn.dataset.action = 'claim';
        primaryActionBtn.disabled = controller === 'completed' || controller === 'cancelled';
      }
      if (unavailableStatus) primaryActionBtn.disabled = true;
    }

    if (overlay && overlayTitle && overlayMessage && overlayAction) {
      if (controller === 'completed' || controller === 'cancelled') {
        overlayTitle.textContent = controller === 'completed' ? 'Errand complete' : 'Errand cancelled';
        overlayMessage.textContent = 'Reload to view the errand summary.';
        overlayAction.textContent = 'Reload page';
        overlayAction.hidden = false;
        overlayActionKind = 'reload';
        overlay.hidden = false;
      } else if (unavailableStatus) {
        const isNotFound = unavailableStatus === 404;
        overlayTitle.textContent = isNotFound ? 'Session unavailable' : 'Access expired';
        overlayMessage.textContent = isNotFound
          ? 'This browser session is no longer available. Reload or open it from the principal page.'
          : 'Your session access expired or was denied. Reload or open it from the principal page.';
        overlayAction.textContent = 'Reload page';
        overlayAction.hidden = false;
        overlayActionKind = 'reload';
        overlay.hidden = false;
      } else if (pausedForPrivacy) {
        overlayTitle.textContent = 'Paused for private control';
        overlayMessage.textContent = 'Another of your devices is currently driving this checkout privately.';
        overlayAction.textContent = 'Take control on this device';
        overlayAction.hidden = false;
        overlayActionKind = 'claim-device';
        overlay.hidden = false;
      } else if (controller === 'principal_frozen') {
        overlayTitle.textContent = 'Connection paused';
        overlayMessage.textContent = 'Your checkout is still open. Tap Resume control when you are ready to continue.';
        overlayAction.textContent = 'Resume control';
        overlayAction.hidden = false;
        overlayActionKind = 'resume';
        overlay.hidden = false;
      } else if (secretMasked && !isControl) {
        overlayTitle.textContent = 'Private field in progress';
        overlayMessage.textContent = 'Live video is temporarily shielded while a sensitive field is filled.';
        overlayAction.hidden = true;
        overlayActionKind = 'none';
        overlay.hidden = false;
      } else if (noLiveTab) {
        overlayTitle.textContent = 'No live browser tab right now';
        overlayMessage.textContent = 'This errand does not have an open tab yet. Waiting for the browser to open…';
        overlayAction.textContent = 'Check now';
        overlayAction.hidden = false;
        overlayActionKind = 'check-status';
        overlay.hidden = false;
      } else {
        overlay.hidden = true;
        overlayActionKind = 'none';
      }
    }
  }

  function viewMetrics() {
    const portraitExpanded = phoneMedia.matches && isZoomed();
    if (stage) stage.dataset.zoomed = portraitExpanded ? 'true' : 'false';
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 0 ? rect.width : frameW;
    const cssH = rect.height > 0 ? rect.height : frameH;

    let viewW = frameW;
    if (zoomMode === '1') viewW = Math.min(frameW, Math.max(120, cssW));
    else if (zoomMode === '2') viewW = Math.min(frameW, Math.max(120, cssW / 2));
    else if (zoomMode === 'custom') viewW = Math.min(frameW, Math.max(120, frameW / clamp(customScale, 1, 3.5)));

    let viewH;
    let drawX = 0;
    let drawY = 0;
    let drawW = cssW;
    let drawH = cssH;

    if (portraitExpanded && cssW > 0 && cssH > 0) {
      const idealViewH = viewW * (cssH / cssW);
      if (idealViewH <= frameH) viewH = idealViewH;
      else {
        viewH = frameH;
        drawH = cssW * (frameH / viewW);
        drawY = (cssH - drawH) / 2;
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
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
    if (zoomPill) {
      zoomPill.hidden = !isZoomed();
      if (!zoomPill.hidden) {
        const ratio = frameW / Math.max(1, viewW);
        zoomPill.textContent = (Math.round(ratio * 10) / 10).toFixed(1) + '× · Reset';
      }
    }
    return { rect, cssW, cssH, viewW, viewH, maxPanX, maxPanY, drawX, drawY, drawW, drawH };
  }

  function renderFrame() {
    if (!hasFrame || !frameBufferCtx) return;
    if (bufferedFrameMeta) {
      if (bufferedFrameMeta.width > 0) frameW = bufferedFrameMeta.width;
      if (bufferedFrameMeta.height > 0) frameH = bufferedFrameMeta.height;
    }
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
    displayedView = { cssW, cssH, drawX, drawY, drawW, drawH, panX, panY, viewW, viewH, frameW, frameH };
    if (bufferedFrameMeta) displayedFrameMeta = bufferedFrameMeta;
  }

  function scheduleRender() {
    if (renderRafId !== undefined || disposed) return;
    renderRafId = requestAnimationFrame(() => {
      renderRafId = undefined;
      if (!disposed) renderFrame();
    });
  }

  function renderFrameNow() {
    if (renderRafId !== undefined) {
      cancelAnimationFrame(renderRafId);
      renderRafId = undefined;
    }
    if (!disposed && hasFrame) {
      renderFrame();
    }
  }

  function mapClientToChrome(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const view = displayedView;
    if (!view || view.drawW <= 0 || view.drawH <= 0) {
      const m = viewMetrics();
      if (m.drawW <= 0 || m.drawH <= 0) return { x: 0, y: 0 };
      const normX = clamp((clientX - rect.left - m.drawX) / m.drawW, 0, 1);
      const normY = clamp((clientY - rect.top - m.drawY) / m.drawH, 0, 1);
      return {
        x: clamp(Math.round(panX + normX * m.viewW), 0, frameW),
        y: clamp(Math.round(panY + normY * m.viewH), 0, frameH),
      };
    }
    const scaleX = view.cssW > 0 && rect.width > 0 ? rect.width / view.cssW : 1;
    const scaleY = view.cssH > 0 && rect.height > 0 ? rect.height / view.cssH : 1;
    const drawX = view.drawX * scaleX;
    const drawY = view.drawY * scaleY;
    const drawW = view.drawW * scaleX;
    const drawH = view.drawH * scaleY;
    if (drawW <= 0 || drawH <= 0) return { x: 0, y: 0 };
    const normX = clamp((clientX - rect.left - drawX) / drawW, 0, 1);
    const normY = clamp((clientY - rect.top - drawY) / drawH, 0, 1);
    return {
      x: clamp(Math.round(view.panX + normX * view.viewW), 0, view.frameW),
      y: clamp(Math.round(view.panY + normY * view.viewH), 0, view.frameH),
    };
  }

  async function decodeLatestBlob() {
    if (decoding || !pendingFrame) return;
    decoding = true;
    const frameItem = pendingFrame;
    pendingFrame = null;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(frameItem.blob);
      if (disposed || frameItem.wsGen !== wsGeneration) {
        return;
      }
      if (frameBufferCtx) {
        if (frameBuffer.width !== bitmap.width || frameBuffer.height !== bitmap.height) {
          frameBuffer.width = bitmap.width;
          frameBuffer.height = bitmap.height;
        }
        frameBufferCtx.drawImage(bitmap, 0, 0);
        if (frameItem.meta) bufferedFrameMeta = frameItem.meta;
        hasFrame = true;
        if (connectingLabel) connectingLabel.hidden = true;
        scheduleRender();
      }
      if (frameItem.meta && frameItem.meta.seq > 0) {
        sendWs({ type: 'frame_ack', seq: frameItem.meta.seq });
      }
    } catch {
      // ignore corrupt frame
    } finally {
      if (bitmap) bitmap.close();
      decoding = false;
      if (!disposed && pendingFrame) void decodeLatestBlob();
    }
  }

  function renderTabs(tabs) {
    if (!tabStrip || !Array.isArray(tabs)) return;
    tabStrip.textContent = '';
    if (tabs.length <= 1) {
      tabStrip.hidden = true;
      return;
    }
    tabStrip.hidden = false;
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cockpit-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', tab.activeForViewer ? 'true' : 'false');
      let label = 'Tab ' + String(i + 1);
      if (typeof tab.url === 'string' && tab.url) {
        try {
          label = new URL(tab.url).hostname.replace(/^www\./, '') || label;
        } catch {
          // keep fallback label
        }
      }
      btn.textContent = label;
      btn.addEventListener('click', () => {
        sendWs({ type: 'switch_tab', tabId: tab.tabId });
      });
      tabStrip.appendChild(btn);
    }
  }

  function renderDecision(decision) {
    if (!decisionBanner) return;
    if (!decision) {
      activeDecisionId = '';
      decisionBanner.hidden = true;
      return;
    }
    activeDecisionId = decision.id || '';
    const prompt = decision.prompt || {};
    if (decisionTitle) {
      decisionTitle.textContent =
        typeof prompt.title === 'string' && prompt.title ? prompt.title : 'Decision needed';
    }
    if (decisionSummary) {
      decisionSummary.textContent =
        typeof prompt.question === 'string' && prompt.question
          ? prompt.question
          : typeof prompt.summary === 'string'
            ? prompt.summary
            : '';
    }
    if (decisionOptionsEl) {
      decisionOptionsEl.textContent = '';
      const opts = Array.isArray(prompt.options) ? prompt.options : [];
      for (const opt of opts) {
        const label = typeof opt === 'string' ? opt : opt && typeof opt.label === 'string' ? opt.label : '';
        const value = typeof opt === 'string' ? opt : opt && typeof opt.value === 'string' ? opt.value : label;
        if (!label) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'button button-secondary';
        btn.textContent = label;
        btn.addEventListener('click', () => {
          void submitDecision(value, '');
        });
        decisionOptionsEl.appendChild(btn);
      }
    }
    decisionBanner.hidden = false;
  }

  async function submitDecision(choice, customText) {
    const submittedDecisionId = activeDecisionId;
    if (!submittedDecisionId) return;
    const res = await postJson('/decide', {
      decisionId: submittedDecisionId,
      epoch: controlEpoch,
      choice,
      ...(customText ? { customText } : {}),
    });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed decision status.');
      return;
    }
    if (res.ok) {
      if (activeDecisionId === submittedDecisionId) {
        renderDecision(null);
      }
      showToast('Decision sent.');
    } else {
      showToast((res.data && res.data.error) || 'Could not record that decision.');
    }
  }

  function scheduleStatusPoll(delayMs) {
    stopStatusPoll();
    if (disposed || recoveryStopped || isTerminalController()) return;
    statusPollActive = true;
    const scheduledPollGen = statusPollGeneration;
    statusPollTimer = setTimeout(async () => {
      statusPollTimer = undefined;
      if (disposed || !statusPollActive || scheduledPollGen !== statusPollGeneration) return;
      const { stale, data, status } = await refreshStatusFromServer();
      if (disposed || !statusPollActive || scheduledPollGen !== statusPollGeneration) return;
      if (!stale && (status === 401 || status === 403 || status === 404)) {
        enterSessionUnavailableState(status);
        return;
      }
      if (recoveryStopped || isTerminalController()) {
        stopStatusPoll();
        return;
      }
      if (data && data.live === true) {
        noLiveTab = false;
        statusPollDelayMs = 2000;
        updateModeChrome();
        connect(role);
        return;
      }
      statusPollDelayMs = Math.min(15000, Math.round(statusPollDelayMs * 1.8));
      scheduleStatusPoll(statusPollDelayMs);
    }, delayMs);
  }

  function enterSessionUnavailableState(status) {
    unavailableStatus = status;
    noLiveTab = false;
    recoveryStopped = true;
    stopStatusPoll();
    invalidateStatusReads();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (connectingLabel) connectingLabel.hidden = true;
    if (frame) frame.dataset.connection = 'ended';
    if (statusBanner) statusBanner.hidden = true;
    updateModeChrome();
  }

  function enterNoLiveTabState() {
    unavailableStatus = 0;
    noLiveTab = true;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (connectingLabel) connectingLabel.hidden = true;
    if (frame) frame.dataset.connection = 'ended';
    if (statusBanner) statusBanner.hidden = true;
    updateModeChrome();
    if (!recoveryStopped && !isTerminalController() && !statusPollActive) {
      scheduleStatusPoll(statusPollDelayMs);
    }
  }

  function markLiveSignal() {
    reconnectAttempt = 0;
    unavailableStatus = 0;
    noLiveTab = false;
    statusPollDelayMs = 2000;
    recoveryStopped = false;
    stopStatusPoll();
    invalidateStatusReads();
    if (frame) frame.dataset.connection = 'live';
    if (statusBanner) statusBanner.hidden = true;
  }

  function connect(requestedMode) {
    if (disposed) return;
    unavailableStatus = 0;
    recoveryStopped = false;
    stopStatusPoll();
    invalidateStatusReads();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (currentWs) {
      try {
        currentWs.close(1000, 'Switching mode');
      } catch {
        // ignore
      }
    }
    const gen = ++wsGeneration;
    incomingFrameMeta = null;
    pendingFrame = null;
    const modeQuery = requestedMode === 'control' ? '?mode=control' : '?mode=watch';
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host + wsBase + modeQuery);
    ws.binaryType = 'blob';
    currentWs = ws;

    ws.addEventListener('open', () => {
      if (disposed || currentWs !== ws || gen !== wsGeneration) return;
      incomingFrameMeta = null;
      pendingFrame = null;
    });

    ws.addEventListener('message', (event) => {
      if (disposed || currentWs !== ws || gen !== wsGeneration) return;
      if (event.data instanceof Blob) {
        const meta = incomingFrameMeta;
        incomingFrameMeta = null;
        pendingFrame = { blob: event.data, meta, wsGen: gen };
        void decodeLatestBlob();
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

      switch (msg.type) {
        case 'frame_meta':
          markLiveSignal();
          incomingFrameMeta = {
            seq: typeof msg.seq === 'number' ? msg.seq : 0,
            capturedAtMs: typeof msg.capturedAtMs === 'number' ? msg.capturedAtMs : 0,
            width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : frameW,
            height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : frameH,
          };
          break;
        case 'errand_state':
          invalidateStatusReads();
          if (typeof msg.controller === 'string') controller = msg.controller;
          if (typeof msg.controlEpoch === 'number') controlEpoch = msg.controlEpoch;
          if (typeof msg.role === 'string') role = msg.role === 'control' ? 'control' : 'watch';
          pausedForPrivacy = Boolean(msg.pausedForPrivacy);
          if (controller !== 'principal_claiming') pendingPaymentAmount = '';
          syncPendingPaymentModal();
          if (isTerminalController()) {
            recoveryStopped = true;
            stopStatusPoll();
            if (reconnectTimer !== undefined) {
              clearTimeout(reconnectTimer);
              reconnectTimer = undefined;
            }
            updateModeChrome();
          } else if (msg.live === false) {
            enterNoLiveTabState();
          } else {
            markLiveSignal();
            updateModeChrome();
          }
          break;
        case 'state':
          markLiveSignal();
          if (hostEl && typeof msg.host === 'string') hostEl.textContent = msg.host;
          if (pathEl && typeof msg.path === 'string') pathEl.textContent = msg.path;
          if (typeof msg.url === 'string') currentUrl = msg.url;
          for (const btn of backBtns) {
            if (btn instanceof HTMLButtonElement) btn.disabled = !msg.canGoBack;
          }
          if (Array.isArray(msg.tabs)) renderTabs(msg.tabs);
          break;
        case 'mask':
          secretMasked = Boolean(msg.masked);
          updateModeChrome();
          break;
        case 'decision':
          renderDecision(msg.decision);
          break;
        case 'decision_cleared':
          renderDecision(null);
          break;
        case 'modal':
          handleModalEvent(msg.modal);
          break;
        case 'select_overlay':
          openSelectOverlay(msg);
          break;
        case 'toast':
          if (msg.code === 'watch_only' || msg.code === 'dialog_record_failed') {
            setDialogSubmitting(false);
          }
          if (typeof msg.message === 'string') showToast(msg.message);
          break;
        case 'replaced':
          statusGeneration += 1;
          role = 'watch';
          pausedForPrivacy = true;
          setDialogSubmitting(false);
          updateModeChrome();
          break;
        case 'ended':
          recoveryStopped = true;
          stopStatusPoll();
          invalidateStatusReads();
          if (reconnectTimer !== undefined) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
          }
          controller = msg.status === 'cancelled' ? 'cancelled' : 'completed';
          pendingPaymentAmount = '';
          setDialogSubmitting(false);
          syncPendingPaymentModal();
          updateModeChrome();
          break;
      }
    });

    ws.addEventListener('close', (ev) => {
      if (disposed || currentWs !== ws || gen !== wsGeneration) return;
      currentWs = undefined;
      incomingFrameMeta = null;
      pendingFrame = null;
      setDialogSubmitting(false);
      if (ev.code === 4401) {
        enterSessionUnavailableState(401);
        return;
      }
      if (recoveryStopped || isTerminalController()) {
        recoveryStopped = true;
        stopStatusPoll();
        invalidateStatusReads();
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        return;
      }
      if (ev.code === 4410) {
        void (async () => {
          const { stale, data, status } = await refreshStatusFromServer();
          if (disposed || recoveryStopped || isTerminalController() || hasPendingRecoveryOrSocket()) return;
          if (stale) {
            if (!statusPollActive) scheduleStatusPoll(statusPollDelayMs);
            return;
          }
          if (status === 401 || status === 403 || status === 404) {
            enterSessionUnavailableState(status);
            return;
          }
          if (!data || data.live !== true) {
            enterNoLiveTabState();
          }
        })();
        return;
      }
      if (ev.code === 4404 || noLiveTab) {
        enterNoLiveTabState();
        return;
      }
      if (frame) frame.dataset.connection = 'reconnecting';
      if (statusBanner && statusBannerText) {
        statusBannerText.textContent = 'Reconnecting…';
        statusBanner.hidden = false;
      }
      reconnectAttempt += 1;
      const delay = Math.min(15000, 600 * Math.pow(2, Math.min(reconnectAttempt - 1, 5)));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (disposed || recoveryStopped || isTerminalController()) return;
        connect('watch');
      }, delay);
    });
  }

  function setDialogSubmitting(submitting) {
    if (dialogAcceptBtn instanceof HTMLButtonElement) dialogAcceptBtn.disabled = submitting;
    if (dialogDismissBtn instanceof HTMLButtonElement) dialogDismissBtn.disabled = submitting;
    if (dialogPromptInput instanceof HTMLInputElement) dialogPromptInput.disabled = submitting;
  }

  function handleModalEvent(modal) {
    setDialogSubmitting(false);
    if (!modal) {
      if (dialogModal) dialogModal.dataset.modalId = '';
      if (fileModal) fileModal.dataset.modalId = '';
      closeModal(dialogModal);
      closeModal(fileModal);
      return;
    }
    const nextId = modal.id || '';
    if (modal.kind === 'dialog') {
      if (fileModal) {
        fileModal.dataset.modalId = '';
        closeModal(fileModal);
      }
      const sameOpenDialog = Boolean(dialogModal && !dialogModal.hidden && dialogModal.dataset.modalId === nextId);
      if (dialogModal) dialogModal.dataset.modalId = nextId;
      if (dialogTitle) {
        dialogTitle.textContent =
          modal.dialogType === 'confirm'
            ? 'Website confirmation'
            : modal.dialogType === 'prompt'
              ? 'Website prompt'
              : 'Website alert';
      }
      if (dialogMessage) dialogMessage.textContent = modal.message || '';
      if (dialogPromptWrap) dialogPromptWrap.hidden = modal.dialogType !== 'prompt';
      if (!sameOpenDialog && dialogPromptInput instanceof HTMLInputElement) {
        dialogPromptInput.value = modal.defaultValue || '';
      }
      if (dialogDismissBtn) dialogDismissBtn.hidden = modal.dialogType === 'alert';
      if (sameOpenDialog) {
        const focusables = focusableInside(dialogModal);
        if (
          focusables.length > 0 &&
          focusables[0] instanceof HTMLElement &&
          !dialogModal.contains(document.activeElement)
        ) {
          focusables[0].focus();
        }
      } else {
        openModal(dialogModal);
      }
    } else if (modal.kind === 'filechooser') {
      if (dialogModal) {
        dialogModal.dataset.modalId = '';
        closeModal(dialogModal);
      }
      if (fileModal) fileModal.dataset.modalId = nextId;
      if (fileInput instanceof HTMLInputElement) {
        fileInput.multiple = Boolean(modal.isMultiple);
        fileInput.value = '';
      }
      openModal(fileModal);
    }
  }

  function openSelectOverlay(payload) {
    if (!selectModal || !selectList || !Array.isArray(payload.options)) return;
    activeSelectId = payload.selectId || '';
    activeSelectMultiple = Boolean(payload.multiple);
    selectList.textContent = '';
    for (const opt of payload.options) {
      const label = document.createElement('label');
      label.className = 'cockpit-select-option';
      const input = document.createElement('input');
      input.type = activeSelectMultiple ? 'checkbox' : 'radio';
      input.name = 'cockpit-select-choice';
      input.value = String(opt.index);
      input.checked = Boolean(opt.selected);
      input.disabled = Boolean(opt.disabled);
      const span = document.createElement('span');
      span.textContent = opt.group ? opt.group + ' — ' + opt.label : opt.label;
      label.appendChild(input);
      label.appendChild(span);
      if (!activeSelectMultiple) {
        input.addEventListener('change', () => {
          if (sendWs({ type: 'select_choose', selectId: activeSelectId, indices: [opt.index] })) {
            closeModal(selectModal);
          } else {
            showToast('Connection lost — selection was not sent.');
          }
        });
      }
      selectList.appendChild(label);
    }
    if (selectConfirmBtn) selectConfirmBtn.hidden = !activeSelectMultiple;
    openModal(selectModal);
  }

  function enterPrincipalControl(data) {
    statusGeneration += 1;
    if (typeof data.controlEpoch === 'number') controlEpoch = data.controlEpoch;
    pendingPaymentAmount = '';
    controller = 'principal';
    role = 'control';
    pausedForPrivacy = false;
    syncPendingPaymentModal();
    updateModeChrome();
    connect('control');
  }

  function syncFromErrorData(data) {
    if (!data || typeof data !== 'object') return;
    let changed = false;
    if (typeof data.controlEpoch === 'number') {
      controlEpoch = data.controlEpoch;
      changed = true;
    }
    if (typeof data.controller === 'string') {
      controller = data.controller;
      if (controller !== 'principal') role = 'watch';
      changed = true;
    }
    if (changed) {
      invalidateStatusReads();
      if (isTerminalController()) {
        recoveryStopped = true;
        stopStatusPoll();
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      }
      syncPendingPaymentModal();
      updateModeChrome();
    }
  }

  async function requestClaim() {
    const res = await postJson('/claim', { epoch: controlEpoch });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed session status.');
      return;
    }
    if (!res.ok) {
      syncFromErrorData(res.data);
      showToast((res.data && res.data.error) || 'Could not take control right now.');
      return;
    }
    if (res.data.status === 'confirm_cancel_payment') {
      statusGeneration += 1;
      if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
      controller = 'principal_claiming';
      pendingPaymentAmount = res.data.amountLabel || 'pending';
      updateModeChrome();
      openPendingPaymentModal(pendingPaymentAmount);
      return;
    }
    if (res.data.status === 'claimed') {
      enterPrincipalControl(res.data);
    }
  }

  async function requestAbortClaim() {
    const res = await postJson('/claim-abort', { epoch: controlEpoch });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed session status.');
      return;
    }
    closeModal(paymentModal);
    if (res.ok) {
      statusGeneration += 1;
      pendingPaymentAmount = '';
      if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
      if (typeof res.data.controller === 'string') controller = res.data.controller;
      updateModeChrome();
    } else {
      syncFromErrorData(res.data);
      showToast((res.data && res.data.error) || 'Could not cancel pending takeover.');
    }
  }

  async function requestResume() {
    const res = await postJson('/resume', { epoch: controlEpoch });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed session status.');
      return;
    }
    if (res.ok && res.data.ok) {
      enterPrincipalControl(res.data);
    } else {
      syncFromErrorData(res.data);
      showToast((res.data && res.data.error) || 'Could not resume control.');
    }
  }

  async function requestClaimDevice() {
    const res = await postJson('/claim-device', { epoch: controlEpoch });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed session status.');
      return;
    }
    if (res.ok && res.data.ok) {
      enterPrincipalControl(res.data);
    } else {
      syncFromErrorData(res.data);
      showToast((res.data && res.data.error) || 'Could not move control to this device.');
    }
  }

  async function requestHandback(mode) {
    const res = await postJson('/handback', { epoch: controlEpoch, mode });
    if (res.networkError) {
      await refreshStatusFromServer();
      showToast('Connection lost — refreshed session status.');
      return;
    }
    if (!res.ok || !res.data.ok) {
      syncFromErrorData(res.data);
      showToast((res.data && res.data.error) || 'Could not update session.');
      return;
    }
    closeModal(actionsSheet);
    closeModal(finishConfirmModal);
    if (mode === 'continue') {
      statusGeneration += 1;
      role = 'watch';
      controller = 'reconciling';
      if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
      updateModeChrome();
      connect('watch');
      showToast('Handed back. Checking what changed…');
    } else {
      location.reload();
    }
  }

  if (primaryActionBtn) {
    primaryActionBtn.addEventListener('click', () => {
      const action = primaryActionBtn.dataset.action;
      if (action === 'claim') void requestClaim();
      else if (action === 'review-payment') openPendingPaymentModal(pendingPaymentAmount);
      else if (action === 'abort-claim') void requestAbortClaim();
      else if (action === 'resume') void requestResume();
      else if (action === 'claim-device') void requestClaimDevice();
      else if (action === 'continue') void requestHandback('continue');
    });
  }

  if (overlayAction) {
    overlayAction.addEventListener('click', () => {
      if (overlayActionKind === 'claim-device') void requestClaimDevice();
      else if (overlayActionKind === 'resume') void requestResume();
      else if (overlayActionKind === 'reload') location.reload();
      else if (overlayActionKind === 'check-status') {
        recoveryStopped = false;
        statusPollDelayMs = 2000;
        scheduleStatusPoll(0);
      }
    });
  }

  if (paymentCancelConfirmBtn) {
    paymentCancelConfirmBtn.addEventListener('click', async () => {
      const res = await postJson('/claim-confirm', { epoch: controlEpoch });
      if (res.networkError) {
        await refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (res.ok && res.data.status === 'claimed') {
        pendingPaymentAmount = '';
        closeModal(paymentModal);
        enterPrincipalControl(res.data);
      } else {
        syncFromErrorData(res.data);
        if (controller !== 'principal_claiming') closeModal(paymentModal);
        showToast((res.data && res.data.error) || 'Could not cancel Link payment.');
      }
    });
  }

  if (paymentKeepBtn) {
    paymentKeepBtn.addEventListener('click', () => {
      void requestAbortClaim();
    });
  }

  for (const btn of actionsToggleBtns) {
    if (actionsSheet) {
      btn.addEventListener('click', () => openModal(actionsSheet, btn));
    }
  }
  if (actionsCloseBtn && actionsSheet) {
    actionsCloseBtn.addEventListener('click', () => closeModal(actionsSheet));
  }
  if (finishedBtn && finishConfirmModal) {
    finishedBtn.addEventListener('click', () => {
      const sheetOpener = actionsSheet ? modalOpeners.get(actionsSheet) : null;
      closeModal(actionsSheet, false);
      openModal(finishConfirmModal, sheetOpener);
    });
  }
  if (finishConfirmBtn) {
    finishConfirmBtn.addEventListener('click', () => void requestHandback('finished'));
  }
  if (finishBackBtn) {
    finishBackBtn.addEventListener('click', () => closeModal(finishConfirmModal));
  }
  if (keepPausedBtn) {
    keepPausedBtn.addEventListener('click', () => void requestHandback('keep_paused'));
  }
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => void requestHandback('cancel'));
  }
  if (openPrincipalBtn) {
    openPrincipalBtn.addEventListener('click', async () => {
      const res = await postJson('/open-principal', { url: currentUrl });
      if (res.networkError) {
        await refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (res.ok && typeof res.data.href === 'string') {
        location.assign(res.data.href);
      } else {
        showToast((res.data && res.data.error) || 'Could not open a new Principal errand.');
      }
    });
  }

  if (decisionOptionsEl) {
    decisionOptionsEl.addEventListener('click', (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest('[data-decision-value]') : null;
      if (!target) return;
      const val = target.getAttribute('data-decision-value');
      if (val) void submitDecision(val, '');
    });
  }

  if (decisionForm && decisionCustomInput instanceof HTMLInputElement) {
    decisionForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const custom = decisionCustomInput.value.trim();
      if (!custom) return;
      decisionCustomInput.value = '';
      void submitDecision('custom', custom);
    });
  }

  if (dialogAcceptBtn) {
    dialogAcceptBtn.addEventListener('click', () => {
      const modalId = dialogModal?.dataset.modalId || '';
      if (!modalId || (dialogAcceptBtn instanceof HTMLButtonElement && dialogAcceptBtn.disabled)) return;
      const promptText = dialogPromptInput instanceof HTMLInputElement ? dialogPromptInput.value : undefined;
      if (
        sendWs({
          type: 'modal_dialog_reply',
          id: modalId,
          accept: true,
          ...(promptText !== undefined ? { promptText } : {}),
        })
      ) {
        setDialogSubmitting(true);
      } else {
        showToast('Connection lost — response was not sent.');
      }
    });
  }
  if (dialogDismissBtn) {
    dialogDismissBtn.addEventListener('click', () => {
      const modalId = dialogModal?.dataset.modalId || '';
      if (!modalId || (dialogDismissBtn instanceof HTMLButtonElement && dialogDismissBtn.disabled)) return;
      if (sendWs({ type: 'modal_dialog_reply', id: modalId, accept: false })) {
        setDialogSubmitting(true);
      } else {
        showToast('Connection lost — response was not sent.');
      }
    });
  }

  if (fileForm && fileInput instanceof HTMLInputElement) {
    fileForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const modalId = fileModal?.dataset.modalId || '';
      if (!modalId || !fileInput.files || fileInput.files.length === 0) return;
      const formData = new FormData();
      formData.append('modalId', modalId);
      formData.append('epoch', String(controlEpoch));
      for (const file of fileInput.files) {
        formData.append('file', file, file.name);
      }
      try {
        const res = await fetch(basePath + '/filechooser', {
          method: 'POST',
          credentials: 'same-origin',
          body: formData,
        });
        if (res.ok) {
          if (fileModal && fileModal.dataset.modalId === modalId) {
            fileModal.dataset.modalId = '';
            closeModal(fileModal);
          }
          showToast('File selected.');
        } else {
          showToast('Could not upload file (check 25 MB limit).');
        }
      } catch {
        await refreshStatusFromServer();
        showToast('Upload failed due to a network error. Please try again.');
      }
    });
  }
  if (fileCancelBtn) {
    fileCancelBtn.addEventListener('click', () => {
      const modalId = fileModal?.dataset.modalId || '';
      if (!modalId || sendWs({ type: 'modal_filechooser_cancel', id: modalId })) {
        if (fileModal) fileModal.dataset.modalId = '';
        closeModal(fileModal);
      } else {
        showToast('Connection lost — could not cancel file chooser.');
      }
    });
  }

  if (selectConfirmBtn && selectList) {
    selectConfirmBtn.addEventListener('click', () => {
      const checked = [...selectList.querySelectorAll('input:checked')].map((el) => Number(el.value));
      if (sendWs({ type: 'select_choose', selectId: activeSelectId, indices: checked })) {
        closeModal(selectModal);
      } else {
        showToast('Connection lost — selection was not sent.');
      }
    });
  }
  if (selectCancelBtn) {
    selectCancelBtn.addEventListener('click', () => closeModal(selectModal));
  }

  // Pointer & pinch/pan over fixed 1280x800 viewport.
  canvas.addEventListener('pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size >= 2) {
      pendingTouch = null;
      twoFingerActive = true;
      pinchSuppressUntilZero = true;
      const pts = [...activePointers.values()];
      pinchMidX = (pts[0].x + pts[1].x) / 2;
      pinchMidY = (pts[0].y + pts[1].y) / 2;
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      return;
    }
    if (pinchSuppressUntilZero) return;
    if (panMode || role !== 'control') {
      panningPointerId = event.pointerId;
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      return;
    }
    if (!displayedFrameMeta) return;
    const coords = mapClientToChrome(event.clientX, event.clientY);
    const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
    const clickCount = event.detail >= 3 ? 3 : event.detail === 2 ? 2 : 1;
    if (event.pointerType === 'touch') {
      pendingTouch = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        coords,
        button,
        clickCount,
        frameSeq: displayedFrameMeta.seq,
        frameCapturedAtMs: displayedFrameMeta.capturedAtMs,
      };
      return;
    }
    primaryPointerId = event.pointerId;
    sendWs({
      type: 'pointerdown',
      x: coords.x,
      y: coords.y,
      button,
      clickCount,
      frameSeq: displayedFrameMeta.seq,
      frameCapturedAtMs: displayedFrameMeta.capturedAtMs,
    });
  });

  canvas.addEventListener('pointermove', (event) => {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (twoFingerActive && activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      if (lastPinchDist > 10 && dist > 10) {
        zoomMode = 'custom';
        customScale = clamp(customScale * (dist / lastPinchDist), 1, 3.5);
        lastPinchDist = dist;
      }
      const { drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
      if (drawW > 0 && drawH > 0) {
        panX = clamp(panX - ((midX - pinchMidX) / drawW) * viewW, 0, maxPanX);
        panY = clamp(panY - ((midY - pinchMidY) / drawH) * viewH, 0, maxPanY);
      }
      pinchMidX = midX;
      pinchMidY = midY;
      scheduleRender();
      return;
    }
    if (pinchSuppressUntilZero) return;
    if (panningPointerId === event.pointerId) {
      const { drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
      if (drawW > 0 && drawH > 0) {
        panX = clamp(panX - ((event.clientX - lastPanClientX) / drawW) * viewW, 0, maxPanX);
        panY = clamp(panY - ((event.clientY - lastPanClientY) / drawH) * viewH, 0, maxPanY);
      }
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      scheduleRender();
      return;
    }
    if (pendingTouch && pendingTouch.pointerId === event.pointerId) {
      const movedDist = Math.hypot(event.clientX - pendingTouch.clientX, event.clientY - pendingTouch.clientY);
      if (movedDist >= TOUCH_DRAG_THRESHOLD_PX) {
        const touch = pendingTouch;
        pendingTouch = null;
        if (role === 'control') {
          primaryPointerId = touch.pointerId;
          sendWs({
            type: 'pointerdown',
            x: touch.coords.x,
            y: touch.coords.y,
            button: touch.button,
            clickCount: touch.clickCount,
            frameSeq: touch.frameSeq,
            frameCapturedAtMs: touch.frameCapturedAtMs,
          });
          const coords = mapClientToChrome(event.clientX, event.clientY);
          sendWs({ type: 'pointermove', x: coords.x, y: coords.y });
        }
      }
      return;
    }
    if (role !== 'control') return;
    const coords = mapClientToChrome(event.clientX, event.clientY);
    sendWs({ type: 'pointermove', x: coords.x, y: coords.y });
  });

  function finishPointer(event) {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) twoFingerActive = false;
    if (panningPointerId === event.pointerId) panningPointerId = undefined;
    if (pendingTouch && pendingTouch.pointerId === event.pointerId) {
      const touch = pendingTouch;
      pendingTouch = null;
      if (event.type === 'pointerup' && !pinchSuppressUntilZero && role === 'control') {
        sendWs({
          type: 'pointerdown',
          x: touch.coords.x,
          y: touch.coords.y,
          button: touch.button,
          clickCount: touch.clickCount,
          frameSeq: touch.frameSeq,
          frameCapturedAtMs: touch.frameCapturedAtMs,
        });
        const upCoords = mapClientToChrome(event.clientX, event.clientY);
        sendWs({ type: 'pointerup', x: upCoords.x, y: upCoords.y, button: touch.button, clickCount: 1 });
      }
    }
    if (primaryPointerId === event.pointerId) {
      primaryPointerId = undefined;
      if (role === 'control') {
        const coords = mapClientToChrome(event.clientX, event.clientY);
        const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
        sendWs({ type: 'pointerup', x: coords.x, y: coords.y, button, clickCount: 1 });
      }
    }
    if (activePointers.size === 0) {
      pinchSuppressUntilZero = false;
    }
  }
  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);

  canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      if (role !== 'control') return;
      const coords = mapClientToChrome(event.clientX, event.clientY);
      sendWs({ type: 'wheel', x: coords.x, y: coords.y, deltaX: event.deltaX, deltaY: event.deltaY });
    },
    { passive: false },
  );

  canvas.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && event.shiftKey) {
      event.preventDefault();
      if (primaryActionBtn instanceof HTMLElement) {
        primaryActionBtn.focus();
        if (typeof kit !== 'undefined' && typeof kit.announce === 'function') {
          kit.announce('Moved focus to ' + (primaryActionBtn.textContent || 'primary action') + '.');
        }
      }
      return;
    }
    if (role !== 'control') return;
    if (event.metaKey || event.ctrlKey) {
      const lower = event.key.toLowerCase();
      if (lower === 'a') {
        event.preventDefault();
        sendWs({ type: 'command', name: 'selectAll' });
        return;
      }
      if (lower === 'z') {
        event.preventDefault();
        sendWs({ type: 'command', name: event.shiftKey ? 'redo' : 'undo' });
        return;
      }
    }
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
    event.preventDefault();
    sendWs({ type: 'key', key: event.key, action: 'press', modifiers });
  });

  if (textForm && textInput instanceof HTMLTextAreaElement) {
    textForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const val = textInput.value;
      if (!val) return;
      if (sendWs({ type: 'text', text: val })) {
        textInput.value = '';
      } else {
        showToast('Connection lost — text was not sent.');
      }
    });
  }

  for (const btn of specialButtons) {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-special-key');
      if (key) sendWs({ type: 'key', key, action: 'press', modifiers: 0 });
    });
  }
  for (const btn of commandButtons) {
    btn.addEventListener('click', () => {
      const name = btn.getAttribute('data-edit-command');
      if (name) sendWs({ type: 'command', name });
    });
  }
  for (const btn of keysToggles) {
    btn.addEventListener('click', () => {
      if (!inputDock) return;
      const open = inputDock.hidden;
      inputDock.hidden = !open;
      for (const toggle of keysToggles) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open && textInput instanceof HTMLTextAreaElement) textInput.focus();
    });
  }
  if (keysCloseBtn && inputDock) {
    keysCloseBtn.addEventListener('click', () => {
      inputDock.hidden = true;
      for (const toggle of keysToggles) toggle.setAttribute('aria-expanded', 'false');
      canvas.focus();
    });
  }
  for (const btn of backBtns) {
    btn.addEventListener('click', () => {
      if (actionsSheet && !actionsSheet.hidden && actionsSheet.contains(btn)) closeModal(actionsSheet);
      sendWs({ type: 'back' });
    });
  }
  for (const btn of reloadBtns) {
    btn.addEventListener('click', () => {
      if (actionsSheet && !actionsSheet.hidden && actionsSheet.contains(btn)) closeModal(actionsSheet);
      sendWs({ type: 'reload' });
    });
  }
  if (zoomPill) {
    zoomPill.addEventListener('click', () => {
      zoomMode = 'fit';
      customScale = 1;
      panX = 0;
      panY = 0;
      renderFrameNow();
    });
  }
  for (const btn of zoomButtons) {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-zoom') || 'fit';
      zoomMode = next;
      customScale = next === '2' ? 2 : 1;
      for (const z of zoomButtons) z.setAttribute('aria-pressed', z === btn ? 'true' : 'false');
      if (panToggle) panToggle.hidden = next === 'fit';
      renderFrameNow();
    });
  }
  if (panToggle) {
    panToggle.addEventListener('click', () => {
      panMode = !panMode;
      panToggle.setAttribute('aria-pressed', panMode ? 'true' : 'false');
      canvas.dataset.panMode = panMode ? 'true' : 'false';
    });
  }
  for (const btn of fullscreenToggles) {
    btn.addEventListener('click', () => {
      if (!frame) return;
      const next = frame.dataset.fullscreen !== 'true';
      frame.dataset.fullscreen = next ? 'true' : 'false';
      for (const t of fullscreenToggles) t.setAttribute('aria-pressed', next ? 'true' : 'false');
    });
  }

  window.addEventListener('pagehide', () => {
    disposed = true;
    wsGeneration += 1;
    recoveryStopped = true;
    stopStatusPoll();
    invalidateStatusReads();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (currentWs) currentWs.close(1000, 'Page closed');
  });

  updateModeChrome();
  syncPendingPaymentModal();
  connect(role);
`;
