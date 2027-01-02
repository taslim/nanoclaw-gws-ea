/**
 * Client-side script for the principal browser errand cockpit (`/browser/<errandId>`).
 * Runs inside the page kit's nonced script scope (`pageScript`) with zero runtime string interpolation:
 * configuration enters via escaped `data-*` attributes and dynamic updates write strictly via `.textContent`.
 */
export const ERRAND_COCKPIT_SCRIPT = String.raw`
  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const on = (el, ev, fn, opts) => { if (el) el.addEventListener(ev, fn, opts); };
  const root = $('cockpit-root');
  if (!root) return;

  const frame = $('takeover-frame'), stage = $('takeover-stage'), canvas = $('takeover-canvas');
  const hostEl = $('takeover-host'), pathEl = $('takeover-path');
  const statusBanner = $('takeover-status-banner'), statusBannerText = $('takeover-status-banner-text');
  const connectingLabel = $('takeover-connecting-label'), toastEl = $('takeover-toast');
  const pressRing = $('takeover-press');
  const overlay = $('takeover-overlay'), overlayTitle = $('takeover-overlay-title');
  const overlayMessage = $('takeover-overlay-message'), overlayAction = $('takeover-overlay-action');
  const backBtns = $$('#takeover-back, [data-mobile-back]'), reloadBtns = $$('#takeover-reload, [data-mobile-reload]');
  const panToggle = $('takeover-pan-toggle'), zoomPill = $('takeover-zoom-pill');
  const inputDock = $('takeover-input-dock'), keysCloseBtn = $('takeover-keys-close');
  const textForm = $('takeover-text-form'), textInput = $('takeover-text-input');
  const keysToggles = $$('[data-keys-toggle]'), fullscreenToggles = $$('[data-fullscreen-toggle]');
  const specialButtons = $$('[data-special-key]'), commandButtons = $$('[data-edit-command]'), zoomButtons = $$('button[data-zoom]');

  const primaryActionBtn = $('cockpit-primary-action');
  const actionsToggleBtns = $$('[data-actions-toggle]');
  const actionsSheet = $('cockpit-actions-sheet'), actionsCloseBtn = $('cockpit-actions-close');
  const finishedBtn = $('cockpit-finished-btn'), keepPausedBtn = $('cockpit-keep-paused-btn');
  const cancelBtn = $('cockpit-cancel-btn'), openPrincipalBtn = $('cockpit-open-principal-btn');
  const modeBadge = $('cockpit-mode-badge'), tabStrip = $('cockpit-tab-strip');
  const decisionBanner = $('cockpit-decision-banner'), decisionTitle = $('cockpit-decision-title');
  const decisionSummary = $('cockpit-decision-summary'), decisionOptionsEl = $('cockpit-decision-options');
  const decisionForm = $('cockpit-decision-form'), decisionCustomInput = $('cockpit-decision-custom');
  const paymentModal = $('cockpit-payment-modal'), paymentMessage = $('cockpit-payment-message');
  const paymentCancelConfirmBtn = $('cockpit-payment-cancel-confirm'), paymentKeepBtn = $('cockpit-payment-keep');
  const dialogModal = $('cockpit-dialog-modal'), dialogTitle = $('cockpit-dialog-title');
  const dialogMessage = $('cockpit-dialog-message'), dialogPromptWrap = $('cockpit-dialog-prompt-wrap');
  const dialogPromptInput = $('cockpit-dialog-prompt-input'), dialogAcceptBtn = $('cockpit-dialog-accept');
  const dialogDismissBtn = $('cockpit-dialog-dismiss');
  const fileModal = $('cockpit-file-modal'), fileForm = $('cockpit-file-form');
  const fileInput = $('cockpit-file-input'), fileCancelBtn = $('cockpit-file-cancel');
  const selectModal = $('cockpit-select-modal'), selectList = $('cockpit-select-list');
  const selectConfirmBtn = $('cockpit-select-confirm'), selectCancelBtn = $('cockpit-select-cancel');
  const handbackModal = $('cockpit-handback-modal');
  const checkSubmissionBtn = $('cockpit-handback-check'), noSubmissionBtn = $('cockpit-handback-no');
  let handbackPrompt = null;
  const finishConfirmModal = $('cockpit-finish-modal'), finishConfirmBtn = $('cockpit-finish-confirm');
  const finishBackBtn = $('cockpit-finish-back');

  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  const errandId = root.dataset.errandId || '', wsBase = root.dataset.wsPath || '';
  const basePath = '/browser/' + encodeURIComponent(errandId);
  if (!errandId || !wsBase) return;

  let controller = root.dataset.controller || 'agent';
  let holdDeadline = '';
  let controlEpoch = Number(root.dataset.controlEpoch || '1') || 1;
  let role = root.dataset.initialRole === 'control' ? 'control' : 'watch';
  let viewerId = '';
  let imageGeneration = 0;
  let lastAcknowledged = 0;
  let pausedForPrivacy = root.dataset.privateMode === 'true';
  let secretMasked = false;
  let noLiveTab = false;
  let unavailableStatus = 0;
  let pendingPaymentAmount = root.dataset.pendingPaymentAmount || '';
  let activeDecisionId = root.dataset.openDecisionId || '';
  const decisionExpiry = $('cockpit-decision-expiry');
  let decisionExpiryTimer;
  let currentUrl = '';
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
  let actionInFlight = false;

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
  const TOUCH_HOLD_MS = 300;
  const activePointers = new Map();
  let primaryPointerId;
  let primaryPointerButton = 'left';
  let panningPointerId;
  let pendingTouch = null;
  let dragHintShown = false;
  let pinchSuppressUntilZero = false;
  let lastPanClientX = 0;
  let lastPanClientY = 0;
  let pinch = null;

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const isZoomed = () => zoomMode === '1' || zoomMode === '2' || (zoomMode === 'custom' && customScale > 1.02);

  function showToast(message, tone = 'problem') {
    if (!toastEl || !message) return;
    toastEl.textContent = message;
    toastEl.dataset.tone = tone;
    toastEl.hidden = false;
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3600);
  }

  function sendWs(payload) {
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return false;
    try { currentWs.send(JSON.stringify(payload)); return true; } catch { return false; }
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

  function isOlderControlState(data) {
    return typeof data.controlEpoch === 'number' && data.controlEpoch < controlEpoch;
  }

  function showHoldDeadline(label) {
    holdDeadline = typeof label === 'string' ? label : '';
    if (keepPausedBtn) keepPausedBtn.textContent = holdDeadline ? 'Pause until ' + holdDeadline : 'Keep paused';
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
        body: JSON.stringify({ ...body, viewerId }),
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

  async function withActionLock(btn, fn) {
    if (actionInFlight) return;
    actionInFlight = true;
    const prevDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
    if (btn instanceof HTMLButtonElement) btn.disabled = true;
    try {
      await fn();
    } finally {
      actionInFlight = false;
      if (btn instanceof HTMLButtonElement && !prevDisabled) btn.disabled = false;
      updateModeChrome();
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
      if (isOlderControlState(data)) {
        return { stale: true, data: null, status: res.status };
      }
      showHoldDeadline(data.holdExpiresLabel);
      if (typeof data.controller === 'string') controller = data.controller;
      if (typeof data.controlEpoch === 'number') controlEpoch = data.controlEpoch;
      if (controller !== 'principal') setViewerRole('watch');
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
      if (controller === 'principal_interrupted' && noLiveTab) {
        recoveryStopped = true;
        stopStatusPoll();
        location.reload();
      } else if (isTerminalController()) {
        recoveryStopped = true;
        stopStatusPoll();
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      } else if (data.live === true && !recoveryStopped && (statusPollActive || !hasPendingRecoveryOrSocket())) {
        statusPollDelayMs = 2000;
        connect();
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
    return [...container.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.hidden && el.offsetParent !== null);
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

  function pendingWebsiteModal() {
    if (role !== 'control' || isTerminalController() || pausedForPrivacy) return null;
    if (dialogModal && dialogModal.dataset.modalId) return dialogModal;
    if (fileModal && fileModal.dataset.modalId) return fileModal;
    return null;
  }

  function openModal(el, opener) {
    if (!el) return;
    const trigger =
      opener === null
        ? null
        : opener instanceof HTMLElement
          ? opener
          : document.activeElement instanceof HTMLElement && !el.contains(document.activeElement)
            ? document.activeElement
            : null;
    if (activeFocusTrapEl && activeFocusTrapEl !== el) closeModal(activeFocusTrapEl, false);
    if (trigger) modalOpeners.set(el, trigger);
    el.hidden = false;
    activeFocusTrapEl = el;
    const focusables = focusableInside(el);
    if (focusables[0] instanceof HTMLElement) focusables[0].focus();
  }

  function closeModal(el, restoreFocus = true) {
    if (!el) return;
    const opener = modalOpeners.get(el);
    modalOpeners.delete(el);
    el.hidden = true;
    if (el === selectModal) activeSelectId = '';
    if (el === handbackModal) handbackPrompt = null;
    if (activeFocusTrapEl === el) {
      activeFocusTrapEl = null;
      if (!restoreFocus) return;
      const pendingModal = pendingWebsiteModal();
      if (pendingModal && pendingModal !== el) {
        openModal(pendingModal, null);
        return;
      }
      if (isVisibleFocusable(opener)) {
        opener.focus();
      } else if (el === actionsSheet || el === finishConfirmModal || el === handbackModal || el === paymentModal) {
        const fallback = localFocusFallback();
        if (fallback) fallback.focus();
        else canvas.focus();
      } else {
        canvas.focus();
      }
    }
  }

  function clearViewerContent() {
    clearImage();
    handleModalEvent(null);
    closeModal(selectModal, false);
    closeModal(actionsSheet, false);
    closeModal(finishConfirmModal, false);
    closeModal(handbackModal, false);
    if (selectList) selectList.textContent = '';
    if (textInput) textInput.value = '';
    if (inputDock) inputDock.hidden = true;
    for (const toggle of keysToggles) toggle.setAttribute('aria-expanded', 'false');
    currentUrl = '';
    if (hostEl) hostEl.textContent = '';
    if (pathEl) pathEl.textContent = '';
    if (openPrincipalBtn) openPrincipalBtn.disabled = true;
    renderTabs([]);
  }

  function setViewerRole(next, reset = false) {
    const previous = role;
    role = next;
    if (reset || (previous !== next && next !== 'control')) clearViewerContent();
  }

  document.addEventListener('keydown', (event) => {
    if (!activeFocusTrapEl || activeFocusTrapEl.hidden || event.key !== 'Tab') return;
    const focusables = focusableInside(activeFocusTrapEl);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      if (last instanceof HTMLElement) last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      if (first instanceof HTMLElement) first.focus();
    }
  });

  const BADGE_LABELS = {
    principal_claiming: 'Preparing takeover',
    principal_frozen: 'Control paused',
    principal_paused: 'Paused',
    awaiting_decision: 'Needs decision',
    reconciling: 'Checking changes',
  };

  function setOverlay(title, msg, actionLabel, kind) {
    if (!overlay || !overlayTitle || !overlayMessage || !overlayAction) return;
    overlayTitle.textContent = title;
    overlayMessage.textContent = msg;
    overlayAction.textContent = actionLabel || '';
    overlayAction.hidden = !actionLabel;
    overlayAction.disabled = actionInFlight || ((kind === 'resume' || kind === 'claim-device') && !viewerId);
    overlayActionKind = kind;
    overlay.hidden = false;
  }

  function livePageUrl(value) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
    try {
      new URL(value);
      return value;
    } catch {
      return '';
    }
  }

  function syncPrincipalButton() {
    if (openPrincipalBtn) openPrincipalBtn.disabled = !currentUrl || actionInFlight || !!unavailableStatus || noLiveTab;
  }

  function updateModeChrome() {
    syncPrincipalButton();
    const isControl = role === 'control' && controller === 'principal';
    const attaching = role === 'attaching';
    canvas.setAttribute('role', isControl ? 'application' : 'img');
    canvas.setAttribute(
      'aria-label',
      isControl
        ? 'Interactive browser session in your control. Press Shift+Escape to leave the browser canvas.'
        : 'Live read-only view of the browser session. Select Take control to interact. Press Shift+Escape to leave the browser canvas.',
    );
    if (frame) frame.dataset.role = isControl ? 'control' : 'watch';
    if (modeBadge) modeBadge.textContent = attaching ? 'Connecting control…' : isControl ? 'In your control' : (BADGE_LABELS[controller] || 'Watching live');
    if (primaryActionBtn) {
      if (attaching || (controller === 'principal_claiming' && actionInFlight && !pendingPaymentAmount)) {
        primaryActionBtn.textContent = attaching ? 'Connecting control…' : 'Waiting for the browser…';
        primaryActionBtn.disabled = true;
        primaryActionBtn.dataset.action = 'none';
      } else if (isControl) {
        primaryActionBtn.textContent = 'Hand back';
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
      if (unavailableStatus || noLiveTab || actionInFlight || !viewerId) primaryActionBtn.disabled = true;
    }

    if (controller === 'completed' || controller === 'cancelled') {
      setOverlay(
        controller === 'completed' ? 'Errand complete' : 'Errand cancelled',
        'Reload to view the errand summary.',
        'Reload page',
        'reload',
      );
    } else if (unavailableStatus) {
      const isNotFound = unavailableStatus === 404;
      setOverlay(
        isNotFound ? 'Session unavailable' : 'Access expired',
        isNotFound
          ? 'This browser session is no longer available. Reload or open it from the principal page.'
          : 'Your session access expired or was denied. Reload or open it from the principal page.',
        'Reload page',
        'reload',
      );
    } else if (noLiveTab) {
      setOverlay(
        'No live browser tab right now',
        'This errand does not have an open tab yet. Waiting for the browser to open…',
        'Check now',
        'check-status',
      );
    } else if (attaching) {
      setOverlay('Connecting control', 'Waiting for the first private view of this tab.', '', 'none');
    } else if (controller === 'principal_frozen' || controller === 'principal_paused') {
      setOverlay('Control paused', holdDeadline ? 'Your tab is still open. Resume before ' + holdDeadline + '.' : 'Your tab is still open. Resume when you are ready.', 'Resume control', 'resume');
    } else if (pausedForPrivacy) {
      setOverlay(
        'Paused for private control',
        'Another of your devices is currently driving this checkout privately.',
        'Take control on this device',
        'claim-device',
      );

    } else if (secretMasked && !isControl) {
      setOverlay(
        'Private field in progress',
        'Live video is temporarily shielded while a sensitive field is filled.',
        '',
        'none',
      );
    } else if (overlay) {
      overlay.hidden = true;
      overlayActionKind = 'none';
    }
  }

  function viewMetrics() {
    const zoomed = isZoomed();
    if (stage && stage.dataset.zoomed !== String(zoomed)) stage.dataset.zoomed = String(zoomed);
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width || frameW, cssH = rect.height || frameH;
    const fit = Math.min(cssW / frameW, cssH / frameH);
    const scale = !zoomed ? fit : zoomMode === 'custom' ? fit * customScale : Number(zoomMode);
    const viewW = Math.min(frameW, cssW / scale);
    const viewH = Math.min(frameH, cssH / scale);
    const drawW = viewW * scale, drawH = viewH * scale;
    const drawX = (cssW - drawW) / 2, drawY = (cssH - drawH) / 2;
    // Preserve source pixels in Fit. A CSS pixel is not necessarily a camera pixel or a Chrome coordinate.
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = zoomed ? Math.round(cssW * dpr) : frameBuffer.width;
    const targetH = zoomed ? Math.round(cssH * dpr) : frameBuffer.height;
    if (canvas.width !== targetW || canvas.height !== targetH) { canvas.width = targetW; canvas.height = targetH; }
    const maxPanX = Math.max(0, frameW - viewW), maxPanY = Math.max(0, frameH - viewH);
    panX = clamp(panX, 0, maxPanX);
    panY = clamp(panY, 0, maxPanY);
    if (zoomPill) {
      if (zoomPill.hidden === zoomed) zoomPill.hidden = !zoomed;
      if (zoomed) {
        const label = (zoomMode === 'custom' ? customScale : scale).toFixed(1) + '× · Reset';
        if (zoomPill.textContent !== label) zoomPill.textContent = label;
      }
    }
    return { rect, cssW, cssH, viewW, viewH, maxPanX, maxPanY, drawX, drawY, drawW, drawH };
  }

  function renderFrame() {
    if (!hasFrame || !frameBufferCtx) return;
    if (bufferedFrameMeta) {
      if (bufferedFrameMeta.width !== frameW || bufferedFrameMeta.height !== frameH) {
        if (bufferedFrameMeta.width > 0) frameW = bufferedFrameMeta.width;
        if (bufferedFrameMeta.height > 0) frameH = bufferedFrameMeta.height;
        canvas.style.setProperty('--tab-ratio', String(frameW / frameH));
      }
    }
    const { cssW, cssH, viewW, viewH, drawX, drawY, drawW, drawH } = viewMetrics();
    const scaleX = cssW > 0 ? canvas.width / cssW : 1, scaleY = cssH > 0 ? canvas.height / cssH : 1;
    const dx = Math.round(drawX * scaleX), dy = Math.round(drawY * scaleY);
    const dw = Math.round(drawW * scaleX), dh = Math.round(drawH * scaleY);
    if (dx > 0 || dy > 0 || dw < canvas.width || dh < canvas.height) {
      ctx.fillStyle = '#0e0e10';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    const sx = (panX / frameW) * frameBuffer.width;
    const sy = (panY / frameH) * frameBuffer.height;
    const sw = (viewW / frameW) * frameBuffer.width;
    const sh = (viewH / frameH) * frameBuffer.height;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(frameBuffer, sx, sy, sw, sh, dx, dy, dw, dh);
    displayedView = { cssW, cssH, drawX, drawY, drawW, drawH, panX, panY, viewW, viewH, frameW, frameH };
    if (bufferedFrameMeta) {
      displayedFrameMeta = bufferedFrameMeta;
      if (displayedFrameMeta.seq > lastAcknowledged) {
        lastAcknowledged = displayedFrameMeta.seq;
        sendWs({ type: 'frame_ack', seq: displayedFrameMeta.seq });
      }
    }
  }

  function scheduleRender() {
    if (renderRafId !== undefined || disposed) return;
    renderRafId = requestAnimationFrame(() => { renderRafId = undefined; if (!disposed) renderFrame(); });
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

  function mapClientToChrome(clientX, clientY, clip = false) {
    const rect = canvas.getBoundingClientRect();
    const view = displayedView;
    if (!view || !rect.width || !rect.height || !view.drawW || !view.drawH) return null;
    const x = ((clientX - rect.left) * view.cssW / rect.width - view.drawX) / view.drawW;
    const y = ((clientY - rect.top) * view.cssH / rect.height - view.drawY) / view.drawH;
    if (!clip && (x < 0 || x >= 1 || y < 0 || y >= 1)) return null;
    return {
      x: clamp(Math.floor(view.panX + x * view.viewW), 0, view.frameW - 1),
      y: clamp(Math.floor(view.panY + y * view.viewH), 0, view.frameH - 1),
    };
  }

  function pinchAnchor(a, b) {
    return mapClientToChrome((a.x + b.x) / 2, (a.y + b.y) / 2, true);
  }

  function clearImage() {
    imageGeneration += 1;
    lastAcknowledged = 0;
    hasFrame = false;
    incomingFrameMeta = pendingFrame = bufferedFrameMeta = displayedFrameMeta = displayedView = null;
    canvas.width = canvas.width;
    frameBuffer.width = frameBuffer.width;
    activePointers.clear();
    endPress();
    panningPointerId = undefined;
    pendingTouch = null;
    pinchSuppressUntilZero = false;
    pinch = null;
  }

  async function decodeLatestBlob() {
    if (decoding || !pendingFrame) return;
    decoding = true;
    const frameItem = pendingFrame;
    pendingFrame = null;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(frameItem.blob);
      if (disposed || frameItem.wsGen !== wsGeneration || frameItem.imageGeneration !== imageGeneration) {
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
    tabStrip.hidden = tabs.length <= 1;
    if (tabStrip.hidden) return;
    tabs.forEach((tab, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cockpit-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', tab.activeForViewer ? 'true' : 'false');
      let label = 'Tab ' + String(i + 1);
      if (typeof tab.url === 'string' && tab.url) {
        try { label = new URL(tab.url).hostname.replace(/^www\./, '') || label; } catch {}
      }
      btn.textContent = label;
      btn.addEventListener('click', () => sendWs({ type: 'switch_tab', tabId: tab.tabId }));
      tabStrip.appendChild(btn);
    });
  }

  function scheduleDecisionExpiry(expiresAt, serverNowMs) {
    if (!activeDecisionId || !expiresAt || !Number.isFinite(serverNowMs)) return;
    // Only the server's clock determines the time left. Track elapsed time
    // locally even if the device clock changes while the prompt is open.
    const deadline = performance.now() + (Date.parse(expiresAt) - serverNowMs);
    function check() {
      const remaining = deadline - performance.now();
      if (!(remaining > 0)) return renderDecision(null);
      const timer = setTimeout(() => {
        if (!disposed && decisionExpiryTimer === timer) check();
      }, Math.min(Math.ceil(remaining), 2147483647));
      decisionExpiryTimer = timer;
    }
    check();
  }

  function renderDecision(decision) {
    if (!decisionBanner) return;
    clearTimeout(decisionExpiryTimer);
    decisionExpiryTimer = undefined;
    if (!decision) {
      activeDecisionId = '';
      decisionBanner.hidden = true;
      return;
    }
    if (decisionExpiry) {
      decisionExpiry.dateTime = decision.expiresAt || '';
      decisionExpiry.textContent = decision.expiresLabel ? 'Expires ' + decision.expiresLabel : '';
    }
    activeDecisionId = decision.id || '';
    const prompt = decision.prompt || {};
    if (decisionTitle) decisionTitle.textContent = (typeof prompt.title === 'string' && prompt.title) || 'Decision needed';
    if (decisionSummary) decisionSummary.textContent = (typeof prompt.question === 'string' && prompt.question) || (typeof prompt.summary === 'string' ? prompt.summary : '');
    if (decisionOptionsEl) {
      decisionOptionsEl.textContent = '';
      for (const opt of Array.isArray(prompt.options) ? prompt.options : []) {
        const label = typeof opt === 'string' ? opt : opt && typeof opt.label === 'string' ? opt.label : '';
        const value = typeof opt === 'string' ? opt : opt && typeof opt.value === 'string' ? opt.value : label;
        if (!label) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'button button-secondary';
        btn.textContent = label;
        btn.addEventListener('click', () => void submitDecision(value, ''));
        decisionOptionsEl.appendChild(btn);
      }
    }
    decisionBanner.hidden = false;
    scheduleDecisionExpiry(decision.expiresAt, decision.serverNowMs);
  }

  async function submitDecision(choice, customText) {
    const submittedDecisionId = activeDecisionId;
    if (!submittedDecisionId || actionInFlight) return;
    await withActionLock(null, async () => {
      const res = await postJson('/decide', {
        decisionId: submittedDecisionId,
        epoch: controlEpoch,
        choice,
        ...(customText ? { customText } : {}),
      });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed decision status.');
        return;
      }
      if (res.ok) {
        if (activeDecisionId === submittedDecisionId) {
          renderDecision(null);
        }
        showToast('Decision sent.');
      } else {
        void refreshStatusFromServer();
        showToast((res.data && res.data.error) || 'Could not record that decision.');
      }
    });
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
        connect();
        return;
      }
      statusPollDelayMs = Math.min(15000, Math.round(statusPollDelayMs * 1.8));
      scheduleStatusPoll(statusPollDelayMs);
    }, delayMs);
  }

  function enterSessionUnavailableState(status) {
    setViewerRole('watch', true);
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
    setViewerRole('watch', true);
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

  function connect() {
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
    viewerId = '';
    let socketEpoch = controlEpoch;
    secretMasked = false;
    setViewerRole('watch');
    currentUrl = '';
    clearImage();
    updateModeChrome();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host + wsBase);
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
        if (!meta || socketEpoch < controlEpoch || pausedForPrivacy || secretMasked || isTerminalController()) return;
        pendingFrame = { blob: event.data, meta, wsGen: gen, imageGeneration };
        void decodeLatestBlob();
        return;
      }
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      // HTTP can finish handback before the ordered socket reaches the new epoch.
      if ((socketEpoch < controlEpoch || pausedForPrivacy || secretMasked || isTerminalController()) &&
          ['frame_meta', 'state', 'modal', 'dialog_preview', 'select_overlay'].includes(msg.type)) return;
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
          if (isOlderControlState(msg)) break;
          invalidateStatusReads();
          showHoldDeadline(msg.holdExpiresLabel);
          if (typeof msg.controller === 'string') controller = msg.controller;
          if (typeof msg.controlEpoch === 'number') socketEpoch = controlEpoch = msg.controlEpoch;
          if (typeof msg.viewerId === 'string') viewerId = msg.viewerId;
          if (typeof msg.role === 'string') {
            setViewerRole(msg.role === 'control' || msg.role === 'attaching' ? msg.role : 'watch',
              Boolean(msg.pausedForPrivacy) || isTerminalController());
          }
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
          currentUrl = livePageUrl(msg.url);
          syncPrincipalButton();
          for (const btn of backBtns) {
            if (btn instanceof HTMLButtonElement) btn.disabled = !msg.canGoBack;
          }
          if (Array.isArray(msg.tabs)) renderTabs(msg.tabs);
          break;
        case 'mask':
          secretMasked = Boolean(msg.masked);
          if (secretMasked) clearViewerContent();
          updateModeChrome();
          break;
        case 'decision':
          invalidateStatusReads();
          renderDecision(msg.decision);
          break;
        case 'decision_cleared':
          invalidateStatusReads();
          renderDecision(null);
          break;
        case 'dialog_preview': {
          const modal = msg.modal;
          if (role !== 'attaching' || controlEpoch !== msg.controlEpoch || modal?.kind !== 'dialog') break;
          handleModalEvent(modal);
          setDialogSubmitting(true);
          requestAnimationFrame(() => {
            if (currentWs === ws && !disposed && !secretMasked && !pausedForPrivacy && !document.hidden && role === 'attaching' && controlEpoch === msg.controlEpoch &&
                !dialogModal?.hidden && dialogModal?.dataset.modalId === modal.id) {
              sendWs({type:'dialog_ack',id:modal.id,controlEpoch});
            }
          });
          break;
        }
        case 'modal':
          if (role === 'control') handleModalEvent(msg.modal);
          break;
        case 'select_overlay':
          if (role === 'control') openSelectOverlay(msg);
          break;
        case 'toast':
          if (msg.code === 'watch_only' || msg.code === 'dialog_record_failed') {
            setDialogSubmitting(false);
          }
          if (typeof msg.message === 'string') showToast(msg.message);
          break;
        case 'watch_alert':
          if (typeof msg.summary === 'string') {
            if (statusBanner && statusBannerText) {
              statusBannerText.textContent = msg.summary;
              statusBanner.hidden = false;
            }
            showToast(msg.summary);
          }
          break;
        case 'replaced':
          statusGeneration += 1;
          setViewerRole('watch', true);
          pausedForPrivacy = true;
          pendingPaymentAmount = '';
          syncPendingPaymentModal();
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
          setViewerRole('watch', true);
          syncPendingPaymentModal();
          updateModeChrome();
          break;
      }
    });

    ws.addEventListener('close', (ev) => {
      if (disposed || currentWs !== ws || gen !== wsGeneration) return;
      currentWs = undefined;
      viewerId = '';
      setViewerRole('watch', true);
      updateModeChrome();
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
        connect();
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
      if (dialogMessage) dialogMessage.textContent = '';
      if (dialogPromptInput) dialogPromptInput.value = '';
      if (fileInput) fileInput.value = '';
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
      label.append(input, span);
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

  function transferMessage(data, fallback) {
    const messages = {
      no_live_tab: 'This tab closed before control could transfer. Check the errand for recovery options.',
      page_changing: 'The page is still changing. Try again when it settles.',
      viewer_not_ready: 'The live view disconnected. Reconnect and try again.',
      input_draining: 'The browser is still finishing an action. Try again shortly.',
      stale_epoch: 'Control has changed. Check the current view.',
    };
    return (data && messages[data.error]) || fallback;
  }

  function syncFromErrorData(data) {
    if (!data || typeof data !== 'object' || isOlderControlState(data)) return;
    let changed = false;
    if (typeof data.controlEpoch === 'number') {
      controlEpoch = data.controlEpoch;
      changed = true;
    }
    if (typeof data.controller === 'string') {
      controller = data.controller;
      if (controller !== 'principal') setViewerRole('watch');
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

  async function requestClaim(btn) {
    await withActionLock(btn, async () => {
      const res = await postJson('/claim', { epoch: controlEpoch });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (!res.ok) {
        syncFromErrorData(res.data);
        showToast(transferMessage(res.data, 'Could not take control right now.'));
        return;
      }
      if (isOlderControlState(res.data)) return;
      if (res.data.status === 'confirm_cancel_payment') {
        statusGeneration += 1;
        if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
        controller = 'principal_claiming';
        pendingPaymentAmount = res.data.amountLabel || 'pending';
        updateModeChrome();
        openPendingPaymentModal(pendingPaymentAmount);
        return;
      }
    });
  }

  async function requestAbortClaim(btn) {
    await withActionLock(btn, async () => {
      const res = await postJson('/claim-abort', { epoch: controlEpoch });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (isOlderControlState(res.data)) return;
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
    });
  }

  async function requestControlPost(path, fallback, btn) {
    await withActionLock(btn, async () => {
      const res = await postJson(path, { epoch: controlEpoch });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (!res.ok || !res.data.ok) {
        syncFromErrorData(res.data);
        showToast(transferMessage(res.data, fallback));
      }
    });
  }

  async function requestHandback(mode, btn, possibleSubmission) {
    await withActionLock(btn, async () => {
      const epoch = controlEpoch;
      if (typeof possibleSubmission === 'boolean' && (!handbackPrompt || handbackPrompt.epoch !== epoch)) {
        closeModal(handbackModal);
        void refreshStatusFromServer();
        return;
      }
      const res = await postJson('/handback', {
        epoch, mode, askBeforeReturn: mode === 'continue', possibleSubmission,
        touchId: handbackPrompt && handbackPrompt.touchId,
      });
      if (disposed || isOlderControlState(res.data) || (epoch !== controlEpoch && typeof res.data.controlEpoch !== 'number')) return;
      if (mode === 'continue' && res.data.error === 'confirm_submission' && typeof res.data.touchId === 'string') {
        if (epoch === controlEpoch) {
          handbackPrompt = { epoch, touchId: res.data.touchId };
          openModal(handbackModal, primaryActionBtn);
        }
        return;
      }
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (!res.ok || !res.data.ok) {
        syncFromErrorData(res.data);
        showToast(transferMessage(res.data, 'Could not update session.'));
        return;
      }
      closeModal(actionsSheet);
      closeModal(finishConfirmModal);
      closeModal(handbackModal);
      if (mode === 'continue') {
        statusGeneration += 1;
        setViewerRole('watch');
        controller = res.data.controller || 'reconciling';
        if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
        updateModeChrome();
        showToast(res.data.delivery === 'pending'
          ? 'Handed back. Waiting to reach the assistant. We’ll retry automatically.'
          : controller === 'agent' ? 'Handed back.' : 'Handed back. Checking what changed…');
      } else {
        location.reload();
      }
    });
  }

  on(primaryActionBtn, 'click', () => {
    const action = primaryActionBtn.dataset.action;
    if (action === 'claim') void requestClaim(primaryActionBtn);
    else if (action === 'review-payment') openPendingPaymentModal(pendingPaymentAmount);
    else if (action === 'abort-claim') void requestAbortClaim(primaryActionBtn);
    else if (action === 'resume') void requestControlPost('/resume', 'Could not resume control.', primaryActionBtn);
    else if (action === 'claim-device') void requestControlPost('/claim-device', 'Could not move control to this device.', primaryActionBtn);
    else if (action === 'continue') void requestHandback('continue', primaryActionBtn);
  });

  on(overlayAction, 'click', () => {
    if (overlayAction.disabled) return;
    if (overlayActionKind === 'claim-device') void requestControlPost('/claim-device', 'Could not move control to this device.', overlayAction);
    else if (overlayActionKind === 'resume') void requestControlPost('/resume', 'Could not resume control.', overlayAction);
    else if (overlayActionKind === 'reload') location.reload();
    else if (overlayActionKind === 'check-status') {
      recoveryStopped = false;
      statusPollDelayMs = 2000;
      scheduleStatusPoll(0);
    }
  });

  on(paymentCancelConfirmBtn, 'click', () => {
    void withActionLock(paymentCancelConfirmBtn, async () => {
      const res = await postJson('/claim-confirm', { epoch: controlEpoch });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (res.ok && res.data.status === 'claimed') {
        pendingPaymentAmount = '';
        closeModal(paymentModal);
      } else {
        syncFromErrorData(res.data);
        if (controller !== 'principal_claiming') closeModal(paymentModal);
        showToast((res.data && res.data.error) || 'Could not cancel Link payment.');
      }
    });
  });

  on(paymentKeepBtn, 'click', () => {
    void requestAbortClaim(paymentKeepBtn);
  });

  for (const btn of actionsToggleBtns) {
    if (actionsSheet) {
      btn.addEventListener('click', () => openModal(actionsSheet, btn));
    }
  }
  on(actionsCloseBtn, 'click', () => closeModal(actionsSheet));
  on(finishedBtn, 'click', () => {
    const sheetOpener = actionsSheet ? modalOpeners.get(actionsSheet) : null;
    closeModal(actionsSheet, false);
    openModal(finishConfirmModal, sheetOpener);
  });
  on(checkSubmissionBtn, 'click', () => void requestHandback('continue', checkSubmissionBtn, true));
  on(noSubmissionBtn, 'click', () => void requestHandback('continue', noSubmissionBtn, false));
  on($('cockpit-handback-back'), 'click', () => closeModal(handbackModal));
  on(finishConfirmBtn, 'click', () => void requestHandback('finished', finishConfirmBtn));
  on(finishBackBtn, 'click', () => closeModal(finishConfirmModal));
  on(keepPausedBtn, 'click', () => void requestHandback('keep_paused', keepPausedBtn));
  on(cancelBtn, 'click', () => void requestHandback('cancel', cancelBtn));
  on(openPrincipalBtn, 'click', () => {
    if (!currentUrl || openPrincipalBtn.disabled) return;
    void withActionLock(openPrincipalBtn, async () => {
      const res = await postJson('/open-principal', { url: currentUrl });
      if (res.networkError) {
        void refreshStatusFromServer();
        showToast('Connection lost — refreshed session status.');
        return;
      }
      if (res.ok && typeof res.data.href === 'string') {
        location.assign(res.data.href);
      } else {
        showToast((res.data && res.data.error) || 'Could not open a new Principal errand.');
      }
    });
  });

  on(decisionOptionsEl, 'click', (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest('[data-decision-value]') : null;
    const val = target && target.getAttribute('data-decision-value');
    if (val) void submitDecision(val, '');
  });
  on(decisionForm, 'submit', (event) => {
    event.preventDefault();
    if (!(decisionCustomInput instanceof HTMLInputElement)) return;
    const custom = decisionCustomInput.value.trim();
    if (!custom) return;
    decisionCustomInput.value = '';
    void submitDecision('custom', custom);
  });

  on(dialogAcceptBtn, 'click', () => {
    const modalId = dialogModal?.dataset.modalId || '';
    if (role !== 'control' || !modalId || (dialogAcceptBtn instanceof HTMLButtonElement && dialogAcceptBtn.disabled)) return;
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

  on(dialogDismissBtn, 'click', () => {
    const modalId = dialogModal?.dataset.modalId || '';
    if (role !== 'control' || !modalId || (dialogDismissBtn instanceof HTMLButtonElement && dialogDismissBtn.disabled)) return;
    if (sendWs({ type: 'modal_dialog_reply', id: modalId, accept: false })) {
      setDialogSubmitting(true);
    } else {
      showToast('Connection lost — response was not sent.');
    }
  });

  on(fileForm, 'submit', (event) => {
    event.preventDefault();
    const modalId = fileModal?.dataset.modalId || '';
    if (!modalId || !(fileInput instanceof HTMLInputElement) || !fileInput.files || !fileInput.files.length) return;
    const submitBtn = fileForm.querySelectorAll('button[type="submit"]')[0] || null;
    void withActionLock(submitBtn instanceof HTMLButtonElement ? submitBtn : null, async () => {
      const formData = new FormData();
      formData.append('modalId', modalId);
      formData.append('viewerId', viewerId);
      formData.append('epoch', String(controlEpoch));
      for (const file of fileInput.files) formData.append('file', file, file.name);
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
        void refreshStatusFromServer();
        showToast('Upload failed due to a network error. Please try again.');
      }
    });
  });

  on(fileCancelBtn, 'click', () => {
    const modalId = fileModal?.dataset.modalId || '';
    if (!modalId || sendWs({ type: 'modal_filechooser_cancel', id: modalId })) {
      if (fileModal) fileModal.dataset.modalId = '';
      closeModal(fileModal);
    } else {
      showToast('Connection lost — could not cancel file chooser.');
    }
  });

  on(selectConfirmBtn, 'click', () => {
    if (!selectList) return;
    const checked = [...selectList.querySelectorAll('input:checked')].map((el) => Number(el.value));
    if (sendWs({ type: 'select_choose', selectId: activeSelectId, indices: checked })) {
      closeModal(selectModal);
    } else {
      showToast('Connection lost — selection was not sent.');
    }
  });
  on(selectCancelBtn, 'click', () => closeModal(selectModal));

  function startPinch() {
    const [[first, a], [second, b]] = activePointers;
    pinch = {
      first, second,
      // Keep this pair and its source point until one of these two fingers lifts.
      anchor: pinchAnchor(a, b),
      distance: Math.hypot(b.x - a.x, b.y - a.y),
    };
  }

  function showPress(at) {
    if (!pressRing || !stage) return;
    const box = stage.getBoundingClientRect();
    pressRing.style.transform = 'translate(' + (at.x - box.left) + 'px,' + (at.y - box.top) + 'px)';
    pressRing.hidden = false;
  }

  function endPress() {
    primaryPointerId = undefined;
    if (pressRing) pressRing.hidden = true;
  }

  function startPress(pointerId, at, button, clickCount) {
    const coords = displayedFrameMeta && mapClientToChrome(at.x, at.y);
    if (!coords) return false;
    const { seq: frameSeq, capturedAtMs: frameCapturedAtMs } = displayedFrameMeta;
    if (!sendWs({ type: 'pointerdown', x: coords.x, y: coords.y, button, clickCount, frameSeq, frameCapturedAtMs })) return false;
    primaryPointerId = pointerId;
    primaryPointerButton = button;
    return true;
  }

  // Let go in the corner when the press was taken away, so that it does not click what it was holding.
  function releasePress(at) {
    endPress();
    const coords = at ? mapClientToChrome(at.x, at.y, true) : { x: 0, y: 0 };
    if (role === 'control' && coords) {
      sendWs({ type: 'pointerup', x: coords.x, y: coords.y, button: primaryPointerButton, clickCount: 1 });
    }
  }

  // A finger that stays put takes hold of what is under it; one that moves off sooner is scrolling.
  function holdTouch(touch) {
    if (pendingTouch !== touch || touch.phase !== 'tap' || role !== 'control') return;
    const at = activePointers.get(touch.pointerId);
    if (!at || !startPress(touch.pointerId, at, touch.button, touch.clickCount)) return;
    pendingTouch = null;
    showPress(at);
  }

  on(canvas, 'pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size >= 2) {
      pendingTouch = null;
      if (primaryPointerId !== undefined) releasePress();
      pinchSuppressUntilZero = true;
      if (!pinch) startPinch();
      return;
    }
    if (pinchSuppressUntilZero) return;
    if (panMode || role !== 'control') {
      panningPointerId = event.pointerId;
      lastPanClientX = event.clientX;
      lastPanClientY = event.clientY;
      return;
    }
    const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
    const clickCount = event.detail >= 3 ? 3 : event.detail === 2 ? 2 : 1;
    if (event.pointerType === 'touch') {
      const coords = displayedFrameMeta && mapClientToChrome(event.clientX, event.clientY);
      if (!coords) return;
      pendingTouch = {
        phase: 'tap',
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        coords,
        button,
        clickCount,
        frameSeq: displayedFrameMeta.seq,
        frameCapturedAtMs: displayedFrameMeta.capturedAtMs,
      };
      setTimeout(holdTouch, TOUCH_HOLD_MS, pendingTouch);
      return;
    }
    startPress(event.pointerId, { x: event.clientX, y: event.clientY }, button, clickCount);
  });

  on(canvas, 'pointermove', (event) => {
    // If both fingers landed before paint, map their previous midpoint first.
    if (pinch && !pinch.anchor) {
      pinch.anchor = pinchAnchor(activePointers.get(pinch.first), activePointers.get(pinch.second));
    }
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinch) {
      const { first, second, anchor, distance } = pinch;
      if (event.pointerId !== first && event.pointerId !== second) return;
      const a = activePointers.get(first), b = activePointers.get(second);
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
      pinch.distance = dist;
      if (!anchor) return;
      if (distance > 10 && dist > 10) {
        if (zoomMode !== 'custom' && displayedView) {
          customScale = displayedView.drawW / displayedView.viewW /
            Math.min(displayedView.cssW / frameW, displayedView.cssH / frameH);
        }
        zoomMode = 'custom';
        customScale = clamp(customScale * (dist / distance), 1, 3.5);
      }
      const { rect, drawX, drawY, drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
      if (drawW > 0 && drawH > 0) {
        panX = clamp(anchor.x - (midX - rect.left - drawX) * viewW / drawW, 0, maxPanX);
        panY = clamp(anchor.y - (midY - rect.top - drawY) * viewH / drawH, 0, maxPanY);
      }
      return scheduleRender();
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
      return scheduleRender();
    }
    if (pendingTouch && pendingTouch.pointerId === event.pointerId) {
      const touch = pendingTouch;
      const dx = touch.clientX - event.clientX, dy = touch.clientY - event.clientY;
      if (touch.phase === 'tap' && Math.hypot(dx, dy) < TOUCH_DRAG_THRESHOLD_PX) return;
      touch.phase = 'scroll';
      if (!dragHintShown) {
        dragHintShown = true;
        showToast('To drag something, press and hold it first.', 'hint');
      }
      touch.clientX = event.clientX;
      touch.clientY = event.clientY;
      const view = displayedView;
      if (role === 'control' && view) {
        sendWs({ type: 'wheel', x: touch.coords.x, y: touch.coords.y,
          deltaX: dx * view.viewW / view.drawW, deltaY: dy * view.viewH / view.drawH });
      }
      return;
    }
    const pressing = primaryPointerId === event.pointerId;
    if (role !== 'control' || (event.pointerType === 'touch' && !pressing)) return;
    if (pressing && event.pointerType === 'touch') showPress({ x: event.clientX, y: event.clientY });
    const coords = mapClientToChrome(event.clientX, event.clientY, pressing);
    if (coords) sendWs({ type: 'pointermove', x: coords.x, y: coords.y });
  });

  function finishPointer(event) {
    activePointers.delete(event.pointerId);
    if (activePointers.size >= 2 && pinch && (event.pointerId === pinch.first || event.pointerId === pinch.second)) {
      // Finish any queued zoom before mapping a different pair to Chrome.
      if (renderRafId !== undefined) renderFrameNow();
      startPinch();
    } else if (activePointers.size < 2) {
      pinch = null;
      if (activePointers.size === 1) {
        const [remId, remPt] = [...activePointers.entries()][0];
        if (panningPointerId === remId) {
          lastPanClientX = remPt.x;
          lastPanClientY = remPt.y;
        }
      }
    }
    if (panningPointerId === event.pointerId) panningPointerId = undefined;
    if (pendingTouch && pendingTouch.pointerId === event.pointerId) {
      const touch = pendingTouch;
      pendingTouch = null;
      if (event.type === 'pointerup' && touch.phase === 'tap' && !pinchSuppressUntilZero && role === 'control' &&
          Math.hypot(touch.clientX - event.clientX, touch.clientY - event.clientY) < TOUCH_DRAG_THRESHOLD_PX) {
        sendWs({
          type: 'pointerdown',
          x: touch.coords.x,
          y: touch.coords.y,
          button: touch.button,
          clickCount: touch.clickCount,
          frameSeq: touch.frameSeq,
          frameCapturedAtMs: touch.frameCapturedAtMs,
        });
        sendWs({ type: 'pointerup', x: touch.coords.x, y: touch.coords.y, button: touch.button, clickCount: 1 });
      }
    }
    if (primaryPointerId === event.pointerId) {
      releasePress(event.type === 'pointerup' ? { x: event.clientX, y: event.clientY } : undefined);
    }
    if (activePointers.size === 0) {
      pinchSuppressUntilZero = false;
    }
  }
  on(canvas, 'pointerup', finishPointer);
  on(canvas, 'pointercancel', finishPointer);
  on(canvas, 'lostpointercapture', finishPointer);

  on(canvas, 'wheel', (event) => {
    event.preventDefault();
    if (role !== 'control') return;
    const coords = mapClientToChrome(event.clientX, event.clientY);
    if (!coords) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frameH : 1;
    sendWs({ type: 'wheel', x: coords.x, y: coords.y, deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
  }, { passive: false });

  on(canvas, 'keydown', (event) => {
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
      if (lower === 'a') { event.preventDefault(); sendWs({ type: 'command', name: 'selectAll' }); return; }
      if (lower === 'z') { event.preventDefault(); sendWs({ type: 'command', name: event.shiftKey ? 'redo' : 'undo' }); return; }
    }
    event.preventDefault();
    sendWs({
      type: 'key',
      key: event.key,
      action: 'press',
      modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0),
    });
  });

  on(textForm, 'submit', (event) => {
    event.preventDefault();
    if (!(textInput instanceof HTMLTextAreaElement) || !textInput.value) return;
    const val = textInput.value;
    if (sendWs({ type: 'text', text: val })) {
      textInput.value = '';
    } else {
      showToast('Connection lost — text was not sent.');
    }
  });
  for (const btn of specialButtons) on(btn, 'click', () => { const key = btn.getAttribute('data-special-key'); if (key) sendWs({ type: 'key', key, action: 'press', modifiers: 0 }); });
  for (const btn of commandButtons) on(btn, 'click', () => { const name = btn.getAttribute('data-edit-command'); if (name) sendWs({ type: 'command', name }); });
  for (const btn of keysToggles) on(btn, 'click', () => {
    if (!inputDock) return;
    const open = inputDock.hidden;
    inputDock.hidden = !open;
    for (const t of keysToggles) t.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && textInput instanceof HTMLTextAreaElement) textInput.focus();
  });
  on(keysCloseBtn, 'click', () => {
    if (!inputDock) return;
    inputDock.hidden = true;
    for (const t of keysToggles) t.setAttribute('aria-expanded', 'false');
    canvas.focus();
  });
  for (const btn of backBtns) on(btn, 'click', () => {
    if (actionsSheet && !actionsSheet.hidden && actionsSheet.contains(btn)) closeModal(actionsSheet);
    sendWs({ type: 'back' });
  });
  for (const btn of reloadBtns) on(btn, 'click', () => {
    if (actionsSheet && !actionsSheet.hidden && actionsSheet.contains(btn)) closeModal(actionsSheet);
    sendWs({ type: 'reload' });
  });
  function fitTab() {
    zoomMode = 'fit';
    customScale = 1;
    panX = panY = 0;
    panMode = false;
    canvas.dataset.panMode = 'false';
    if (panToggle) {
      panToggle.hidden = true;
      panToggle.setAttribute('aria-pressed', 'false');
    }
    for (const z of zoomButtons) z.setAttribute('aria-pressed', String(z.getAttribute('data-zoom') === 'fit'));
    renderFrameNow();
  }
  on(zoomPill, 'click', fitTab);
  for (const btn of zoomButtons) on(btn, 'click', () => {
    const next = btn.getAttribute('data-zoom') || 'fit';
    if (next === 'fit') return fitTab();
    zoomMode = next;
    customScale = next === '2' ? 2 : 1;
    for (const z of zoomButtons) z.setAttribute('aria-pressed', z === btn ? 'true' : 'false');
    if (panToggle) panToggle.hidden = false;
    renderFrameNow();
  });
  on(panToggle, 'click', () => {
    panMode = !panMode;
    panToggle.setAttribute('aria-pressed', panMode ? 'true' : 'false');
    canvas.dataset.panMode = panMode ? 'true' : 'false';
  });
  for (const btn of fullscreenToggles) on(btn, 'click', () => {
    if (!frame) return;
    const next = frame.dataset.fullscreen !== 'true';
    frame.dataset.fullscreen = next ? 'true' : 'false';
    for (const t of fullscreenToggles) t.setAttribute('aria-pressed', next ? 'true' : 'false');
  });

  const stageResize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleRender) : null;
  if (stageResize && stage) stageResize.observe(stage);
  function sizeViewport() {
    const viewport = window.visualViewport;
    if (viewport && viewport.scale === 1) document.body.style.setProperty('--vv-height', viewport.height + 'px');
    scheduleRender();
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', sizeViewport);
    sizeViewport();
  }
  if (decisionExpiry) scheduleDecisionExpiry(decisionExpiry.dateTime, Number(decisionExpiry.dataset.serverNowMs));
  window.addEventListener('pagehide', () => {
    clearTimeout(decisionExpiryTimer);
    if (stageResize) stageResize.disconnect();
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', sizeViewport);
    disposed = true;
    setViewerRole('watch', true);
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
  connect();
`;
