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
  const overlay = $('takeover-overlay'), overlayTitle = $('takeover-overlay-title');
  const overlayMessage = $('takeover-overlay-message'), overlayAction = $('takeover-overlay-action');
  const backBtn = $('takeover-back'), reloadBtn = $('takeover-reload');
  const panToggle = $('takeover-pan-toggle'), zoomPill = $('takeover-zoom-pill');
  const inputDock = $('takeover-input-dock'), keysCloseBtn = $('takeover-keys-close');
  const textForm = $('takeover-text-form'), textInput = $('takeover-text-input');
  const keysToggles = $$('[data-keys-toggle]'), fullscreenToggles = $$('[data-fullscreen-toggle]');
  const specialButtons = $$('[data-special-key]'), commandButtons = $$('[data-edit-command]'), zoomButtons = $$('[data-zoom]');

  const primaryActionBtn = $('cockpit-primary-action'), actionsToggleBtn = $('cockpit-actions-toggle');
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
  const finishConfirmModal = $('cockpit-finish-modal'), finishConfirmBtn = $('cockpit-finish-confirm');
  const finishBackBtn = $('cockpit-finish-back');

  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  const errandId = root.dataset.errandId || '', wsBase = root.dataset.wsPath || '';
  const basePath = '/browser/' + encodeURIComponent(errandId);
  if (!errandId || !wsBase) return;

  const phoneMedia = matchMedia('(max-width: 719px)');
  let controller = root.dataset.controller || 'agent';
  let controlEpoch = Number(root.dataset.controlEpoch || '1') || 1;
  let role = root.dataset.initialRole === 'control' ? 'control' : 'watch';
  let pausedForPrivacy = false, secretMasked = false, disposed = false, hasFrame = false;
  let activeDecisionId = root.dataset.openDecisionId || '', currentUrl = root.dataset.currentUrl || '';
  let currentWs, reconnectTimer, toastTimer, pendingBlob, pendingMeta, renderRafId, primaryPointerId, primaryPointerButton = 'left', panningPointerId;
  let reconnectAttempt = 0, frameW = 1280, frameH = 800, lastFrameSeq = 0, lastFrameCapturedAtMs = 0;
  let zoomMode = 'fit', customScale = 1, panMode = false, panX = 0, panY = 0, decoding = false;
  let overlayActionKind = 'none', activeModalId = '', activeSelectId = '', activeSelectMultiple = false;
  let activeFocusTrapEl = null, lastPanClientX = 0, lastPanClientY = 0, pinchMidX = 0, pinchMidY = 0, lastPinchDist = 0, twoFingerActive = false, suppressPointerUntilClear = false;
  let actionInFlight = false;

  const frameBuffer = document.createElement('canvas');
  frameBuffer.width = 1280;
  frameBuffer.height = 800;
  const frameBufferCtx = frameBuffer.getContext('2d', { alpha: false });
  const activePointers = new Map();

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const isZoomed = () => zoomMode === '1' || zoomMode === '2' || (zoomMode === 'custom' && customScale > 1.02);

  function showToast(message) {
    if (!toastEl || !message) return;
    toastEl.textContent = message;
    toastEl.hidden = false;
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3600);
  }

  function sendWs(payload) {
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return false;
    try { currentWs.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  async function postJson(subpath, body) {
    try {
      const res = await fetch(basePath + subpath, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify(body),
      });
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: { error: 'Network error — please try again.' } };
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

  function focusableInside(container) {
    if (!container) return [];
    return [...container.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.hidden && el.offsetParent !== null);
  }

  function openModal(el) {
    if (!el) return;
    if (activeFocusTrapEl && activeFocusTrapEl !== el) closeModal(activeFocusTrapEl);
    el.hidden = false;
    activeFocusTrapEl = el;
    const focusables = focusableInside(el);
    if (focusables[0] instanceof HTMLElement) focusables[0].focus();
  }

  function closeModal(el) {
    if (!el) return;
    el.hidden = true;
    if (el === selectModal) activeSelectId = '';
    if (activeFocusTrapEl === el) { activeFocusTrapEl = null; canvas.focus(); }
  }

  function closeControlOverlays() {
    closeModal(selectModal);
    closeModal(paymentModal);
    closeModal(actionsSheet);
    closeModal(finishConfirmModal);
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
    principal_frozen: 'Control paused', principal_paused: 'Paused',
    awaiting_decision: 'Needs decision', reconciling: 'Checking changes',
  };

  function setOverlay(title, msg, actionLabel, kind) {
    if (!overlay || !overlayTitle || !overlayMessage || !overlayAction) return;
    overlayTitle.textContent = title;
    overlayMessage.textContent = msg;
    overlayAction.textContent = actionLabel || '';
    overlayAction.hidden = !actionLabel;
    overlayActionKind = kind;
    overlay.hidden = false;
  }

  function updateModeChrome() {
    const isControl = role === 'control' && controller === 'principal';
    canvas.setAttribute('role', isControl ? 'application' : 'img');
    canvas.setAttribute('aria-label', isControl
      ? 'Interactive browser session in your control.'
      : 'Live read-only view of the browser session. Select Take control to interact.');
    if (frame) frame.dataset.role = isControl ? 'control' : 'watch';
    if (modeBadge) modeBadge.textContent = isControl ? 'In your control' : (BADGE_LABELS[controller] || 'Watching live');
    if (primaryActionBtn) {
      const cfg = isControl ? ['Continue from here', 'continue', false]
        : (controller === 'principal_frozen' || controller === 'principal_paused') ? ['Resume control', 'resume', false]
        : pausedForPrivacy ? ['Take control on this device', 'claim-device', false]
        : ['Take control', 'claim', controller === 'completed' || controller === 'cancelled'];
      primaryActionBtn.textContent = cfg[0];
      primaryActionBtn.dataset.action = cfg[1];
      primaryActionBtn.disabled = cfg[2];
    }
    if (pausedForPrivacy) setOverlay('Paused for private control', 'Another of your devices is currently driving this checkout privately.', 'Take control on this device', 'claim-device');
    else if (controller === 'principal_frozen') setOverlay('Connection paused', 'Your checkout is still open. Tap Resume control when you are ready to continue.', 'Resume control', 'resume');
    else if (secretMasked && !isControl) setOverlay('Private field in progress', 'Live video is temporarily shielded while a sensitive field is filled.', '', 'none');
    else if (controller === 'completed' || controller === 'cancelled') setOverlay(controller === 'completed' ? 'Errand complete' : 'Errand cancelled', 'Reload to view the summary and captured receipts.', 'Reload page', 'reload');
    else if (overlay) { overlay.hidden = true; overlayActionKind = 'none'; }
  }

  function viewMetrics() {
    const portraitExpanded = phoneMedia.matches && isZoomed();
    if (stage) stage.dataset.zoomed = portraitExpanded ? 'true' : 'false';
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width > 0 ? rect.width : frameW, cssH = rect.height > 0 ? rect.height : frameH;
    let viewW = frameW;
    if (zoomMode === '1') viewW = Math.min(frameW, Math.max(120, cssW));
    else if (zoomMode === '2') viewW = Math.min(frameW, Math.max(120, cssW / 2));
    else if (zoomMode === 'custom') viewW = Math.min(frameW, Math.max(120, frameW / clamp(customScale, 1, 3.5)));
    let viewH, drawX = 0, drawY = 0, drawW = cssW, drawH = cssH;
    if (portraitExpanded && cssW > 0 && cssH > 0) {
      const idealViewH = viewW * (cssH / cssW);
      if (idealViewH <= frameH) viewH = idealViewH;
      else { viewH = frameH; drawH = cssW * (frameH / viewW); drawY = (cssH - drawH) / 2; }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.round(cssW * dpr)), targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) { canvas.width = targetW; canvas.height = targetH; }
    } else {
      viewH = Math.min(frameH, viewW * (frameH / frameW));
      if (canvas.width !== frameW || canvas.height !== frameH) { canvas.width = frameW; canvas.height = frameH; }
    }
    const maxPanX = Math.max(0, frameW - viewW), maxPanY = Math.max(0, frameH - viewH);
    panX = clamp(panX, 0, maxPanX);
    panY = clamp(panY, 0, maxPanY);
    if (zoomPill) {
      zoomPill.hidden = !isZoomed();
      if (!zoomPill.hidden) zoomPill.textContent = (Math.round((frameW / Math.max(1, viewW)) * 10) / 10).toFixed(1) + '× · Reset';
    }
    return { rect, cssW, cssH, viewW, viewH, maxPanX, maxPanY, drawX, drawY, drawW, drawH };
  }

  function renderFrame() {
    if (!hasFrame || !frameBufferCtx) return;
    const { cssW, cssH, viewW, viewH, drawX, drawY, drawW, drawH } = viewMetrics();
    const scaleX = cssW > 0 ? canvas.width / cssW : 1, scaleY = cssH > 0 ? canvas.height / cssH : 1;
    const dx = Math.round(drawX * scaleX), dy = Math.round(drawY * scaleY);
    const dw = Math.round(drawW * scaleX), dh = Math.round(drawH * scaleY);
    if (dx > 0 || dy > 0 || dw < canvas.width || dh < canvas.height) {
      ctx.fillStyle = '#0e0e10';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(
      frameBuffer,
      (panX / frameW) * frameBuffer.width, (panY / frameH) * frameBuffer.height,
      (viewW / frameW) * frameBuffer.width, (viewH / frameH) * frameBuffer.height,
      dx, dy, dw, dh,
    );
  }

  function scheduleRender() {
    if (renderRafId !== undefined || disposed) return;
    renderRafId = requestAnimationFrame(() => { renderRafId = undefined; if (!disposed) renderFrame(); });
  }

  function mapClientToChrome(clientX, clientY) {
    const { rect, drawX, drawY, drawW, drawH, viewW, viewH } = viewMetrics();
    if (drawW <= 0 || drawH <= 0) return { x: 0, y: 0 };
    return {
      x: clamp(Math.round(panX + clamp((clientX - rect.left - drawX) / drawW, 0, 1) * viewW), 0, frameW),
      y: clamp(Math.round(panY + clamp((clientY - rect.top - drawY) / drawH, 0, 1) * viewH), 0, frameH),
    };
  }

  async function decodeLatestBlob() {
    if (decoding || !pendingBlob) return;
    decoding = true;
    const blob = pendingBlob;
    const meta = pendingMeta;
    pendingBlob = undefined;
    pendingMeta = undefined;
    try {
      const bitmap = await createImageBitmap(blob);
      if (frameBufferCtx) {
        if (frameBuffer.width !== bitmap.width || frameBuffer.height !== bitmap.height) {
          frameBuffer.width = bitmap.width;
          frameBuffer.height = bitmap.height;
        }
        frameBufferCtx.drawImage(bitmap, 0, 0);
        if (meta) {
          if (typeof meta.seq === 'number') lastFrameSeq = meta.seq;
          if (typeof meta.capturedAtMs === 'number') lastFrameCapturedAtMs = meta.capturedAtMs;
          if (typeof meta.width === 'number' && meta.width > 0) frameW = meta.width;
          if (typeof meta.height === 'number' && meta.height > 0) frameH = meta.height;
        }
        hasFrame = true;
        if (connectingLabel) connectingLabel.hidden = true;
        scheduleRender();
      }
      bitmap.close();
      if (lastFrameSeq > 0) sendWs({ type: 'frame_ack', seq: lastFrameSeq });
    } catch {} finally {
      decoding = false;
      if (pendingBlob) void decodeLatestBlob();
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

  function renderDecision(decision) {
    if (!decisionBanner) return;
    if (!decision) { activeDecisionId = ''; decisionBanner.hidden = true; return; }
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
  }

  async function submitDecision(choice, customText) {
    if (!activeDecisionId || actionInFlight) return;
    await withActionLock(null, async () => {
      const res = await postJson('/decide', { decisionId: activeDecisionId, epoch: controlEpoch, choice, ...(customText ? { customText } : {}) });
      if (res.ok) { renderDecision(null); showToast('Decision sent.'); }
      else showToast((res.data && res.data.error) || 'Could not record that decision.');
    });
  }

  function connect(requestedMode) {
    if (disposed) return;
    if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
    pendingMeta = undefined;
    pendingBlob = undefined;
    if (currentWs) { try { currentWs.close(1000, 'Switching mode'); } catch {} }
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + wsBase + (requestedMode === 'control' ? '?mode=control' : '?mode=watch'));
    ws.binaryType = 'blob';
    currentWs = ws;
    ws.addEventListener('open', () => {
      if (disposed || currentWs !== ws) return;
      reconnectAttempt = 0;
      if (frame) frame.dataset.connection = 'live';
      if (statusBanner) statusBanner.hidden = true;
    });
    ws.addEventListener('message', (event) => {
      if (currentWs !== ws) return;
      if (event.data instanceof Blob) { pendingBlob = event.data; void decodeLatestBlob(); return; }
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'frame_meta':
          pendingMeta = {
            seq: typeof msg.seq === 'number' ? msg.seq : undefined,
            capturedAtMs: typeof msg.capturedAtMs === 'number' ? msg.capturedAtMs : undefined,
            width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : undefined,
            height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : undefined,
          };
          break;
        case 'errand_state':
          if (typeof msg.controller === 'string') controller = msg.controller;
          if (typeof msg.controlEpoch === 'number') controlEpoch = msg.controlEpoch;
          if (typeof msg.role === 'string') role = msg.role === 'control' ? 'control' : 'watch';
          pausedForPrivacy = Boolean(msg.pausedForPrivacy);
          if (role !== 'control') closeControlOverlays();
          updateModeChrome();
          break;
        case 'state':
          if (hostEl && typeof msg.host === 'string') hostEl.textContent = msg.host;
          if (pathEl && typeof msg.path === 'string') pathEl.textContent = msg.path;
          if (typeof msg.url === 'string') currentUrl = msg.url;
          if (backBtn instanceof HTMLButtonElement) backBtn.disabled = !msg.canGoBack;
          if (Array.isArray(msg.tabs)) renderTabs(msg.tabs);
          break;
        case 'mask': secretMasked = Boolean(msg.masked); updateModeChrome(); break;
        case 'decision': renderDecision(msg.decision); break;
        case 'decision_cleared': renderDecision(null); break;
        case 'modal': handleModalEvent(msg.modal); break;
        case 'select_overlay': openSelectOverlay(msg); break;
        case 'toast': if (typeof msg.message === 'string') showToast(msg.message); break;
        case 'watch_alert':
          if (typeof msg.summary === 'string') {
            if (statusBanner && statusBannerText) { statusBannerText.textContent = msg.summary; statusBanner.hidden = false; }
            showToast(msg.summary);
          }
          break;
        case 'replaced': role = 'watch'; pausedForPrivacy = true; closeControlOverlays(); updateModeChrome(); break;
        case 'ended': controller = msg.status === 'cancelled' ? 'cancelled' : 'completed'; closeControlOverlays(); updateModeChrome(); break;
      }
    });
    ws.addEventListener('close', (ev) => {
      if (disposed || currentWs !== ws || ev.code === 4410 || ev.code === 4401) return;
      if (frame) frame.dataset.connection = 'reconnecting';
      if (statusBanner && statusBannerText) { statusBannerText.textContent = 'Reconnecting…'; statusBanner.hidden = false; }
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => connect('watch'), Math.min(5000, 600 * reconnectAttempt));
    });
  }

  function handleModalEvent(modal) {
    if (!modal) { activeModalId = ''; closeModal(dialogModal); closeModal(fileModal); return; }
    activeModalId = modal.id || '';
    if (modal.kind === 'dialog') {
      if (dialogTitle) dialogTitle.textContent = modal.dialogType === 'confirm' ? 'Website confirmation' : modal.dialogType === 'prompt' ? 'Website prompt' : 'Website alert';
      if (dialogMessage) dialogMessage.textContent = modal.message || '';
      if (dialogPromptWrap) dialogPromptWrap.hidden = modal.dialogType !== 'prompt';
      if (dialogPromptInput instanceof HTMLInputElement) dialogPromptInput.value = modal.defaultValue || '';
      if (dialogDismissBtn) dialogDismissBtn.hidden = modal.dialogType === 'alert';
      openModal(dialogModal);
    } else if (modal.kind === 'filechooser') {
      if (fileInput instanceof HTMLInputElement) { fileInput.multiple = Boolean(modal.isMultiple); fileInput.value = ''; }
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
          sendWs({ type: 'select_choose', selectId: activeSelectId, indices: [opt.index] });
          closeModal(selectModal);
        });
      }
      selectList.appendChild(label);
    }
    if (selectConfirmBtn) selectConfirmBtn.hidden = !activeSelectMultiple;
    openModal(selectModal);
  }

  function enterPrincipalControl(data) {
    if (typeof data.controlEpoch === 'number') controlEpoch = data.controlEpoch;
    controller = 'principal';
    role = 'control';
    pausedForPrivacy = false;
    updateModeChrome();
    connect('control');
  }

  async function requestClaim(btn) {
    await withActionLock(btn, async () => {
      const res = await postJson('/claim', { epoch: controlEpoch });
      if (!res.ok) return showToast((res.data && res.data.error) || 'Could not take control right now.');
      if (res.data.status === 'confirm_cancel_payment') {
        if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
        controller = 'principal_claiming';
        if (paymentMessage) paymentMessage.textContent = 'A Link payment (' + (res.data.amountLabel || 'pending') + ') is waiting on this checkout. Cancel it before taking manual control?';
        return openModal(paymentModal);
      }
      if (res.data.status === 'claimed') enterPrincipalControl(res.data);
    });
  }

  async function requestControlPost(path, fallback, btn) {
    await withActionLock(btn, async () => {
      const res = await postJson(path, { epoch: controlEpoch });
      if (res.ok && res.data.ok) enterPrincipalControl(res.data);
      else showToast((res.data && res.data.error) || fallback);
    });
  }

  async function requestHandback(mode, btn) {
    await withActionLock(btn, async () => {
      const res = await postJson('/handback', { epoch: controlEpoch, mode });
      if (!res.ok || !res.data.ok) return showToast((res.data && res.data.error) || 'Could not update session.');
      closeModal(actionsSheet);
      closeModal(finishConfirmModal);
      if (mode === 'continue') {
        role = 'watch';
        controller = 'reconciling';
        if (typeof res.data.controlEpoch === 'number') controlEpoch = res.data.controlEpoch;
        updateModeChrome();
        connect('watch');
        showToast('Handed back. Checking what changed…');
      } else location.reload();
    });
  }

  on(primaryActionBtn, 'click', () => {
    const a = primaryActionBtn.dataset.action;
    if (a === 'claim') void requestClaim(primaryActionBtn);
    else if (a === 'resume') void requestControlPost('/resume', 'Could not resume control.', primaryActionBtn);
    else if (a === 'claim-device') void requestControlPost('/claim-device', 'Could not move control to this device.', primaryActionBtn);
    else if (a === 'continue') void requestHandback('continue', primaryActionBtn);
  });
  on(overlayAction, 'click', () => {
    if (overlayActionKind === 'claim-device') void requestControlPost('/claim-device', 'Could not move control to this device.', overlayAction);
    else if (overlayActionKind === 'resume') void requestControlPost('/resume', 'Could not resume control.', overlayAction);
    else if (overlayActionKind === 'reload') location.reload();
  });
  on(paymentCancelConfirmBtn, 'click', () => {
    void withActionLock(paymentCancelConfirmBtn, async () => {
      const res = await postJson('/claim-confirm', { epoch: controlEpoch });
      if (res.ok && res.data.status === 'claimed') {
        closeModal(paymentModal);
        enterPrincipalControl(res.data);
      } else {
        showToast((res.data && res.data.error) || 'Could not cancel Link payment.');
      }
    });
  });
  on(paymentKeepBtn, 'click', () => {
    void withActionLock(paymentKeepBtn, async () => {
      const res = await postJson('/claim-abort', { epoch: controlEpoch });
      closeModal(paymentModal);
      if (res.ok && typeof res.data.controller === 'string') { controller = res.data.controller; updateModeChrome(); }
    });
  });
  on(actionsToggleBtn, 'click', () => openModal(actionsSheet));
  on(actionsCloseBtn, 'click', () => closeModal(actionsSheet));
  on(finishedBtn, 'click', () => { closeModal(actionsSheet); openModal(finishConfirmModal); });
  on(finishConfirmBtn, 'click', () => void requestHandback('finished', finishConfirmBtn));
  on(finishBackBtn, 'click', () => closeModal(finishConfirmModal));
  on(keepPausedBtn, 'click', () => void requestHandback('keep_paused', keepPausedBtn));
  on(cancelBtn, 'click', () => void requestHandback('cancel', cancelBtn));
  on(openPrincipalBtn, 'click', () => {
    void withActionLock(openPrincipalBtn, async () => {
      const res = await postJson('/open-principal', { url: currentUrl });
      if (res.ok && typeof res.data.href === 'string') location.assign(res.data.href);
      else showToast((res.data && res.data.error) || 'Could not open a new Principal errand.');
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
    const promptText = dialogPromptInput instanceof HTMLInputElement ? dialogPromptInput.value : undefined;
    sendWs({ type: 'modal_dialog_reply', id: activeModalId, accept: true, ...(promptText !== undefined ? { promptText } : {}) });
    closeModal(dialogModal);
  });
  on(dialogDismissBtn, 'click', () => { sendWs({ type: 'modal_dialog_reply', id: activeModalId, accept: false }); closeModal(dialogModal); });
  on(fileForm, 'submit', (event) => {
    event.preventDefault();
    if (!(fileInput instanceof HTMLInputElement) || !fileInput.files || !fileInput.files.length) return;
    const submitBtn = fileForm.querySelector('button[type="submit"]');
    void withActionLock(submitBtn instanceof HTMLButtonElement ? submitBtn : null, async () => {
      const formData = new FormData();
      formData.append('modalId', activeModalId);
      formData.append('epoch', String(controlEpoch));
      for (const file of fileInput.files) formData.append('file', file, file.name);
      try {
        const res = await fetch(basePath + '/filechooser', { method: 'POST', credentials: 'same-origin', body: formData });
        if (res.ok) { closeModal(fileModal); showToast('File selected.'); }
        else showToast('Could not upload file (check 25 MB limit).');
      } catch {
        showToast('Upload failed — please try again.');
      }
    });
  });
  on(fileCancelBtn, 'click', () => { if (activeModalId) sendWs({ type: 'modal_filechooser_cancel', id: activeModalId }); closeModal(fileModal); });
  on(selectConfirmBtn, 'click', () => {
    if (!selectList) return;
    sendWs({ type: 'select_choose', selectId: activeSelectId, indices: [...selectList.querySelectorAll('input:checked')].map((el) => Number(el.value)) });
    closeModal(selectModal);
  });
  on(selectCancelBtn, 'click', () => closeModal(selectModal));

  on(canvas, 'pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size >= 2) {
      if (primaryPointerId !== undefined) {
        const pt = activePointers.get(primaryPointerId) || { x: event.clientX, y: event.clientY };
        const coords = mapClientToChrome(pt.x, pt.y);
        if (role === 'control') {
          sendWs({ type: 'pointerup', x: coords.x, y: coords.y, button: primaryPointerButton, clickCount: 1 });
        }
        primaryPointerId = undefined;
      }
      twoFingerActive = true;
      suppressPointerUntilClear = true;
      const pts = [...activePointers.values()];
      pinchMidX = (pts[0].x + pts[1].x) / 2;
      pinchMidY = (pts[0].y + pts[1].y) / 2;
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      return;
    }
    if (suppressPointerUntilClear) return;
    if (panMode || role !== 'control') { panningPointerId = event.pointerId; lastPanClientX = event.clientX; lastPanClientY = event.clientY; return; }
    primaryPointerId = event.pointerId;
    primaryPointerButton = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
    const coords = mapClientToChrome(event.clientX, event.clientY);
    sendWs({
      type: 'pointerdown', x: coords.x, y: coords.y,
      button: primaryPointerButton,
      clickCount: event.detail >= 3 ? 3 : event.detail === 2 ? 2 : 1,
      frameSeq: lastFrameSeq, frameCapturedAtMs: lastFrameCapturedAtMs,
    });
  });

  on(canvas, 'pointermove', (event) => {
    if (activePointers.has(event.pointerId)) activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (twoFingerActive && activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2, midY = (pts[0].y + pts[1].y) / 2;
      if (lastPinchDist > 10 && dist > 10) { zoomMode = 'custom'; customScale = clamp(customScale * (dist / lastPinchDist), 1, 3.5); lastPinchDist = dist; }
      const { drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
      if (drawW > 0 && drawH > 0) { panX = clamp(panX - ((midX - pinchMidX) / drawW) * viewW, 0, maxPanX); panY = clamp(panY - ((midY - pinchMidY) / drawH) * viewH, 0, maxPanY); }
      pinchMidX = midX; pinchMidY = midY;
      return scheduleRender();
    }
    if (panningPointerId === event.pointerId) {
      const { drawW, drawH, viewW, viewH, maxPanX, maxPanY } = viewMetrics();
      if (drawW > 0 && drawH > 0) { panX = clamp(panX - ((event.clientX - lastPanClientX) / drawW) * viewW, 0, maxPanX); panY = clamp(panY - ((event.clientY - lastPanClientY) / drawH) * viewH, 0, maxPanY); }
      lastPanClientX = event.clientX; lastPanClientY = event.clientY;
      return scheduleRender();
    }
    if (suppressPointerUntilClear || role !== 'control') return;
    const coords = mapClientToChrome(event.clientX, event.clientY);
    sendWs({ type: 'pointermove', x: coords.x, y: coords.y });
  });

  function finishPointer(event) {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) {
      twoFingerActive = false;
      if (activePointers.size === 1) {
        const [remId, remPt] = [...activePointers.entries()][0];
        if (panningPointerId === remId) { lastPanClientX = remPt.x; lastPanClientY = remPt.y; }
      }
    }
    if (activePointers.size === 0) suppressPointerUntilClear = false;
    if (panningPointerId === event.pointerId) panningPointerId = undefined;
    if (primaryPointerId === event.pointerId) {
      primaryPointerId = undefined;
      if (role === 'control') {
        const coords = mapClientToChrome(event.clientX, event.clientY);
        sendWs({ type: 'pointerup', x: coords.x, y: coords.y, button: primaryPointerButton, clickCount: 1 });
      }
    }
  }
  on(canvas, 'pointerup', finishPointer);
  on(canvas, 'pointercancel', finishPointer);
  on(canvas, 'wheel', (event) => {
    event.preventDefault();
    if (role !== 'control') return;
    const coords = mapClientToChrome(event.clientX, event.clientY);
    sendWs({ type: 'wheel', x: coords.x, y: coords.y, deltaX: event.deltaX, deltaY: event.deltaY });
  }, { passive: false });

  on(canvas, 'keydown', (event) => {
    if (role !== 'control') return;
    if (event.metaKey || event.ctrlKey) {
      const lower = event.key.toLowerCase();
      if (lower === 'a') { event.preventDefault(); sendWs({ type: 'command', name: 'selectAll' }); return; }
      if (lower === 'z') { event.preventDefault(); sendWs({ type: 'command', name: event.shiftKey ? 'redo' : 'undo' }); return; }
    }
    event.preventDefault();
    sendWs({ type: 'key', key: event.key, action: 'press', modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0) });
  });

  on(textForm, 'submit', (event) => {
    event.preventDefault();
    if (!(textInput instanceof HTMLTextAreaElement) || !textInput.value) return;
    const val = textInput.value;
    textInput.value = '';
    sendWs({ type: 'text', text: val });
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
  on(backBtn, 'click', () => sendWs({ type: 'back' }));
  on(reloadBtn, 'click', () => sendWs({ type: 'reload' }));
  on(zoomPill, 'click', () => { zoomMode = 'fit'; customScale = 1; panX = 0; panY = 0; scheduleRender(); });
  for (const btn of zoomButtons) on(btn, 'click', () => {
    const next = btn.getAttribute('data-zoom') || 'fit';
    zoomMode = next;
    customScale = next === '2' ? 2 : 1;
    for (const z of zoomButtons) z.setAttribute('aria-pressed', z === btn ? 'true' : 'false');
    if (panToggle) panToggle.hidden = next === 'fit';
    scheduleRender();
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
  window.addEventListener('pagehide', () => {
    disposed = true;
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    if (currentWs) currentWs.close(1000, 'Page closed');
  });

  updateModeChrome();
  connect(role);
`;
