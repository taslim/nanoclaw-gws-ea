/**
 * Runs inside the page kit's script. An app's page keeps what it can do current while its actions are being
 * checked: each poll updates rows in place, and a change in which actions exist, or the end of a check, takes the
 * server's own markup for the list, so the page never mirrors how a row is drawn.
 */
export const CONNECTIONS_PAGE_SCRIPT = String.raw`
  const initialOutcome = new URLSearchParams(location.search).get('outcome');
  if (initialOutcome && initialOutcome !== 'approved' && initialOutcome !== 'declined') {
    history.replaceState(null, '', location.pathname);
  }
  let signingIn = false;
  const inFlightToggles = new Set();
  const uncertainTools = new Set();
  let needsPostToggleSync = false;
  let mutationEpoch = 0;
  let pollTimer;
  let reconcileTimer;
  let pollGeneration = 0;
  let reconcileGeneration = 0;
  let deviceTimer;
  let deviceGeneration = 0;
  // The page whose tools are being fetched, so a page swapped out mid-fetch never holds up its replacement.
  let refreshing;
  // Review stays locked from a redraw's request until its rows are on the page, so the review never covers an
  // action the principal has not seen.
  let redrawPending = false;
  let redrawAgain = false;
  let redrawTimer;

  function appPath(appId) {
    return '/connections/app/' + encodeURIComponent(appId);
  }

  function stopDevicePolling() {
    deviceGeneration += 1;
    if (deviceTimer) {
      clearTimeout(deviceTimer);
      deviceTimer = undefined;
    }
  }

  function startDevicePolling() {
    stopDevicePolling();
    const root = document.querySelector('[data-device-sign-in]');
    if (!root || root.dataset.deviceState !== 'waiting') return;
    const appId = root.dataset.deviceSignIn;
    const gen = deviceGeneration;
    const schedule = () => {
      if (gen === deviceGeneration) deviceTimer = setTimeout(() => { void tick(); }, 2000);
    };
    const tick = async () => {
      if (gen !== deviceGeneration || !root.isConnected) return;
      if (document.visibilityState === 'hidden') return schedule();
      try {
        const response = await fetch(appPath(appId) + '/sign-in-status', {
          method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store',
        });
        if (gen !== deviceGeneration || !root.isConnected) return;
        if (response.status === 404) {
          location.assign('/connections');
          return;
        }
        if (response.ok) {
          const data = await response.json();
          if (gen !== deviceGeneration || !root.isConnected) return;
          if (data.status === 'connected') {
            location.assign(appPath(appId) + '?outcome=connected');
            return;
          }
          // A sign-in started again from another tab has its own address and phrase.
          const shownPhrase = root.querySelector('#device-phrase')?.textContent;
          const shownAddress = root.querySelector('#device-address')?.getAttribute('href');
          if (data.status !== 'waiting' || data.phrase !== shownPhrase || data.verificationUrl !== shownAddress) {
            location.assign(location.pathname);
            return;
          }
        }
      } catch {
        // A missed check is retried on the next one.
      }
      schedule();
    };
    schedule();
  }

  async function signIn(form, submitter) {
    if (signingIn || kit.busy()) return;
    signingIn = true;
    const submit = submitter ?? form.querySelector('button[type="submit"]');
    // Read before disabling: a disabled control is left out of the form's data.
    const body = JSON.stringify(Object.fromEntries(new FormData(form)));
    const controls = [...document.querySelectorAll('button, input')].filter(control => !control.disabled);
    if (submit) submit.dataset.pending = '';
    controls.forEach(control => { control.disabled = true; });
    document.querySelector('main').setAttribute('aria-busy', 'true');
    let leaving = false;
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body,
        credentials: 'same-origin', cache: 'no-store',
      });
      if (response.status === 404) {
        kit.message('That didn’t go through. Reload the page and try again.', true);
        return;
      }
      const data = await response.json();
      if (response.ok && typeof data.authorizationUrl === 'string' && data.authorizationUrl.startsWith('https://')) {
        leaving = true;
        location.assign(data.authorizationUrl);
        return;
      }
      if (response.ok && typeof data.location === 'string' && data.location.startsWith('/connections/')) {
        leaving = true;
        location.assign(data.location);
        return;
      }
      kit.message(typeof data.error === 'string' ? data.error : 'Couldn’t open sign-in. Try again.', response.status === 409);
    } catch {
      kit.message('Couldn’t open sign-in. Reload the page and try again.', true);
    } finally {
      signingIn = false;
      document.querySelector('main').removeAttribute('aria-busy');
      if (!leaving) {
        if (submit) delete submit.dataset.pending;
        controls.forEach(control => { control.disabled = false; });
      }
    }
  }

  function findToolRow(root, toolName) {
    return [...root.querySelectorAll('[data-tool-row]')].find(row => row.dataset.toolRow === toolName) || null;
  }

  function choiceOptions(row) {
    return [...row.querySelectorAll('[data-segmented] [role="radio"]')];
  }

  function setRowDisabled(row, disabled) {
    choiceOptions(row).forEach(option => { option.disabled = disabled; });
  }

  // Unknown while checking: neither option is drawn as chosen.
  function applyRowVisual(row, state) {
    row.dataset.toolState = state;
    const options = choiceOptions(row);
    const chosen = options.find(option => option.value === state);
    options.forEach((option, index) => {
      const checked = option === chosen;
      option.setAttribute('aria-checked', checked ? 'true' : 'false');
      option.tabIndex = checked || (!chosen && index === 0) ? 0 : -1;
    });
  }

  function applyRowDescription(row, description, isChecking) {
    const node = row.querySelector('[data-tool-desc]');
    if (!node) return;
    delete row.dataset.unconfirmed;
    node.textContent = isChecking ? 'Checking…' : description;
    node.hidden = !isChecking && !description;
  }

  function syncReviewHashes(root, listHash, labelsHash) {
    root.querySelectorAll('[data-review-form]').forEach(form => {
      const listInput = form.querySelector('[data-review-list-hash]');
      if (listInput && typeof listHash === 'string') listInput.value = listHash;
      const labelsInput = form.querySelector('[data-review-labels-hash]');
      if (labelsInput && typeof labelsHash === 'string') labelsInput.value = labelsHash;
    });
  }

  function syncReviewLock(root) {
    const locked = inFlightToggles.size > 0 || uncertainTools.size > 0 || needsPostToggleSync || redrawPending;
    root.querySelectorAll('[data-review-form] button[type="submit"]').forEach(button => {
      if (button instanceof HTMLButtonElement) button.disabled = locked;
    });
  }

  function restoreToolsFocus(body, focusedTool) {
    const row = focusedTool ? findToolRow(body, focusedTool) : null;
    const target = row?.querySelector('[role="radio"][tabindex="0"]') || body.querySelector('[role="radio"][tabindex="0"]') ||
      document.querySelector('main .back-link') || document.querySelector('main');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }

  /**
   * Takes the list as the server draws it now. A row whose change is still being saved keeps its place and its
   * pressed choice until the answer comes back.
   */
  async function refreshToolsBody(root) {
    redrawPending = true;
    syncReviewLock(root);
    if (refreshing === root) { redrawAgain = true; return; }
    refreshing = root;
    redrawAgain = false;
    clearTimeout(redrawTimer);
    const startedEpoch = mutationEpoch;
    let drawn = false;
    try {
      const response = await fetch(appPath(root.dataset.toolsApp), {
        method: 'GET', headers: { Accept: 'text/html' }, credentials: 'same-origin', cache: 'no-store',
      });
      if (!root.isConnected || startedEpoch !== mutationEpoch || !response.ok) return;
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (!root.isConnected || startedEpoch !== mutationEpoch) return;
      const nextRoot = page.querySelector('[data-tools-app]');
      const nextBody = nextRoot?.querySelector('[data-tools-body]');
      if (!nextRoot || !nextBody || nextRoot.dataset.toolsApp !== root.dataset.toolsApp) {
        if (inFlightToggles.size === 0) location.assign(location.pathname);
        return;
      }
      const body = root.querySelector('[data-tools-body]');
      const active = document.activeElement;
      const activeInBody = active instanceof Element && body.contains(active);
      const focusedTool = activeInBody ? active.closest('[data-tool-row]')?.dataset.toolRow : undefined;
      for (const name of inFlightToggles) {
        const live = findToolRow(body, name);
        const fresh = findToolRow(nextBody, name);
        if (live && fresh) fresh.replaceWith(live);
      }
      for (const name of uncertainTools) {
        const fresh = findToolRow(nextBody, name);
        if (fresh) setRowDisabled(fresh, true);
      }
      body.replaceChildren(...nextBody.childNodes);
      delete root.dataset.toolsRegroup;
      // The review covers exactly the rows just drawn.
      const nextForm = nextRoot.querySelector('[data-review-form]');
      syncReviewHashes(root, nextForm?.querySelector('[data-review-list-hash]')?.value,
        nextForm?.querySelector('[data-review-labels-hash]')?.value);
      if (activeInBody) restoreToolsFocus(body, focusedTool);
      drawn = true;
    } catch {
      // Retried below.
    } finally {
      if (refreshing === root) refreshing = undefined;
      if (root.isConnected && redrawPending) {
        if (redrawAgain) void refreshToolsBody(root);
        else if (drawn) {
          redrawPending = false;
          // Nothing changed while it was fetched, so the page now matches the server.
          if (inFlightToggles.size === 0) needsPostToggleSync = false;
          syncReviewLock(root);
        }
        else redrawTimer = setTimeout(() => { void refreshToolsBody(root); }, 2000);
      }
    }
  }

  function applyToolsStatus(root, payload) {
    const wasPolling = root.dataset.toolsPolling === 'true';
    const isConnected = payload.status === 'connected';
    const stillChecking = isConnected && (!payload.pinned || payload.hasUnsorted === true);
    root.dataset.toolsPolling = stillChecking ? 'true' : 'false';
    if (typeof payload.listHash === 'string') root.dataset.toolsListHash = payload.listHash;

    // A lapsed or removed connection changes what the page is for, so it is drawn again.
    if (payload.status !== root.dataset.toolsStatus || (!payload.pinned && !isConnected)) {
      if (inFlightToggles.size === 0) location.assign(location.pathname);
      return false;
    }

    const body = root.querySelector('[data-tools-body]');
    const tools = payload.pinned && Array.isArray(payload.tools) ? payload.tools : [];
    if (payload.pinned && body) {
      const rows = new Map([...body.querySelectorAll('[data-tool-row]')].map(row => [row.dataset.toolRow, row]));
      const present = new Set(tools.map(tool => tool.name));
      // A changed definition can change the row's title and wording, which only the server draws.
      const changedSet = Boolean(body.querySelector('.skeleton-row')) || rows.size !== tools.length ||
        tools.some(tool => rows.get(tool.name)?.dataset.toolHash !== tool.definitionHash);
      if (wasPolling && !stillChecking) root.dataset.toolsRegroup = 'true';
      for (const name of [...uncertainTools]) {
        if (!present.has(name)) uncertainTools.delete(name);
      }
      for (const tool of tools) {
        const row = rows.get(tool.name);
        if (!row) continue;
        if (inFlightToggles.has(tool.name)) {
          needsPostToggleSync = true;
          continue;
        }
        // A new definition waits for its row to be drawn again, so a choice never saves what the page does not show.
        // Doubt about a save to the old definition ends here: the redraw shows the new one as the server has it.
        if (row.dataset.toolHash !== tool.definitionHash) {
          uncertainTools.delete(tool.name);
          setRowDisabled(row, true);
          continue;
        }
        uncertainTools.delete(tool.name);
        setRowDisabled(row, false);
        const isChecking = tool.label === null || tool.unsettled === true;
        applyRowVisual(row, isChecking ? 'checking' : tool.label);
        applyRowDescription(row, tool.description || '', isChecking);
      }
      if ((changedSet || root.dataset.toolsRegroup === 'true') && inFlightToggles.size === 0) void refreshToolsBody(root);
      else if (changedSet) needsPostToggleSync = true;
    }

    const settledSnapshot = inFlightToggles.size === 0 && !redrawPending;
    if (settledSnapshot) {
      needsPostToggleSync = false;
      syncReviewHashes(root, payload.listHash, payload.labelsHash);
    }
    const showReview = Boolean(isConnected && payload.pinned && !stillChecking && payload.needsReview === true && payload.listHash);
    root.querySelectorAll('[data-review-form]').forEach(form => { form.hidden = !showReview; });
    syncReviewLock(root);

    if (wasPolling && !stillChecking) kit.announce(showReview ? 'Ready to check.' : 'Checked.');
    return stillChecking;
  }

  function showUnavailableTools(root) {
    root.dataset.toolsPolling = 'false';
    uncertainTools.clear();
    needsPostToggleSync = false;
    redrawPending = false;
    clearTimeout(redrawTimer);
    cancelReconciliation();
    root.querySelectorAll('[data-review-form]').forEach(form => { form.hidden = true; });
    const body = root.querySelector('[data-tools-body]');
    if (!body) return;
    const activeInBody = document.activeElement instanceof Element && body.contains(document.activeElement);
    const box = document.createElement('div');
    box.className = 'tools-empty';
    box.dataset.toolsEmpty = '';
    const text = document.createElement('p');
    text.textContent = 'This app isn’t available right now.';
    const link = document.createElement('a');
    link.className = 'button button-secondary';
    link.href = '/connections';
    link.setAttribute('data-navigation', '');
    link.textContent = 'All apps';
    box.append(text, link);
    body.replaceChildren(box);
    if (activeInBody) restoreToolsFocus(body, undefined);
  }

  async function fetchToolsStatusOnce(root) {
    const appId = root.dataset.toolsApp;
    if (!appId || !root.isConnected) return null;
    const startedEpoch = mutationEpoch;
    try {
      const response = await fetch(appPath(appId) + '/tools-status', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!root.isConnected) return null;
      if (startedEpoch !== mutationEpoch) return 'stale';
      if (response.status === 404) {
        stopToolsPolling();
        showUnavailableTools(root);
        return 'missing';
      }
      if (!response.ok) return 'error';
      const payload = await response.json();
      if (!root.isConnected) return null;
      if (startedEpoch !== mutationEpoch) return 'stale';
      return applyToolsStatus(root, payload) ? 'checking' : 'settled';
    } catch {
      return startedEpoch !== mutationEpoch ? 'stale' : 'error';
    }
  }

  function clearReconcileTimer() {
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
  }

  function cancelReconciliation() {
    reconcileGeneration += 1;
    clearReconcileTimer();
  }

  function reconcileToolsStatus(root, attempt = 0) {
    reconcileGeneration += 1;
    clearReconcileTimer();
    const gen = reconcileGeneration;
    void (async () => {
      const status = await fetchToolsStatusOnce(root);
      if (gen !== reconcileGeneration || !root.isConnected) return;
      if (status === 'stale') return;
      if (status === 'checking') {
        startToolsPolling();
        return;
      }
      if (status === 'settled' || status === 'missing' || status === null) {
        stopToolsPolling();
        return;
      }
      if (attempt < 2) {
        reconcileTimer = setTimeout(() => { reconcileToolsStatus(root, attempt + 1); }, 1500 * (attempt + 1));
      } else {
        for (const name of uncertainTools) {
          const row = findToolRow(root, name);
          const node = row?.querySelector('[data-tool-desc]');
          if (row && node) {
            row.dataset.unconfirmed = '';
            node.textContent = 'Unconfirmed';
            node.hidden = false;
          }
        }
        kit.message('Couldn’t confirm that change. Reload the page before changing it again.', true);
      }
    })();
  }

  function stopToolsPolling() {
    pollGeneration += 1;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function startToolsPolling() {
    stopToolsPolling();
    const root = document.querySelector('[data-tools-app]');
    if (!root || root.dataset.toolsPolling !== 'true') return;
    const appId = root.dataset.toolsApp;
    const gen = pollGeneration;
    let consecutiveErrors = 0;

    const schedule = delayMs => {
      if (gen !== pollGeneration) return;
      pollTimer = setTimeout(() => { void tick(); }, delayMs);
    };

    const tick = async () => {
      if (gen !== pollGeneration) return;
      if (document.visibilityState === 'hidden') {
        schedule(1500);
        return;
      }
      const currentRoot = document.querySelector('[data-tools-app]');
      if (!currentRoot || currentRoot.dataset.toolsApp !== appId || currentRoot.dataset.toolsPolling !== 'true') {
        stopToolsPolling();
        return;
      }
      const status = await fetchToolsStatusOnce(currentRoot);
      if (gen !== pollGeneration) return;
      if ((status === 'checking' || status === 'settled' || status === 'missing') && !needsPostToggleSync && uncertainTools.size === 0) {
        cancelReconciliation();
      }
      if (status === 'checking' || status === 'stale') {
        consecutiveErrors = 0;
        schedule(1500);
      } else if (status === 'settled' || status === 'missing' || status === null) {
        stopToolsPolling();
      } else {
        consecutiveErrors += 1;
        schedule(Math.min(8000, 1500 * (consecutiveErrors + 1)));
      }
    };

    schedule(800);
  }

  async function chooseToolLabel(form, submitter) {
    if (signingIn || kit.busy()) return;
    const root = form.closest('[data-tools-app]');
    const row = form.closest('[data-tool-row]');
    if (!root || !row || !submitter) return;
    const data = Object.fromEntries(new FormData(form, submitter));
    const toolName = typeof data.tool === 'string' ? data.tool : '';
    const nextLabel = data.label === 'just_do' ? 'just_do' : 'ask_first';
    if (!toolName || inFlightToggles.has(toolName) || uncertainTools.has(toolName)) return;

    const prevState = row.dataset.toolState || 'checking';
    const descNode = row.querySelector('[data-tool-desc]');
    const prevDescHidden = descNode?.hidden ?? true;
    const prevDescText = descNode?.textContent ?? '';
    const wasChecking = prevState === 'checking';

    mutationEpoch += 1;
    inFlightToggles.add(toolName);
    needsPostToggleSync = true;
    cancelReconciliation();
    applyRowVisual(row, nextLabel);
    if (wasChecking) applyRowDescription(row, '', false);
    syncReviewLock(root);

    const titleText = row.querySelector('.tool-name')?.textContent?.trim() || toolName;
    const markUncertain = () => {
      uncertainTools.add(toolName);
      const liveRow = findToolRow(root, toolName);
      if (liveRow) {
        applyRowVisual(liveRow, 'checking');
        applyRowDescription(liveRow, '', true);
        setRowDisabled(liveRow, true);
      }
      syncReviewLock(root);
    };
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(data),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const liveRow = findToolRow(root, toolName);
      if (response.ok) {
        const result = await response.json().catch(() => null);
        const confirmed = result && (result.label === 'ask_first' || result.label === 'just_do') ? result.label : nextLabel;
        if (liveRow) applyRowVisual(liveRow, confirmed);
        if (root.isConnected) {
          const outcome = document.getElementById('outcome');
          if (outcome && outcome.dataset.error === 'true') {
            outcome.textContent = '';
            outcome.hidden = true;
          }
          const chosen = liveRow ? choiceOptions(liveRow).find(option => option.value === confirmed)?.textContent : '';
          kit.announce(titleText + ': ' + (chosen || (confirmed === 'ask_first' ? 'Ask first' : 'Just do it')));
        }
        return;
      }
      if (response.status >= 500) {
        markUncertain();
      } else if (liveRow) {
        applyRowVisual(liveRow, prevState);
        if (wasChecking) applyRowDescription(liveRow, '', true);
        else applyRowDescription(liveRow, prevDescHidden ? '' : prevDescText, false);
      }
      const errBody = await response.json().catch(() => null);
      const errText = errBody && typeof errBody.error === 'string' ? errBody.error : 'Couldn’t save that change. Reload the page and try again.';
      if (root.isConnected) kit.message(errText, response.status === 409 || response.status >= 500);
    } catch {
      markUncertain();
      if (root.isConnected) kit.message('Couldn’t save that change. Reload the page and try again.', true);
    } finally {
      inFlightToggles.delete(toolName);
      mutationEpoch += 1;
      syncReviewLock(root);
      if (needsPostToggleSync && inFlightToggles.size === 0 && root.isConnected) {
        reconcileToolsStatus(root);
      }
    }
  }

  document.addEventListener('submit', event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.hasAttribute('data-sign-in')) {
      event.preventDefault();
      void signIn(form, event.submitter);
      return;
    }
    if (form.hasAttribute('data-tool-switch')) {
      event.preventDefault();
      if (event.submitter?.getAttribute('aria-checked') === 'true') return;
      void chooseToolLabel(form, event.submitter);
    }
  });

  // Without a script the menu's Rename opens the rename page; with one it opens in place.
  document.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const rename = event.target.closest('[data-rename]');
    const dialog = document.getElementById('rename-dialog');
    if (!rename || !(dialog instanceof HTMLDialogElement) || kit.busy()) return;
    event.preventDefault();
    const input = dialog.querySelector('input[name="name"]');
    kit.openDialog(dialog, rename, input);
    if (input instanceof HTMLInputElement) input.select();
  });

  document.addEventListener('kit:swap', () => {
    inFlightToggles.clear();
    uncertainTools.clear();
    needsPostToggleSync = false;
    redrawPending = false;
    redrawAgain = false;
    clearTimeout(redrawTimer);
    mutationEpoch += 1;
    cancelReconciliation();
    startToolsPolling();
    startDevicePolling();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      const root = document.querySelector('[data-tools-app]');
      if (root && root.dataset.toolsPolling === 'true') startToolsPolling();
    }
  });
  startToolsPolling();
  startDevicePolling();
`;
