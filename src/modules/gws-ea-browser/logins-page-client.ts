/**
 * Runs inside the page kit's script, which owns sending changes and confirming removal. Passwords enter the
 * page only after a principal reveal and are cleared on hiding or leaving.
 */
export const LOGINS_PAGE_SCRIPT = String.raw`
  const REVEAL_MS = 30_000;
  let revealGeneration = 0;
  let revealRequest;
  let revealTimer;
  let countdownTimer;
  function setRevealButton(button, shown) {
    button.textContent = shown ? 'Hide' : 'Show';
    button.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
  }
  function hidePassword() {
    revealGeneration += 1;
    revealRequest?.abort();
    revealRequest = undefined;
    clearTimeout(revealTimer);
    clearInterval(countdownTimer);
    revealTimer = undefined;
    countdownTimer = undefined;
    const value = document.getElementById('password-value');
    if (value) { value.textContent = ''; value.hidden = true; }
    const concealed = document.getElementById('password-concealed');
    if (concealed) { concealed.hidden = false; concealed.lastChild.textContent = 'Hidden'; }
    const button = document.getElementById('show-password');
    if (button) {
      setRevealButton(button, false);
      button.setAttribute('aria-expanded', 'false');
      button.removeAttribute('aria-busy');
    }
    const copy = document.querySelector('[data-copy-from="password-value"]');
    if (copy) copy.hidden = true;
    const hint = document.getElementById('password-reveal-hint');
    if (hint) { hint.hidden = true; hint.textContent = ''; }
  }
  // The time left is read from the clock, so a tab that slept shows the truth when it wakes.
  function showCountdown(deadline) {
    const hint = document.getElementById('password-reveal-hint');
    const tick = () => {
      hint.textContent = 'Hides in ' + Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) + 's';
    };
    tick();
    hint.hidden = false;
    countdownTimer = setInterval(tick, 1000);
  }
  async function revealPassword(button) {
    const value = document.getElementById('password-value');
    if (revealRequest || !value.hidden) { hidePassword(); return; }
    hidePassword();
    const generation = revealGeneration;
    const controller = new AbortController();
    revealRequest = controller;
    setRevealButton(button, true);
    button.setAttribute('aria-busy', 'true');
    document.getElementById('password-concealed').lastChild.textContent = 'Loading…';
    try {
      const response = await fetch('/logins/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: button.dataset.handle, version: button.dataset.version }),
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      });
      if (generation !== revealGeneration) return;
      if (response.status === 404) {
        hidePassword();
        kit.message('That didn’t go through. Reload the page and try again.', true);
        return;
      }
      const data = await response.json();
      if (generation !== revealGeneration || document.visibilityState !== 'visible') return;
      if (!response.ok || typeof data.password !== 'string') {
        hidePassword();
        kit.message(typeof data.error === 'string' ? data.error : 'Couldn’t show the password. Try again.', response.status === 409);
        return;
      }
      value.textContent = data.password;
      data.password = '';
      value.hidden = false;
      document.getElementById('password-concealed').hidden = true;
      const copy = document.querySelector('[data-copy-from="password-value"]');
      if (copy) copy.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      revealTimer = setTimeout(hidePassword, REVEAL_MS);
      showCountdown(Date.now() + REVEAL_MS);
    } catch {
      if (generation !== revealGeneration) return;
      hidePassword();
      kit.message('Couldn’t show the password. Reload the page and try again.', true);
    } finally {
      if (generation === revealGeneration) {
        revealRequest = undefined;
        button.removeAttribute('aria-busy');
      }
    }
  }
  // A password typed into a form is shown only while it is being typed, never while it is sent.
  function maskTyped() {
    document.querySelectorAll('[data-password-toggle][aria-pressed="true"]').forEach(toggle => {
      const input = document.getElementById(toggle.getAttribute('aria-controls'));
      if (input) input.type = 'password';
      toggle.setAttribute('aria-pressed', 'false');
    });
  }
  // On a desktop the list keeps its own scroll, so the open login is brought into view within it.
  function showSelected() {
    const current = document.querySelector('.logins-stack a[aria-current="page"]');
    const scroller = current?.closest('.logins-scroll');
    if (!current || !scroller || scroller.scrollHeight <= scroller.clientHeight) return;
    const row = current.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (row.top < box.top || row.bottom > box.bottom) scroller.scrollTop += row.top - box.top - (box.height - row.height) / 2;
  }
  // Capturing runs before the kit sends or asks to confirm, so a shown password never outlives a change.
  document.addEventListener('submit', () => { hidePassword(); maskTyped(); }, true);
  document.addEventListener('input', event => {
    if (!(event.target instanceof HTMLInputElement) || event.target.id !== 'login-search') return;
    const needle = event.target.value.trim().toLocaleLowerCase();
    let count = 0;
    document.querySelectorAll('[data-login-row]').forEach(row => {
      row.hidden = !row.dataset.search.includes(needle);
      if (!row.hidden) count += 1;
    });
    document.getElementById('search-empty').hidden = count !== 0;
    document.getElementById('search-count').textContent = needle ? count + ' found' : '';
  });
  document.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const reveal = event.target.closest('#show-password');
    if (reveal && !kit.busy()) { void revealPassword(reveal); return; }
    const toggle = event.target.closest('[data-password-toggle]');
    if (toggle) {
      const input = document.getElementById(toggle.getAttribute('aria-controls'));
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.setAttribute('aria-pressed', String(show));
      return;
    }
    if (event.target.closest('a[data-navigation]')) hidePassword();
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') hidePassword(); });
  document.addEventListener('kit:swap', showSelected);
  window.addEventListener('pagehide', hidePassword);
  window.addEventListener('beforeunload', hidePassword);
  showSelected();
`;
